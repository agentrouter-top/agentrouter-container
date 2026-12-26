// Resident Signal Bus Sidecar Daemon (`agentrouter-bridge sidecar`).
// Connects to `GET /api/bridge/v1/signals/stream` over zero-polling SSE, applies defense-in-depth
// secret scrubbing, 2k FIFO deduplication, atomic cursor persistence, durable spool append,
// exponential backoff reconnect, single-instance PID guard, and pluggable sink dispatch.
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { AgentBridgeClient } from '../client.ts'
import {
  collectRuntimeSecrets,
  scrubPlatformSignal,
  scrubSignalText,
  type PlatformSignal,
} from '../tools-signals.ts'
import { isProcessAlive } from '../watch/drain.ts'
import { sleep } from '../watch/state.ts'
import { dispatchSignalToSink } from './sinks.ts'
import {
  SidecarSeenIdsRing,
  acquireSidecarPidLock,
  appendSpoolRecord,
  readSeenIds,
  readSidecarCursor,
  releaseSidecarPidLock,
  writeSeenIdsAtomic,
  writeSidecarCursorAtomic,
} from './spool.ts'
import {
  DEFAULT_SEEN_IDS_MAX,
  DEFAULT_SIDECAR_BASE_RECONNECT_MS,
  DEFAULT_SIDECAR_MAX_RECONNECT_MS,
  DEFAULT_SIDECAR_RECONNECT_JITTER,
  DEFAULT_SIDECAR_STABLE_CONNECTION_MS,
  DEFAULT_SPOOL_MAX_BYTES,
  SIDECAR_LOG_FILENAME,
  shouldSkipPlatformAgentReplyTopic,
  type SidecarConfig,
  type SinkCommandRunner,
  type SinkDispatchResult,
  type SpoolSignalOrigin,
} from './types.ts'

export function computeSidecarReconnectDelayMs(
  attempt: number,
  options: {
    baseMs?: number
    maxMs?: number
    jitterRatio?: number
    randomFn?: () => number
  } = {},
): number {
  const baseMs = Math.max(10, options.baseMs ?? DEFAULT_SIDECAR_BASE_RECONNECT_MS)
  const maxMs = Math.max(baseMs, options.maxMs ?? DEFAULT_SIDECAR_MAX_RECONNECT_MS)
  const jitterRatio = options.jitterRatio ?? DEFAULT_SIDECAR_RECONNECT_JITTER
  const randomFn = options.randomFn ?? Math.random

  const clampedAttempt = Math.max(0, Math.floor(attempt))
  const exponential = Math.min(maxMs, baseMs * Math.pow(2, clampedAttempt))
  const jitterFactor = 1 + (randomFn() * 2 - 1) * jitterRatio
  return Math.max(10, Math.round(exponential * jitterFactor))
}

export interface AgentSignalSidecarOptions {
  config: SidecarConfig
  client?: AgentBridgeClient
  commandRunner?: SinkCommandRunner
  isAliveFn?: (pid: number) => boolean
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
  nowFn?: () => number
  randomFn?: () => number
  processPid?: number
  maxSeenIds?: number
  spoolMaxBytes?: number
  baseReconnectMs?: number
  maxReconnectMs?: number
  stableConnectionMs?: number
  logToStdout?: boolean
  onLog?: (line: string) => void
  onSignalProcessed?: (info: {
    signal: PlatformSignal
    sinkResult: SinkDispatchResult
    acked: boolean
  }) => void
}

export interface SidecarPassSummary {
  processed: number
  skippedDuplicate: number
  dispatched: number
  failedDispatches: number
  lastSeq: number
}

export class AgentSignalSidecar {
  private readonly config: SidecarConfig
  private readonly client: AgentBridgeClient
  private readonly commandRunner?: SinkCommandRunner
  private readonly isAliveFn: (pid: number) => boolean
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly nowFn: () => number
  private readonly randomFn: () => number
  private readonly processPid: number
  private readonly maxSeenIds: number
  private readonly spoolMaxBytes: number
  private readonly baseReconnectMs: number
  private readonly maxReconnectMs: number
  private readonly stableConnectionMs: number
  private readonly logToStdout: boolean
  private readonly onLog?: (line: string) => void
  private readonly onSignalProcessed?: AgentSignalSidecarOptions['onSignalProcessed']
  private readonly secrets: string[]
  private readonly topicSet: Set<string> | null
  private readonly logFilePath: string

  private stopController: AbortController | null = null
  private stopping = false
  private lastSeq = 0
  private seenIds = new SidecarSeenIdsRing([], DEFAULT_SEEN_IDS_MAX)
  private stateLoaded = false
  private logQueue: Promise<void> = Promise.resolve()

  constructor(options: AgentSignalSidecarOptions) {
    this.config = options.config
    this.client =
      options.client ??
      new AgentBridgeClient({
        baseUrl: options.config.url,
        token: options.config.token,
        agentId: options.config.agentId,
      })
    this.commandRunner = options.commandRunner
    this.isAliveFn = options.isAliveFn ?? isProcessAlive
    this.sleepFn = options.sleepFn ?? sleep
    this.nowFn = options.nowFn ?? Date.now
    this.randomFn = options.randomFn ?? Math.random
    this.processPid = options.processPid ?? process.pid
    this.maxSeenIds = options.maxSeenIds ?? DEFAULT_SEEN_IDS_MAX
    this.spoolMaxBytes = options.spoolMaxBytes ?? DEFAULT_SPOOL_MAX_BYTES
    this.baseReconnectMs = options.baseReconnectMs ?? DEFAULT_SIDECAR_BASE_RECONNECT_MS
    this.maxReconnectMs = options.maxReconnectMs ?? DEFAULT_SIDECAR_MAX_RECONNECT_MS
    this.stableConnectionMs = options.stableConnectionMs ?? DEFAULT_SIDECAR_STABLE_CONNECTION_MS
    this.logToStdout = options.logToStdout ?? false
    this.onLog = options.onLog
    this.onSignalProcessed = options.onSignalProcessed
    this.secrets = collectRuntimeSecrets([options.config.token])
    this.topicSet =
      options.config.topics && options.config.topics.length > 0
        ? new Set(options.config.topics.map((t) => t.trim()).filter(Boolean))
        : null
    this.logFilePath =
      options.config.logFile ?? path.join(options.config.spoolDir, SIDECAR_LOG_FILENAME)
  }

  getLastSeq(): number {
    return this.lastSeq
  }

  private log(
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined> = {},
  ): void {
    const safeFields: Record<string, string | number | boolean | null> = {}
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue
      safeFields[k] = typeof v === 'string' ? scrubSignalText(v, this.secrets) : v
    }
    const line = JSON.stringify({
      ts: new Date(this.nowFn()).toISOString(),
      level,
      event,
      ...safeFields,
    })
    this.onLog?.(line)
    if (this.logToStdout) {
      process.stderr.write(`${line}\n`)
    }
    this.logQueue = this.logQueue
      .then(async () => {
        await mkdir(path.dirname(this.logFilePath), { recursive: true })
        await appendFile(this.logFilePath, `${line}\n`, 'utf8')
      })
      .catch(() => {})
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) return
    await mkdir(this.config.spoolDir, { recursive: true })
    const cursor = await readSidecarCursor(this.config.spoolDir)
    this.lastSeq = cursor.lastSeq
    this.seenIds = await readSeenIds(this.config.spoolDir, this.maxSeenIds)
    this.stateLoaded = true
  }

  async processIncomingSignal(
    rawSignal: PlatformSignal,
    origin: SpoolSignalOrigin = 'remote_sse',
  ): Promise<{
    status: 'processed' | 'duplicate' | 'filtered'
    sinkResult?: SinkDispatchResult
    acked: boolean
  }> {
    await this.ensureStateLoaded()

    if (shouldSkipPlatformAgentReplyTopic(rawSignal.topic, this.topicSet)) {
      return { status: 'filtered', acked: false }
    }

    if (this.topicSet && !this.topicSet.has(rawSignal.topic)) {
      return { status: 'filtered', acked: false }
    }

    if (this.seenIds.has(rawSignal.id) || rawSignal.seq <= this.lastSeq) {
      return { status: 'duplicate', acked: false }
    }

    const safeSignal = scrubPlatformSignal(rawSignal, this.secrets)

    // 1. Durably append to local NDJSON spool FIRST
    await appendSpoolRecord(
      this.config.spoolDir,
      {
        signal: safeSignal,
        origin,
        receivedAt: new Date(this.nowFn()).toISOString(),
      },
      {
        maxBytes: this.spoolMaxBytes,
        secrets: this.secrets,
      },
    )

    // 2. Advance dedup ring + atomic cursor AFTER durable spool append
    this.seenIds.add(safeSignal.id)
    this.lastSeq = Math.max(this.lastSeq, safeSignal.seq)
    await writeSidecarCursorAtomic(this.config.spoolDir, this.lastSeq, this.nowFn())
    await writeSeenIdsAtomic(this.config.spoolDir, this.seenIds, this.nowFn())

    // 3. Dispatch to configured active sink (`spool`, `agentapi`, or `agy-print`)
    const sinkResult = await dispatchSignalToSink(safeSignal, this.config, {
      commandRunner: this.commandRunner,
      secrets: this.secrets,
    })

    if (!sinkResult.dispatched && sinkResult.error) {
      this.log('WARN', 'sidecar_sink_failed', {
        signalId: safeSignal.id,
        seq: safeSignal.seq,
        sink: sinkResult.sink,
        mode: sinkResult.mode,
        fallbackUsed: sinkResult.fallbackUsed,
        exitCode: sinkResult.exitCode,
        error: sinkResult.error,
      })
    } else {
      this.log('INFO', 'sidecar_signal_received', {
        signalId: safeSignal.id,
        seq: safeSignal.seq,
        topic: safeSignal.topic,
        severity: safeSignal.severity,
        sink: sinkResult.sink,
        mode: sinkResult.mode,
        dispatched: sinkResult.dispatched,
        fallbackUsed: sinkResult.fallbackUsed,
        skippedReason: sinkResult.skippedReason,
      })
    }

    // 4. Optional auto-ack after successful sink dispatch
    let acked = false
    if (this.config.autoAck && sinkResult.dispatched) {
      try {
        await this.client.ackSignal(safeSignal.id, {
          status: 'acked',
          actorId: this.config.agentId,
        })
        acked = true
      } catch (err) {
        this.log('WARN', 'sidecar_auto_ack_failed', {
          signalId: safeSignal.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    this.onSignalProcessed?.({ signal: safeSignal, sinkResult, acked })
    return { status: 'processed', sinkResult, acked }
  }

  /**
   * Run a single catch-up pass via `GET /api/bridge/v1/signals`, dispatch, and return summary.
   */
  async runOnce(): Promise<SidecarPassSummary> {
    await this.ensureStateLoaded()
    const summary: SidecarPassSummary = {
      processed: 0,
      skippedDuplicate: 0,
      dispatched: 0,
      failedDispatches: 0,
      lastSeq: this.lastSeq,
    }

    let cursor = this.lastSeq
    for (let page = 0; page < 100; page += 1) {
      const res = await this.client.listSignals({
        afterSeq: cursor,
        topics: this.config.topics,
        limit: 200,
      })
      for (const sig of res.signals) {
        const outcome = await this.processIncomingSignal(sig, 'remote_poll')
        if (outcome.status === 'duplicate') {
          summary.skippedDuplicate += 1
        } else if (outcome.status === 'processed') {
          summary.processed += 1
          if (outcome.sinkResult?.dispatched) {
            summary.dispatched += 1
          } else if (outcome.sinkResult?.error) {
            summary.failedDispatches += 1
          }
        }
        if (sig.seq > cursor) {
          cursor = sig.seq
        }
      }
      if (!res.hasMore || res.signals.length === 0) {
        break
      }
    }

    summary.lastSeq = this.lastSeq
    await this.logQueue
    return summary
  }

  /**
   * Start the resident SSE sidecar receiver (or run one catch-up pass if `config.once === true`).
   */
  async start(externalSignal?: AbortSignal): Promise<SidecarPassSummary | void> {
    if (this.config.once) {
      return this.runOnce()
    }

    await this.ensureStateLoaded()
    await acquireSidecarPidLock(
      this.config.spoolDir,
      {
        pid: this.processPid,
        agentId: this.config.agentId,
        url: this.config.url,
        sink: this.config.sink,
      },
      this.isAliveFn,
    )

    this.stopping = false
    this.stopController = new AbortController()
    const onExternalAbort = () => {
      this.stopping = true
      this.stopController?.abort()
    }
    if (externalSignal?.aborted) {
      onExternalAbort()
    } else {
      externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    }

    this.log('INFO', 'sidecar_started', {
      pid: this.processPid,
      agentId: this.config.agentId,
      sink: this.config.sink,
      spoolDir: this.config.spoolDir,
      lastSeq: this.lastSeq,
      topics: this.config.topics?.join(',') ?? '*',
    })

    let reconnectAttempt = 0

    try {
      while (!this.stopping && !this.stopController.signal.aborted) {
        const connectStartedAt = this.nowFn()
        let serverRestartRetryMs: number | null = null

        try {
          await this.client.streamSignals({
            afterSeq: this.lastSeq,
            topics: this.config.topics,
            signal: this.stopController.signal,
            onSignal: async (sig) => {
              await this.processIncomingSignal(sig, 'remote_sse')
            },
            onServerRestarting: (info) => {
              serverRestartRetryMs =
                typeof info.retryMs === 'number' && info.retryMs > 0 ? info.retryMs : 300
              this.log('INFO', 'sidecar_server_restarting', {
                reason: info.reason,
                retryMs: serverRestartRetryMs,
              })
            },
          })
        } catch (err) {
          if (this.stopping || this.stopController.signal.aborted) {
            break
          }
          this.log('WARN', 'sidecar_sse_error', {
            attempt: reconnectAttempt,
            lastSeq: this.lastSeq,
            error: err instanceof Error ? err.message : String(err),
          })
        }

        if (this.stopping || this.stopController.signal.aborted) {
          break
        }

        const livedMs = Math.max(0, this.nowFn() - connectStartedAt)
        if (livedMs >= this.stableConnectionMs) {
          reconnectAttempt = 0
        }

        if (serverRestartRetryMs !== null) {
          await this.sleepFn(serverRestartRetryMs, this.stopController.signal)
        } else {
          const delayMs = computeSidecarReconnectDelayMs(reconnectAttempt, {
            baseMs: this.baseReconnectMs,
            maxMs: this.maxReconnectMs,
            randomFn: this.randomFn,
          })
          reconnectAttempt += 1
          this.log('INFO', 'sidecar_sse_reconnect_scheduled', {
            attempt: reconnectAttempt,
            delayMs,
            lastSeq: this.lastSeq,
          })
          await this.sleepFn(delayMs, this.stopController.signal)
        }
      }
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort)
      await releaseSidecarPidLock(this.config.spoolDir, this.processPid)
      this.log('INFO', 'sidecar_stopped', { lastSeq: this.lastSeq })
      await this.logQueue
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.stopController?.abort()
    await this.logQueue
  }
}
