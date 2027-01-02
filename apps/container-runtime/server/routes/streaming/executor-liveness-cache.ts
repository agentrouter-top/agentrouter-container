// Process-level WeakMap-by-Pool single-flight 5s cache for SSE executor liveness snapshots.
// Prevents N open SSE browser tabs from firing N PostgreSQL queries on every keepalive tick,
// while isolating independent test pools and never caching transient DB errors.
import type { Pool } from 'pg'
import {
  getExecutorLivenessSnapshot,
  type ExecutorLivenessSnapshot,
} from '../../domains/signals/turn-sla-watchdog.ts'

export const DEFAULT_SSE_EXECUTOR_LIVENESS_CACHE_TTL_MS = 5_000

interface CachedExecutorLivenessEntry {
  value?: ExecutorLivenessSnapshot
  expiresAtMs: number
  inFlight?: Promise<ExecutorLivenessSnapshot>
}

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
