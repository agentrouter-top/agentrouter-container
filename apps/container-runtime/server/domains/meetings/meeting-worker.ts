// Non-Blocking Async Meeting Transcription Worker (`FOR UPDATE SKIP LOCKED`) — thin loop orchestrator.
// - Atomic stale-lock reclamation, cancelled-session unlock, and SIGTERM AbortSignal teardown
// - Delegates chunk claiming/finalization, gating, and ASR processing to `./worker/*`
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { RuntimeConfig } from '../../config.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { sanitizeAsrErrorText } from '../voice/asr-client.ts'
import { resolveEffectiveMeetingBillingLane } from './meetings-helpers.ts'
import { ensureMeetingsSchema } from './meetings-schema.ts'
import { claimNextChunks, queueGlobalPassLiveSessions } from './worker/chunk-claim-and-finalize.ts'
import { processSingleChunk } from './worker/chunk-processor.ts'
import { reclaimStaleLocks } from './worker/stale-and-lease.ts'
import {
  finalizeReadyMeetingSessions,
  reapExpiredMeetingChunks,
  type MeetingArchiverDeps,
} from './meeting-archiver.ts'

export interface MeetingWorkerOptions {
  pool: Pool
  storage: SandboxStorage
  store: ContainerStore
  config: RuntimeConfig
  pollIntervalMs?: number
  autoNudge?: boolean
  reaperIntervalMs?: number
  concurrency?: number
  fetchImpl?: typeof fetch
}

export interface MeetingWorkerTickResult {
  reclaimedStale: number
  processedChunks: number
  finalizedSessions: number
  reapedSessions: number
}

export interface MeetingWorker {
  nudge: () => void
  runOnce: () => Promise<MeetingWorkerTickResult>
  reapOnce: () => Promise<number>
  stop: () => Promise<void>
}

export function startMeetingWorker(options: MeetingWorkerOptions): MeetingWorker {
  const { pool, storage, store, config } = options
  const archiverDeps: MeetingArchiverDeps = { pool, storage, store, config }
  const workerId = `mwk_${process.pid}_${randomUUID().slice(0, 8)}`
  const concurrency = Math.max(
    1,
    Math.min(16, Math.floor(options.concurrency ?? config.meetingWorkerConcurrency ?? 3)),
  )
  const pollIntervalMs =
    options.pollIntervalMs !== undefined
      ? options.pollIntervalMs
      : (config.meetingWorkerPollMs ?? 1500)
  const autoNudge = options.autoNudge ?? pollIntervalMs > 0
  const reaperIntervalMs = options.reaperIntervalMs ?? 3_600_000
  const chunkTimeoutMs = config.meetingAsrChunkTimeoutMs ?? 60_000
  const longTimeoutMs = config.meetingAsrLongTimeoutMs ?? 300_000

  let stopped = false
  let tickRunning = false
  let nudgePending = false
  let inFlightTick: Promise<MeetingWorkerTickResult> | null = null
  let lastReapAtMs = 0
  const stopAbortController = new AbortController()

  const resolveLane = (): string =>
    resolveEffectiveMeetingBillingLane(
      store.meetings.getConfig().billing.lane,
      store.resolveLaneQuotaPolicy().policy,
    )

  async function runOnce(): Promise<MeetingWorkerTickResult> {
    if (stopped) {
      return { reclaimedStale: 0, processedChunks: 0, finalizedSessions: 0, reapedSessions: 0 }
    }
    if (tickRunning && inFlightTick) {
      nudgePending = true
      return inFlightTick
    }
    tickRunning = true
    const promise = (async (): Promise<MeetingWorkerTickResult> => {
      try {
        await ensureMeetingsSchema(pool)
        const reclaimedStale = await reclaimStaleLocks(pool, store)
        await queueGlobalPassLiveSessions(pool)

        let processedChunks = 0
        if (!stopped && config.asrEnabled && config.asrBaseUrl && config.asrApiKey) {
          const claimed = await claimNextChunks(pool, workerId, concurrency)
          if (claimed.length > 0) {
            await Promise.all(
              claimed.map((chunkRow) =>
                processSingleChunk({
                  pool,
                  storage,
                  store,
                  config,
                  resolveLane,
                  chunkTimeoutMs,
                  longTimeoutMs,
                  fetchImpl: options.fetchImpl,
                  signal: stopAbortController.signal,
                  chunkRow,
                }),
              ),
            )
            processedChunks = claimed.length
            if (autoNudge && !stopped) nudgePending = true
          }
        }

        const finalizedSessions = stopped ? 0 : await finalizeReadyMeetingSessions(archiverDeps)

        let reapedSessions = 0
        if (!stopped && Date.now() - lastReapAtMs >= reaperIntervalMs) {
          lastReapAtMs = Date.now()
          reapedSessions = await reapExpiredMeetingChunks(archiverDeps)
        }

        return { reclaimedStale, processedChunks, finalizedSessions, reapedSessions }
      } finally {
        tickRunning = false
        inFlightTick = null
        if (nudgePending && autoNudge && !stopped) {
          nudgePending = false
          queueMicrotask(() => {
            if (!stopped) void runOnce().catch(() => {})
          })
        }
      }
    })()
    inFlightTick = promise
    return promise
  }

  let pollTimer: ReturnType<typeof setInterval> | null = null
  if (pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (stopped) return
      void runOnce().catch((err) => {
        const safeMsg = sanitizeAsrErrorText(
          err instanceof Error ? err.message : String(err),
          [config.asrApiKey, config.asrBaseUrl],
        )
        process.stderr.write(`[container-runtime] meeting worker tick error: ${safeMsg}\n`)
      })
    }, pollIntervalMs)
    pollTimer.unref?.()
  }

  const nudge = () => {
    if (stopped || !autoNudge) return
    if (tickRunning) {
      nudgePending = true
      return
    }
    void runOnce().catch(() => {})
  }

  store.meetings.setWorkerNudge(nudge)

  return {
    nudge,
    runOnce,
    reapOnce: () => reapExpiredMeetingChunks(archiverDeps),
    stop: async () => {
      stopped = true
      nudgePending = false
      if (!stopAbortController.signal.aborted) {
        stopAbortController.abort(new Error('meeting_worker_stopped'))
      }
      store.meetings.setWorkerNudge(null)
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (inFlightTick) {
        await inFlightTick.catch(() => {})
      }
    },
  }
}
