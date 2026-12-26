// 0-token blocking signal waiter (`agentrouter-bridge signal-wait`) & ack helper (`signal-ack`).
// Designed for background CLI execution so process exit 0 reactively wakes an active agent session.
import { watch, type FSWatcher } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { AgentBridgeClient } from '../client.ts'
import {
  ReplyPlatformSignalRequestSchema,
  collectRuntimeSecrets,
  scrubPlatformSignal,
  scrubSignalText,
  type AckPlatformSignalResponse,
  type PlatformSignal,
  type ReplyPlatformSignalResponse,
} from '../tools-signals.ts'
import { isProcessAlive } from '../watch/drain.ts'
import { sleep } from '../watch/state.ts'
import {
  isSidecarRunning,
  readSpoolRecords,
  readWaitCursor,
  writeWaitCursorAtomic,
} from './spool.ts'
import {
  DEFAULT_WAIT_COALESCE_MS,
  DEFAULT_WAIT_POLL_FALLBACK_MS,
  meetsMinSeverity,
  shouldSkipPlatformAgentReplyTopic,
  type SignalAckConfig,
  type SignalReplyConfig,
  type SignalWaitConfig,
  type SignalWaitResult,
} from './types.ts'

export interface WaitForSignalsOptions {
  client?: AgentBridgeClient
  signal?: AbortSignal
  isAliveFn?: (pid: number) => boolean
  pollFallbackMs?: number
  sseReconnectDelayMs?: number
}

export async function resolveSignalWaitSource(
  config: Pick<SignalWaitConfig, 'source' | 'spoolDir' | 'url' | 'token'>,
  isAliveFn: (pid: number) => boolean = isProcessAlive,
): Promise<'spool' | 'sse'> {
  if (config.source === 'spool') return 'spool'
  if (config.source === 'sse') return 'sse'
  const live = await isSidecarRunning(config.spoolDir, isAliveFn)
  if (live.running) return 'spool'
  if (config.url && config.token) return 'sse'
  return 'spool'
}

async function waitForSpoolSignals(
  config: SignalWaitConfig,
  startSeq: number,
  options: WaitForSignalsOptions,
): Promise<SignalWaitResult> {
  await mkdir(config.spoolDir, { recursive: true })
  const secrets = collectRuntimeSecrets([config.token])
  const scan = async () => {
    const records = await readSpoolRecords(config.spoolDir, {
      afterSeq: startSeq,
      topics: config.topics,
      minSeverity: config.minSeverity,
      includeLocalHooks: config.includeLocalHooks,
      secrets,
    })
    return records.filter(
      (r) => !shouldSkipPlatformAgentReplyTopic(r.signal.topic, config.topics),
    )
  }

  // Immediate catch-up: return unread signals right away without waiting
  const immediate = await scan()
  if (immediate.length > 0) {
    const signals = immediate.map((r) => r.signal)
    const lastSeq = signals.reduce((acc, s) => Math.max(acc, s.seq), startSeq)
    await writeWaitCursorAtomic(config.spoolDir, config.consumerId, lastSeq)
    return {
      ok: true,
      source: 'spool',
      consumerId: config.consumerId,
      lastSeq,
      count: signals.length,
      untrustedTelemetry: true,
      signals,
    }
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      interrupted: true,
      source: 'spool',
      consumerId: config.consumerId,
      lastSeq: startSeq,
      count: 0,
      untrustedTelemetry: true,
      signals: [],
    }
  }

  const coalesceMs = Math.max(0, config.coalesceMs ?? DEFAULT_WAIT_COALESCE_MS)
  const pollFallbackMs = Math.max(25, options.pollFallbackMs ?? DEFAULT_WAIT_POLL_FALLBACK_MS)

  return new Promise<SignalWaitResult>((resolve, reject) => {
    let settled = false
    let checking = false
    let recheckQueued = false
    let watcher: FSWatcher | null = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null

    const cleanup = () => {
      if (watcher) {
        try {
          watcher.close()
        } catch {
          // ignore
        }
        watcher = null
      }
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (coalesceTimer) {
        clearTimeout(coalesceTimer)
        coalesceTimer = null
      }
      options.signal?.removeEventListener('abort', onAbort)
    }

    const finish = (result: SignalWaitResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const deliverNow = async () => {
      try {
        const records = await scan()
        if (records.length === 0) return
        const signals = records.map((r) => r.signal)
        const lastSeq = signals.reduce((acc, s) => Math.max(acc, s.seq), startSeq)
        await writeWaitCursorAtomic(config.spoolDir, config.consumerId, lastSeq)
        finish({
          ok: true,
          source: 'spool',
          consumerId: config.consumerId,
          lastSeq,
          count: signals.length,
          untrustedTelemetry: true,
          signals,
        })
      } catch (err) {
        fail(err)
      }
    }

    const triggerCheck = () => {
      if (settled || coalesceTimer) return
      if (checking) {
        recheckQueued = true
        return
      }
      checking = true
      void scan()
        .then((records) => {
          checking = false
          if (settled) return
          if (records.length > 0) {
            if (coalesceMs <= 0) {
              void deliverNow()
            } else {
              coalesceTimer = setTimeout(() => {
                coalesceTimer = null
                void deliverNow()
              }, coalesceMs)
            }
            return
          }
          if (recheckQueued) {
            recheckQueued = false
            triggerCheck()
          }
        })
        .catch((err) => {
          checking = false
          fail(err)
        })
    }

    const onAbort = () => {
      finish({
        ok: false,
        interrupted: true,
        source: 'spool',
        consumerId: config.consumerId,
        lastSeq: startSeq,
        count: 0,
        untrustedTelemetry: true,
        signals: [],
      })
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    if (config.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (coalesceTimer) {
          clearTimeout(coalesceTimer)
          coalesceTimer = null
          void deliverNow()
          return
        }
        finish({
          ok: false,
          timedOut: true,
          source: 'spool',
          consumerId: config.consumerId,
          lastSeq: startSeq,
          count: 0,
          untrustedTelemetry: true,
          signals: [],
        })
      }, config.timeoutMs)
    }

    try {
      watcher = watch(config.spoolDir, () => {
        triggerCheck()
      })
      watcher.on('error', () => {
        // Fall back to stat/poll interval seamlessly
      })
    } catch {
      // fs.watch unavailable on this platform/path; poll fallback covers it
    }

    pollTimer = setInterval(() => {
      triggerCheck()
    }, pollFallbackMs)

    // Re-check immediately after attaching watcher to eliminate any race between initial scan & watch()
    triggerCheck()
  })
}

async function waitForSseSignals(
  config: SignalWaitConfig,
  startSeq: number,
  options: WaitForSignalsOptions,
): Promise<SignalWaitResult> {
  const client =
    options.client ??
    (() => {
      if (!config.url || !config.token) {
        throw new Error('signal-wait in sse mode requires AR_BRIDGE_URL (--url) and AR_BRIDGE_TOKEN (--token).')
      }
      return new AgentBridgeClient({
        baseUrl: config.url,
        token: config.token,
        agentId: config.agentId,
      })
    })()

  const secrets = collectRuntimeSecrets([config.token, client.token])
  const topicSet =
    config.topics && config.topics.length > 0
      ? new Set(config.topics.map((t) => t.trim()).filter(Boolean))
      : null
  const coalesceMs = Math.max(0, config.coalesceMs ?? DEFAULT_WAIT_COALESCE_MS)
  const reconnectDelayMs = Math.max(50, options.sseReconnectDelayMs ?? 300)

  const matched: PlatformSignal[] = []
  const seenIds = new Set<string>()
  let cursor = startSeq
  let timedOut = false
  let doneByCoalesce = false

  const internalController = new AbortController()
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, internalController.signal])
    : internalController.signal

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null

  if (config.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      if (matched.length > 0) {
        doneByCoalesce = true
      } else {
        timedOut = true
      }
      internalController.abort()
    }, config.timeoutMs)
  }

  try {
    while (!combinedSignal.aborted) {
      let restartRetryMs: number | null = null
      try {
        await client.streamSignals({
          afterSeq: cursor,
          topics: config.topics,
          signal: combinedSignal,
          onSignal: (raw) => {
            if (raw.seq <= startSeq) return
            if (shouldSkipPlatformAgentReplyTopic(raw.topic, topicSet)) return
            if (topicSet && !topicSet.has(raw.topic)) return
            if (!meetsMinSeverity(raw.severity, config.minSeverity)) return
            if (seenIds.has(raw.id)) return
            seenIds.add(raw.id)
            const scrubbed = scrubPlatformSignal(raw, secrets)
            matched.push(scrubbed)
            cursor = Math.max(cursor, scrubbed.seq)

            if (!coalesceTimer) {
              if (coalesceMs <= 0) {
                doneByCoalesce = true
                internalController.abort()
              } else {
                coalesceTimer = setTimeout(() => {
                  coalesceTimer = null
                  doneByCoalesce = true
                  internalController.abort()
                }, coalesceMs)
              }
            }
          },
          onServerRestarting: (info) => {
            restartRetryMs = info.retryMs > 0 ? info.retryMs : 300
          },
        })
      } catch {
        if (combinedSignal.aborted) break
      }

      if (matched.length > 0) {
        break
      }
      if (combinedSignal.aborted) break
      await sleep(restartRetryMs ?? reconnectDelayMs, combinedSignal)
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (coalesceTimer) clearTimeout(coalesceTimer)
  }

  if (matched.length > 0) {
    matched.sort((a, b) => a.seq - b.seq)
    const lastSeq = matched.reduce((acc, s) => Math.max(acc, s.seq), cursor)
    await writeWaitCursorAtomic(config.spoolDir, config.consumerId, lastSeq)
    return {
      ok: true,
      source: 'sse',
      consumerId: config.consumerId,
      lastSeq,
      count: matched.length,
      untrustedTelemetry: true,
      signals: matched,
    }
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      interrupted: true,
      source: 'sse',
      consumerId: config.consumerId,
      lastSeq: cursor,
      count: 0,
      untrustedTelemetry: true,
      signals: [],
    }
  }

  return {
    ok: false,
    timedOut: timedOut || config.timeoutMs > 0,
    source: 'sse',
    consumerId: config.consumerId,
    lastSeq: cursor,
    count: 0,
    untrustedTelemetry: true,
    signals: [],
  }
}

export async function waitForSignals(
  config: SignalWaitConfig,
  options: WaitForSignalsOptions = {},
): Promise<SignalWaitResult> {
  const source = await resolveSignalWaitSource(config, options.isAliveFn)
  const saved = await readWaitCursor(config.spoolDir, config.consumerId)
  const startSeq =
    config.afterSeq !== undefined ? Math.max(saved.lastSeq, config.afterSeq) : saved.lastSeq

  if (source === 'sse') {
    return waitForSseSignals(config, startSeq, options)
  }
  return waitForSpoolSignals(config, startSeq, options)
}

export async function executeSignalAck(
  config: SignalAckConfig,
  options: { client?: AgentBridgeClient } = {},
): Promise<AckPlatformSignalResponse> {
  const client =
    options.client ??
    new AgentBridgeClient({
      baseUrl: config.url,
      token: config.token,
      agentId: config.agentId,
    })
  return client.ackSignal(config.signalId, {
    status: config.status,
    actorId: config.actorId ?? config.agentId,
    ...(config.note !== undefined ? { note: config.note } : {}),
  })
}

export async function executeSignalReply(
  config: SignalReplyConfig,
  options: { client?: AgentBridgeClient } = {},
): Promise<ReplyPlatformSignalResponse> {
  const client =
    options.client ??
    new AgentBridgeClient({
      baseUrl: config.url,
      token: config.token,
      agentId: config.agentId,
    })
  const secrets = collectRuntimeSecrets([config.token, client.token])
  const scrubbedMessage = scrubSignalText(config.message, secrets).trim() || '[REDACTED]'
  const scrubbedAuthorName =
    config.authorName !== undefined
      ? scrubSignalText(config.authorName, secrets).trim() || undefined
      : undefined
  const rawActorId = config.actorId ?? config.agentId
  const scrubbedActorId = scrubSignalText(rawActorId, secrets).trim() || config.agentId
  const parsedBody = ReplyPlatformSignalRequestSchema.parse({
    message: scrubbedMessage,
    audience: config.audience,
    notifyCustomer: config.notifyCustomer,
    expectAgentReply: config.expectAgentReply,
    maxAutoHops: config.maxAutoHops,
    ...(config.status ? { status: config.status } : {}),
    ...(config.threadStatus ? { threadStatus: config.threadStatus } : {}),
    actorRole: config.actorRole,
    actorId: scrubbedActorId,
    ...(scrubbedAuthorName !== undefined ? { authorName: scrubbedAuthorName } : {}),
    ...(config.idempotencyKey !== undefined ? { idempotencyKey: config.idempotencyKey } : {}),
  })
  const res = await client.replySignal(config.signalId, parsedBody)
  return {
    ...res,
    sourceSignal: scrubPlatformSignal(res.sourceSignal, secrets),
    replySignal: scrubPlatformSignal(res.replySignal, secrets),
    thread: {
      ...res.thread,
      title: scrubSignalText(res.thread.title, secrets),
    },
    message: {
      ...res.message,
      body: scrubSignalText(res.message.body, secrets),
      authorName:
        res.message.authorName !== null
          ? scrubSignalText(res.message.authorName, secrets)
          : null,
    },
  }
}
