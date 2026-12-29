// Atomic multi-replica pulse claiming, bounded stale-lock reclamation,
// lock release / reservation rollback, and secret-safe stderr error sanitization.
import type { Pool } from 'pg'
import type { AgentPulseRecord, AgentPulseWakeupPolicy } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { mapAgentPulseRow } from '../pulse-repo.ts'

export const STALE_LOCK_SECONDS = 120
export const STALE_LOCK_RECLAIM_LIMIT = 100
export const SCHEDULED_EVAL_COOLDOWN_MS = 60_000
export const PAUSED_SKIP_BACKOFF_MS = 30 * 60_000
export const MAX_SKIP_DRAIN_ROUNDS = 5

export interface PulseReservationSnapshot {
  lastFiredAt: string | null
  lastEffectiveWakeup: AgentPulseWakeupPolicy | null
  lastSignalId: string | null
}

export function sanitizePulseWorkerError(err: unknown, maxLength = 320): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown error')
  const redacted = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
    .replace(
      /([?&](?:token|access_token|refresh_token|api_?key|secret|password|passwd|authorization|signature|sig|key)=)[^&\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(?:art|brg|adm|whsec)_[A-Za-z0-9._-]{6,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]')
    .replace(
      /\b((?:authorization|token|secret|password|passwd|api[_-]?key)\s*[:=]\s*)[^\s,;'"`]+/gi,
      '$1[REDACTED]',
    )
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const cap = Math.max(16, Math.floor(maxLength) || 320)
  if (!redacted) return 'unknown error'
  return redacted.length > cap ? `${redacted.slice(0, cap - 1)}…` : redacted
}

export async function reclaimStalePulseLocks(
  pool: Pool,
  now: Date,
  limit = STALE_LOCK_RECLAIM_LIMIT,
): Promise<number> {
  const cutoffIso = new Date(now.getTime() - STALE_LOCK_SECONDS * 1000).toISOString()
  const boundedLimit = Math.max(
    1,
    Math.min(STALE_LOCK_RECLAIM_LIMIT, Math.floor(limit) || STALE_LOCK_RECLAIM_LIMIT),
  )
  return withTransaction(pool, async (client) => {
    const stale = await client.query(
      `SELECT id FROM agent_pulses
       WHERE locked_at IS NOT NULL AND locked_at < $1::timestamptz
       ORDER BY locked_at ASC, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [cutoffIso, boundedLimit],
    )
    if (stale.rows.length === 0) return 0
    const ids = stale.rows.map((r) => String(r.id))
    const upd = await client.query(
      `UPDATE agent_pulses
       SET locked_by = NULL, locked_at = NULL, updated_at = NOW()
       WHERE id = ANY($1::text[])
       RETURNING id`,
      [ids],
    )
    return upd.rows.length
  })
}

export async function claimDuePulses(
  pool: Pool,
  workerId: string,
  now: Date,
  batchLimit: number,
): Promise<AgentPulseRecord[]> {
  return withTransaction(pool, async (client) => {
    const due = await client.query(
      `SELECT id FROM agent_pulses
       WHERE status IN ('active', 'deferred_quiet', 'deferred_quota')
         AND next_fire_at IS NOT NULL AND next_fire_at <= $1::timestamptz
         AND locked_at IS NULL
       ORDER BY next_fire_at ASC, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [now.toISOString(), batchLimit],
    )
    if (due.rows.length === 0) return []
    const ids = due.rows.map((r) => String(r.id))
    const upd = await client.query(
      `UPDATE agent_pulses
       SET locked_by = $2, locked_at = $3::timestamptz, updated_at = NOW()
       WHERE id = ANY($1::text[])
       RETURNING *`,
      [ids, workerId, now.toISOString()],
    )
    return upd.rows.map(mapAgentPulseRow)
  })
}

export async function releasePulseLockSafe(
  pool: Pool,
  pulseId: string,
  rollbackReservation?: PulseReservationSnapshot,
): Promise<void> {
  try {
    if (rollbackReservation) {
      await pool.query(
        `UPDATE agent_pulses
         SET last_fired_at = $2::timestamptz,
             last_effective_wakeup = $3,
             last_signal_id = $4,
             locked_by = NULL,
             locked_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [
          pulseId,
          rollbackReservation.lastFiredAt,
          rollbackReservation.lastEffectiveWakeup,
          rollbackReservation.lastSignalId,
        ],
      )
    } else {
      await pool.query(
        `UPDATE agent_pulses
         SET locked_by = NULL, locked_at = NULL, updated_at = NOW()
         WHERE id = $1`,
        [pulseId],
      )
    }
  } catch {
    // Non-fatal cleanup guard: avoid masking the originating error or aborting batch recovery.
  }
}

export async function resolveMostRecentActiveProjectId(
  pool: Pool,
  ownerSubject: string,
): Promise<string | null> {
  const res = await pool.query(
    `SELECT id FROM projects
     WHERE subject = $1 AND purged_at IS NULL AND archived_at IS NULL
       AND status NOT IN ('archived', 'completed', 'cancelled', 'accepted')
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [ownerSubject],
  )
  return res.rows[0]?.id ? String(res.rows[0].id) : null
}

export function createSubjectLock(): <T>(subject: string, fn: () => Promise<T>) => Promise<T> {
  const mutexes = new Map<string, Promise<void>>()
  return async function withSubjectLock<T>(subject: string, fn: () => Promise<T>): Promise<T> {
    const prev = mutexes.get(subject) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const chained = prev.then(() => gate)
    mutexes.set(subject, chained)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (mutexes.get(subject) === chained) mutexes.delete(subject)
    }
  }
}

export interface AgentPulseWorkerTickResult {
  reclaimedStale: number
  claimedPulses: number
  emittedPulses: number
  deferredPulses: number
  skippedPulses: number
  scheduledEnqueued: number
}

export interface AgentPulseWorkerStatus {
  enabled: boolean
  pollIntervalMs: number
  lastTickAt: string | null
  activePackIds: string[]
}
