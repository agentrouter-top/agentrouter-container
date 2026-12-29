// Zero-polling real-time SSE stream for `platform_signals` (catch-up + live EventEmitter push + gap recovery).
import type { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import type { PlatformSignal } from '@agentrouter-top/container-protocol'
import {
  listPlatformSignals,
  type ListPlatformSignalsQuery,
} from './platform-signals-repo.ts'

export interface SignalSseCleanupOptions {
  immediate?: boolean
  restarting?: boolean
  retryMs?: number
  reason?: string
}

export type SignalSseCleanupFn = (options?: boolean | SignalSseCleanupOptions) => void

export interface PlatformSignalsSseContext {
  store: {
    pool: Pool
    eventsBus: EventEmitter
  }
  config: {
    sseKeepaliveIntervalMs: number
  }
  activeSseCleanups: Set<SignalSseCleanupFn>
  getBuildHash?: () => string
}

export function matchesSignalFilters(
  signal: PlatformSignal,
  filters: ListPlatformSignalsQuery,
): boolean {
  if (filters.topics && filters.topics.length > 0 && !filters.topics.includes(signal.topic)) {
    return false
  }
  if (filters.statuses && filters.statuses.length > 0 && !filters.statuses.includes(signal.status)) {
    return false
  }
  if (
    filters.severities &&
    filters.severities.length > 0 &&
    !filters.severities.includes(signal.severity)
  ) {
    return false
  }
  if (filters.projectId && signal.projectId !== filters.projectId) {
    return false
  }
  if (filters.threadId && signal.threadId !== filters.threadId) {
    return false
  }
  return true
}

export function matchesSignalUpdateFilters(
  signal: PlatformSignal,
  filters: ListPlatformSignalsQuery,
): boolean {
  if (filters.topics && filters.topics.length > 0 && !filters.topics.includes(signal.topic)) {
    return false
  }
  if (
    filters.severities &&
    filters.severities.length > 0 &&
    !filters.severities.includes(signal.severity)
  ) {
    return false
  }
  if (filters.projectId && signal.projectId !== filters.projectId) {
    return false
  }
  if (filters.threadId && signal.threadId !== filters.threadId) {
    return false
  }
  return true
}

/**
 * Opens a ZERO-POLLING real-time SSE stream for `platform_signals`.
 * Performs one bounded catch-up query on connect, then pushes live via `store.eventsBus`
 * with gap-detection fallback ONLY when `signal.seq > lastObservedSeq + 1`.
 */
export function openPlatformSignalsSseStream(
  ctx: PlatformSignalsSseContext,
  initialAfterSeq: number,
  filters: ListPlatformSignalsQuery,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  res.write(': connected platform_signals\n\n')
  const buildHash = typeof ctx.getBuildHash === 'function' ? ctx.getBuildHash() : ''
  res.write(
    `event: server_hello\ndata: ${JSON.stringify({
      channel: 'platform_signals',
      buildHash,
      afterSeq: initialAfterSeq,
    })}\n\n`,
  )

  let lastSentSeq = Math.max(0, initialAfterSeq)
  let lastObservedSeq = Math.max(0, initialAfterSeq)
  let closed = false
  let draining = false
  let drainRequested = false
  let initialCatchupComplete = false

  const writeSignalFrame = (signal: PlatformSignal) => {
    if (closed) return
    if (signal.seq <= lastSentSeq) return
    lastSentSeq = signal.seq
    if (signal.seq > lastObservedSeq) lastObservedSeq = signal.seq
    try {
      res.write(`id: ${signal.seq}\nevent: platform_signal\ndata: ${JSON.stringify(signal)}\n\n`)
    } catch {
      cleanup(true)
    }
  }

  const drainCatchup = async () => {
    if (closed) return
    if (draining) {
      drainRequested = true
      return
    }
    draining = true
    try {
      while (!closed) {
        drainRequested = false
        const page = await listPlatformSignals(ctx.store.pool, {
          ...filters,
          afterSeq: lastSentSeq,
          limit: 200,
        })
        for (const sig of page.signals) {
          if (closed) break
          writeSignalFrame(sig)
        }
        if (page.lastSeq > lastSentSeq) {
          lastSentSeq = page.lastSeq
        }
        if (page.lastSeq > lastObservedSeq) {
          lastObservedSeq = page.lastSeq
        }
        if (!page.hasMore && !drainRequested) {
          break
        }
      }
    } catch {
      // Transient DB error during catch-up; next live event will retry gap catch-up.
    } finally {
      draining = false
      initialCatchupComplete = true
      if (drainRequested && !closed) {
        drainRequested = false
        void drainCatchup()
      }
    }
  }

  const onPlatformSignal = (raw: unknown) => {
    if (closed) return
    const sig = raw as PlatformSignal | undefined
    if (!sig || typeof sig.seq !== 'number') return

    // If initial catch-up or a gap catch-up is currently running, queue another pass so order is strict.
    if (!initialCatchupComplete || draining) {
      drainRequested = true
      return
    }

    if (sig.seq <= lastSentSeq) return

    // Hot path: contiguous seq -> push immediately in-memory with ZERO DB queries.
    if (sig.seq === lastObservedSeq + 1) {
      lastObservedSeq = sig.seq
      if (matchesSignalFilters(sig, filters)) {
        writeSignalFrame(sig)
      }
      return
    }

    // Gap detected (e.g. concurrent transaction committed an earlier seq, or non-matching seqs skipped):
    // trigger one bounded catch-up drain to close the gap cleanly in seq ASC order.
    if (sig.seq > lastObservedSeq + 1) {
      void drainCatchup()
    }
  }

  const onPlatformSignalUpdated = (raw: unknown) => {
    if (closed) return
    const sig = raw as PlatformSignal | undefined
    if (!sig || typeof sig.seq !== 'number') return
    if (!matchesSignalUpdateFilters(sig, filters)) return
    try {
      res.write(`event: platform_signal_updated\ndata: ${JSON.stringify(sig)}\n\n`)
    } catch {
      cleanup(true)
    }
  }

  // Subscribe BEFORE running initial catch-up so no signal committed during catch-up is missed.
  ctx.store.eventsBus.on('platform_signal', onPlatformSignal)
  ctx.store.eventsBus.on('platform_signal_updated', onPlatformSignalUpdated)

  // ZERO DB polling interval! Only lightweight SSE keepalive comment frames.
  const keepaliveTimer = setInterval(() => {
    if (closed) return
    try {
      res.write(': keepalive\n\n')
    } catch {
      cleanup(true)
    }
  }, ctx.config.sseKeepaliveIntervalMs)
  keepaliveTimer.unref?.()

  const cleanup: SignalSseCleanupFn = (options = false) => {
    if (closed) return
    const opts: SignalSseCleanupOptions =
      typeof options === 'boolean' ? { immediate: options } : (options ?? {})
    if (opts.restarting) {
      const retryMs =
        typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0
          ? Math.round(opts.retryMs)
          : 300
      const reason =
        typeof opts.reason === 'string' && opts.reason.trim()
          ? opts.reason.trim()
          : 'rolling_update'
      try {
        res.write(`event: server_restarting\ndata: ${JSON.stringify({ reason, retryMs })}\n\n`)
      } catch {
        // ignore broken pipe during graceful shutdown
      }
    }
    closed = true
    clearInterval(keepaliveTimer)
    ctx.store.eventsBus.off('platform_signal', onPlatformSignal)
    ctx.store.eventsBus.off('platform_signal_updated', onPlatformSignalUpdated)
    ctx.activeSseCleanups.delete(cleanup)
    try {
      res.end()
    } catch {
      // ignore
    }
  }

  ctx.activeSseCleanups.add(cleanup)
  req.on('close', () => cleanup(false))
  res.on('close', () => cleanup(false))

  void drainCatchup()
}
