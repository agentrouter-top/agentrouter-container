import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { resolveProjectEffectiveReleaseMode } from '../../config.ts'
import { mergeAutoReleaseSubjectsFromOverrides } from '../../domains/operator/operator-overrides-query.ts'
import { normalizeProjectEventForStream } from '../../domains/projects/event-normalizer.ts'
import { getSseProjectHub, type SseProjectSubscriber } from '../../domains/projects/sse-project-hub.ts'
import type { ProjectAccessContext } from '../../domains/shared/types.ts'
import {
  getExecutorLivenessSnapshot,
  type ExecutorLivenessSnapshot,
  type ProjectFreshnessSnapshot,
} from '../../domains/signals/turn-sla-watchdog.ts'
import type { RouteContext, SseCleanupFn, SseCleanupOptions } from '../helpers.ts'

// Drop stalled SSE subscribers whose socket write buffer exceeds 2 MiB to prevent unbounded RAM growth.
export const MAX_SSE_BACKPRESSURE_BYTES = 2 * 1024 * 1024
export const DEFAULT_SSE_EXECUTOR_LIVENESS_CACHE_TTL_MS = 5_000

interface CachedExecutorLivenessEntry {
  value?: ExecutorLivenessSnapshot
  expiresAtMs: number
  inFlight?: Promise<ExecutorLivenessSnapshot>
}

// Process-level WeakMap keyed by Pool so all SSE tabs share one 5s liveness query (single-flight)
// without leaking memory or cross-contaminating isolated test pools.
const sseExecutorLivenessCache = new WeakMap<Pool, Map<number, CachedExecutorLivenessEntry>>()

export function getCachedExecutorLivenessSnapshot(
  pool: Pool,
  onlineTtlMs: number,
  options: {
    cacheTtlMs?: number
    nowMs?: number
    fetchSnapshot?: (p: Pool, ttlMs: number) => Promise<ExecutorLivenessSnapshot>
  } = {},
): Promise<ExecutorLivenessSnapshot> {
  const normalizedOnlineTtlMs = Math.max(5_000, Math.floor(onlineTtlMs))
  const cacheTtlMs = Math.max(
    100,
    Math.floor(options.cacheTtlMs ?? DEFAULT_SSE_EXECUTOR_LIVENESS_CACHE_TTL_MS),
  )
  const nowMs = options.nowMs ?? Date.now()
  const fetchSnapshot = options.fetchSnapshot ?? getExecutorLivenessSnapshot

  let byTtl = sseExecutorLivenessCache.get(pool)
  if (!byTtl) {
    byTtl = new Map<number, CachedExecutorLivenessEntry>()
    sseExecutorLivenessCache.set(pool, byTtl)
  }

  const existing = byTtl.get(normalizedOnlineTtlMs)
  if (existing?.value && nowMs < existing.expiresAtMs) {
    return Promise.resolve(existing.value)
  }
  if (existing?.inFlight) {
    return existing.inFlight
  }

  const entry: CachedExecutorLivenessEntry = existing ?? { expiresAtMs: 0 }
  const promise = fetchSnapshot(pool, normalizedOnlineTtlMs)
    .then((snap) => {
      entry.value = snap
      entry.expiresAtMs = (options.nowMs ?? Date.now()) + cacheTtlMs
      entry.inFlight = undefined
      return snap
    })
    .catch((err) => {
      entry.inFlight = undefined
      throw err
    })
  entry.inFlight = promise
  byTtl.set(normalizedOnlineTtlMs, entry)
  return promise
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function writeRestartNotice(res: ServerResponse, opts: SseCleanupOptions): void {
  const retryMs =
    typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0
      ? Math.round(opts.retryMs)
      : 300
  const reason =
    typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : 'rolling_update'
  try {
    res.write(`event: server_restarting\ndata: ${JSON.stringify({ reason, retryMs })}\n\n`)
  } catch { /* ignore broken pipe during graceful shutdown */ }
}

export function openSseStream(
  ctx: RouteContext,
  projectId: string,
  initialAfterSeq: number,
  req: IncomingMessage,
  res: ServerResponse,
  access?: ProjectAccessContext,
  initialDeliveryReleaseMode: 'auto' | 'manual_release' = 'auto',
  projectOwnerSubject?: string,
  liveTeamBoardEntitled = true,
  initialFreshness?: ProjectFreshnessSnapshot,
  options: { normalizeForV2?: boolean } = {},
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  res.write(`: connected ${projectId}\n\n`)
  const buildHash = typeof ctx.getBuildHash === 'function' ? ctx.getBuildHash() : ''
  res.write(`event: server_hello\ndata: ${JSON.stringify({ projectId, buildHash })}\n\n`)

  let closed = false
  let pendingSseBytesOut = 0
  let sseTrafficTimer: ReturnType<typeof setTimeout> | null = null
  let unregisterDeferredFlush: (() => void) | null = null
  let unsubscribeFromHub: (() => void) | null = null
  let lastTurnProgressAt: string | null = initialFreshness?.lastTurnProgressAt ?? null

  const bumpTurnProgressAt = (iso: string | null | undefined) => {
    if (iso && (!lastTurnProgressAt || Date.parse(iso) > Date.parse(lastTurnProgressAt))) {
      lastTurnProgressAt = iso
    }
  }

  const flushSseTraffic = () => {
    if (sseTrafficTimer) { clearTimeout(sseTrafficTimer); sseTrafficTimer = null }
    if (unregisterDeferredFlush) { unregisterDeferredFlush(); unregisterDeferredFlush = null }
    const bytesToFlush = pendingSseBytesOut
    if (bytesToFlush > 0) {
      pendingSseBytesOut = 0
      ctx.store.recordProjectTraffic(projectId, { bridgeEventsBytesOut: bytesToFlush })
    }
  }

  const scheduleSseTrafficFlush = (delayMs = 1000) => {
    if (sseTrafficTimer) return
    sseTrafficTimer = setTimeout(() => { sseTrafficTimer = null; flushSseTraffic() }, delayMs)
    sseTrafficTimer.unref?.()
  }

  const writeSseFrame = (frame: string, recordTraffic = true): boolean => {
    if (closed) return false
    if (res.writableEnded || res.destroyed) { cleanup(false); return false }
    if (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
      cleanup(false)
      return false
    }
    try { res.write(frame) } catch { cleanup(false); return false }
    if (recordTraffic) {
      pendingSseBytesOut += Buffer.byteLength(frame, 'utf8')
      if (!closed) scheduleSseTrafficFlush(1000)
    }
    return true
  }

  const sendEvent = (eventName: string, data: unknown, recordTraffic = true) => {
    if (closed) return
    try {
      writeSseFrame(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`, recordTraffic)
    } catch { cleanup(false) }
  }

  const isCustomerNonOperator = Boolean(access && !access.isExplicitOperator)
  let manualReleaseActive = initialDeliveryReleaseMode === 'manual_release'
  const isManualCustomer = () => isCustomerNonOperator && manualReleaseActive

  const isWorkingAnnotationForCustomer = async (annotation: unknown): Promise<boolean> => {
    if (!isManualCustomer()) return false
    const rec = asRecord(annotation)
    const anchor = asRecord(rec?.anchor)
    const targetKind = String(anchor?.targetKind ?? rec?.targetKind ?? '')
    const targetId = String(anchor?.targetId ?? rec?.targetId ?? '')
    if (targetKind !== 'file' || !targetId) return false
    try {
      const { rows } = await ctx.store.pool.query(
        `SELECT area FROM sandbox_files WHERE id = $1 AND project_id = $2`,
        [targetId, projectId],
      )
      return String(rows[0]?.area ?? '') === 'working'
    } catch { return true }
  }

  const hubSubscriber: SseProjectSubscriber = {
    lastSentSeq: Math.max(0, initialAfterSeq),
    initialSynced: false,
    isCustomerNonOperator,
    liveTeamBoardEntitled,
    isManualReleaseActive: () => manualReleaseActive,
    isClosed: () => closed,
    deliverEvent: (evt) => {
      if (evt.actor.role !== 'customer' && evt.payload.kind !== 'turn_status') {
        bumpTurnProgressAt(evt.createdAt)
      }
      try {
        if (options.normalizeForV2) {
          const event = normalizeProjectEventForStream(evt)
          if (!event) return
          writeSseFrame(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(event)}\n\n`)
          return
        }
        if (evt.payload.kind === 'turn_status') return
        writeSseFrame(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
      } catch { cleanup(false) }
    },
    deliverSynced: (lastSeq) => {
      const freshness = initialFreshness
        ? {
            executorOnline: initialFreshness.executorOnline,
            executorOnlineCount: initialFreshness.executorOnlineCount,
            lastExecutorHeartbeatAt: initialFreshness.lastExecutorHeartbeatAt,
            lastTurnProgressAt,
          }
        : null
      sendEvent('sse_synced', { projectId, lastSeq, ...(freshness ?? {}) })
      if (freshness) sendEvent('executor_status', { projectId, ...freshness }, false)
    },
  }

  let lastStoredReleaseMode: string = initialDeliveryReleaseMode ?? 'auto'
  const onReleaseMode = (mode: unknown) => {
    lastStoredReleaseMode = typeof mode === 'string' ? mode : 'auto'
    void mergeAutoReleaseSubjectsFromOverrides(
      ctx.store.pool,
      projectOwnerSubject ? [projectOwnerSubject] : [],
      ctx.config.autoReleaseSubjects,
    )
      .then((effectiveSet) => {
        if (closed) return
        manualReleaseActive =
          resolveProjectEffectiveReleaseMode(lastStoredReleaseMode, projectOwnerSubject, effectiveSet) ===
          'manual_release'
      })
      .catch(() => {})
  }
  const onAutoReleaseOverride = (overrideVal: unknown) => {
    if (closed || !projectOwnerSubject) return
    if (overrideVal === true) { manualReleaseActive = false; return }
    void ctx.store.pool
      .query(`SELECT delivery_release_mode FROM projects WHERE id = $1 LIMIT 1`, [projectId])
      .then((r) => {
        if (closed) return
        const storedMode = r.rows[0]?.delivery_release_mode
          ? String(r.rows[0].delivery_release_mode)
          : lastStoredReleaseMode
        lastStoredReleaseMode = storedMode
        const effectiveSet = new Set<string>(ctx.config.autoReleaseSubjects)
        if (overrideVal === false) effectiveSet.delete(projectOwnerSubject)
        manualReleaseActive =
          resolveProjectEffectiveReleaseMode(storedMode, projectOwnerSubject, effectiveSet) ===
          'manual_release'
      })
      .catch(() => {})
  }

  const onAnnotationEvent = (annotation: unknown) => {
    if (closed) return
    if (!isManualCustomer()) { sendEvent('annotation_event', { projectId, annotation }); return }
    void (async () => {
      if (closed || (await isWorkingAnnotationForCustomer(annotation))) return
      sendEvent('annotation_event', { projectId, annotation })
    })()
  }

  const handleArtifactEvent = (
    eventName: 'artifact_upserted' | 'artifact_archived',
    rawPayload: unknown,
    stripArea: boolean,
  ) => {
    if (closed) return
    if (!isManualCustomer()) { sendEvent(eventName, rawPayload); return }
    const rec = asRecord(rawPayload)
    const area = stripArea ? rec?.area : asRecord(rec?.artifact)?.area
    if (area === 'working') return
    void (async () => {
      if (closed) return
      try {
        const safeCounts = await ctx.store.artifacts.computeCounts(projectId, true)
        if (closed) return
        const base = stripArea ? (({ area: _area, ...rest }) => rest)(rec ?? {}) : (rec ?? {})
        writeSseFrame(`event: ${eventName}\ndata: ${JSON.stringify({ ...base, counts: safeCounts })}\n\n`)
      } catch { /* ignore transient count error */ }
    })()
  }

  const busSubscriptions: Array<[string, (...args: unknown[]) => void]> = [
    [
      `studio_status:${projectId}`,
      (studioStatus) => {
        if (closed || isManualCustomer()) return
        const rec = asRecord(studioStatus)
        bumpTurnProgressAt(typeof rec?.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString())
        sendEvent('studio_status', { projectId, studioStatus, lastTurnProgressAt })
      },
    ],
    [`usage_status:${projectId}`, (usageSummary) => sendEvent('usage_status', { projectId, usageSummary })],
    [`annotation:${projectId}`, onAnnotationEvent],
    [
      `canvas_focus:${projectId}`,
      (focusPayload) => {
        if (!closed && !(isManualCustomer() && asRecord(focusPayload)?.area === 'working')) {
          sendEvent('canvas_focus', focusPayload)
        }
      },
    ],
    [`artifact_upserted:${projectId}`, (p) => handleArtifactEvent('artifact_upserted', p, false)],
    [`artifact_archived:${projectId}`, (p) => handleArtifactEvent('artifact_archived', p, true)],
    [`meeting_session_updated:${projectId}`, (p) => sendEvent('meeting_session_updated', p)],
    [`meeting_chunk_transcribed:${projectId}`, (p) => sendEvent('meeting_chunk_transcribed', p)],
    [`meeting_session_finalized:${projectId}`, (p) => sendEvent('meeting_session_finalized', p)],
    [`release_mode:${projectId}`, onReleaseMode],
  ]
  if (projectOwnerSubject) {
    busSubscriptions.push([`auto_release_override:${projectOwnerSubject}`, onAutoReleaseOverride])
  }
  for (const [channel, listener] of busSubscriptions) ctx.store.eventsBus.on(channel, listener)

  const keepaliveTimer = setInterval(() => {
    if (!writeSseFrame(': keepalive\n\n', false)) return
    if (!initialFreshness) return
    void getCachedExecutorLivenessSnapshot(ctx.store.pool, ctx.config.executorOnlineTtlMs)
      .then((snap) => {
        if (!closed) sendEvent('executor_status', { projectId, ...snap, lastTurnProgressAt }, false)
      })
      .catch(() => {})
  }, ctx.config.sseKeepaliveIntervalMs)
  keepaliveTimer.unref?.()

  const onDisconnect = () => cleanup(false)

  const cleanup: SseCleanupFn = (options = false) => {
    if (closed) return
    const opts: SseCleanupOptions =
      typeof options === 'boolean' ? { immediate: options } : (options ?? {})
    const immediate = Boolean(opts.immediate || opts.restarting)
    if (opts.restarting) writeRestartNotice(res, opts)
    closed = true
    if (unsubscribeFromHub) { unsubscribeFromHub(); unsubscribeFromHub = null }
    clearInterval(keepaliveTimer)
    if (immediate) {
      flushSseTraffic()
    } else if (pendingSseBytesOut > 0) {
      if (sseTrafficTimer) { clearTimeout(sseTrafficTimer); sseTrafficTimer = null }
      unregisterDeferredFlush = ctx.store.registerDeferredTrafficFlush(flushSseTraffic)
      scheduleSseTrafficFlush(1000)
    }
    for (const [channel, listener] of busSubscriptions) ctx.store.eventsBus.off(channel, listener)
    req.off?.('close', onDisconnect)
    req.off?.('aborted', onDisconnect)
    res.off?.('close', onDisconnect)
    ctx.activeSseCleanups.delete(cleanup)
    try { res.end() } catch { /* ignore */ }
  }

  ctx.activeSseCleanups.add(cleanup)
  req.on('close', onDisconnect)
  req.on('aborted', onDisconnect)
  res.on('close', onDisconnect)

  const hub = getSseProjectHub(ctx.store)
  unsubscribeFromHub = hub.subscribe(projectId, hubSubscriber, {
    pollIntervalMs: ctx.config.ssePollIntervalMs,
  })
}
