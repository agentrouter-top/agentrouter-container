// Claimed-pulse policy evaluation, reservation-safe mesh signal emission,
// and immediate lock release / reservation rollback on failure.
import type { Pool } from 'pg'
import type { AgentPulseRecord, Project } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import type { AgentPulseConfig } from '../pulse-config.ts'
import { computeNextCronFire, formatLocalTimeIso } from '../pulse-cron.ts'
import { evaluatePulsePolicy } from '../pulse-policy.ts'
import type { emitAgentPulseMeshSignal } from '../pulse-repo.ts'
import {
  PAUSED_SKIP_BACKOFF_MS,
  releasePulseLockSafe,
  resolveMostRecentActiveProjectId,
} from './pulse-claim-and-reclaim.ts'

export type PulseEmitSignalFn = (
  params: Omit<
    Parameters<typeof emitAgentPulseMeshSignal>[0],
    'pool' | 'eventsBus' | 'sameTenantPolicy' | 'pairRateLimitPerMin'
  >,
) => ReturnType<typeof emitAgentPulseMeshSignal>

export interface PulseExecutorDeps {
  pool: Pool
  pulseConfig: AgentPulseConfig
  withSubjectLock: <T>(subject: string, fn: () => Promise<T>) => Promise<T>
  loadProjectSnapshotSafe: (projectId: string | null) => Promise<Project | null>
  emitPulseMeshSignal: PulseEmitSignalFn
}

export async function processClaimedPulse(
  deps: PulseExecutorDeps,
  pulse: AgentPulseRecord,
  now: Date,
): Promise<'emitted' | 'deferred' | 'skipped'> {
  const { pool, pulseConfig, withSubjectLock, loadProjectSnapshotSafe, emitPulseMeshSignal } = deps
  return withSubjectLock(pulse.ownerSubject, async () => {
    let reservedEmit = false
    let emitSucceeded = false

    try {
      const targetProjectId =
        pulse.projectId ?? (await resolveMostRecentActiveProjectId(pool, pulse.ownerSubject))
      const project = await loadProjectSnapshotSafe(targetProjectId)

      const decision = await withTransaction(pool, async (client) => {
        const res = await evaluatePulsePolicy({
          queryable: client,
          acquireAdvisoryLock: true,
          config: pulseConfig,
          ownerSubject: pulse.ownerSubject,
          projectId: targetProjectId,
          project,
          source: pulse.source,
          cueKind: pulse.cueKind,
          packId: pulse.packId,
          timezone: pulse.timezone,
          requestedWakeupPolicy: pulse.wakeupPolicy,
          overrideQuietHours: pulse.overrideQuietHours,
          originalFireAt: pulse.originalFireAt ? new Date(pulse.originalFireAt) : now,
          excludePulseId: pulse.id,
          now,
        })
        if (res.action === 'emit' && res.effectiveWakeupPolicy) {
          await client.query(
            `UPDATE agent_pulses
             SET last_fired_at = $2::timestamptz, last_effective_wakeup = $3, last_signal_id = NULL
             WHERE id = $1`,
            [pulse.id, now.toISOString(), res.effectiveWakeupPolicy],
          )
        }
        return res
      })

      if (decision.action === 'emit' && decision.effectiveWakeupPolicy) {
        reservedEmit = true
      }

      if (decision.action === 'skip') {
        if (decision.deferReason === 'project_terminal') {
          await pool.query(
            `UPDATE agent_pulses
             SET status = 'cancelled', next_fire_at = NULL, last_defer_reason = 'project_terminal',
                 locked_by = NULL, locked_at = NULL, cancelled_at = COALESCE(cancelled_at, NOW()), updated_at = NOW()
             WHERE id = $1`,
            [pulse.id],
          )
        } else {
          const minBackoff = new Date(now.getTime() + PAUSED_SKIP_BACKOFF_MS)
          const nextCron = pulse.cronExpr ? computeNextCronFire(pulse.cronExpr, now, pulse.timezone) : null
          const deferredNext = nextCron && nextCron.getTime() > minBackoff.getTime() ? nextCron : minBackoff
          await pool.query(
            `UPDATE agent_pulses
             SET next_fire_at = $3::timestamptz, last_defer_reason = $2,
                 locked_by = NULL, locked_at = NULL, updated_at = NOW()
             WHERE id = $1`,
            [pulse.id, decision.deferReason ?? 'operator_paused', deferredNext.toISOString()],
          )
        }
        return 'skipped'
      }

      if (decision.action === 'defer_quiet' || decision.action === 'defer_quota') {
        const nextStatus = decision.action === 'defer_quiet' ? 'deferred_quiet' : 'deferred_quota'
        await pool.query(
          `UPDATE agent_pulses
           SET status = $2, original_fire_at = COALESCE(original_fire_at, next_fire_at),
               next_fire_at = $3::timestamptz, last_defer_reason = $4,
               locked_by = NULL, locked_at = NULL, updated_at = NOW()
           WHERE id = $1`,
          [pulse.id, nextStatus, decision.deferUntil, decision.deferReason],
        )
        return 'deferred'
      }

      if (!targetProjectId || !decision.effectiveWakeupPolicy) {
        await releasePulseLockSafe(
          pool,
          pulse.id,
          reservedEmit
            ? {
                lastFiredAt: pulse.lastFiredAt,
                lastEffectiveWakeup: pulse.lastEffectiveWakeup,
                lastSignalId: pulse.lastSignalId,
              }
            : undefined,
        )
        return 'skipped'
      }

      const nextFireCount = pulse.fireCount + 1
      const sent = await emitPulseMeshSignal({
        pulseId: pulse.id,
        projectId: targetProjectId,
        targetRole: pulse.targetRole,
        source: pulse.source,
        triggerKind: pulse.triggerKind,
        cueKind: pulse.cueKind,
        packId: pulse.packId,
        ruleId: pulse.ruleId,
        timezone: pulse.timezone,
        effectiveWakeup: decision.effectiveWakeupPolicy,
        note: pulse.note,
        facts: pulse.facts,
        deferredFromQuietHours: pulse.status === 'deferred_quiet',
        scheduledFor: pulse.originalFireAt ? formatLocalTimeIso(new Date(pulse.originalFireAt), pulse.timezone) : null,
        idempotencyKey: `pulse_fire:${pulse.id}:${nextFireCount}`,
        now,
      })
      emitSucceeded = true

      const hasMoreRecurring =
        Boolean(pulse.cronExpr) && (pulse.maxFires === null || nextFireCount < pulse.maxFires)
      const nextOccurrence = hasMoreRecurring
        ? computeNextCronFire(pulse.cronExpr!, now, pulse.timezone)
        : null

      await pool.query(
        `UPDATE agent_pulses
         SET status = $2, fire_count = $3, next_fire_at = $4::timestamptz, original_fire_at = NULL,
             last_fired_at = $5::timestamptz, last_signal_id = $6, last_effective_wakeup = $7,
             last_defer_reason = $8, locked_by = NULL, locked_at = NULL, updated_at = NOW()
         WHERE id = $1`,
        [
          pulse.id,
          nextOccurrence ? 'active' : 'fired',
          nextFireCount,
          nextOccurrence ? nextOccurrence.toISOString() : null,
          now.toISOString(),
          sent.signalId,
          decision.effectiveWakeupPolicy,
          decision.deferReason,
        ],
      )
      return 'emitted'
    } catch (err) {
      await releasePulseLockSafe(
        pool,
        pulse.id,
        reservedEmit && !emitSucceeded
          ? {
              lastFiredAt: pulse.lastFiredAt,
              lastEffectiveWakeup: pulse.lastEffectiveWakeup,
              lastSignalId: pulse.lastSignalId,
            }
          : undefined,
      )
      throw err
    }
  })
}

export async function drainDuePulseBatches(
  deps: PulseExecutorDeps,
  opts: {
    workerId: string
    now: Date
    batchLimit: number
    maxRounds: number
    isStopped: () => boolean
    claimDue: (workerId: string, now: Date, batchLimit: number) => Promise<AgentPulseRecord[]>
    sanitizeError: (err: unknown) => string
  },
): Promise<{ claimedPulses: number; emittedPulses: number; deferredPulses: number; skippedPulses: number }> {
  let claimedPulses = 0
  let emittedPulses = 0
  let deferredPulses = 0
  let skippedPulses = 0

  for (let round = 0; round < opts.maxRounds && !opts.isStopped(); round += 1) {
    const claimedRows = await opts.claimDue(opts.workerId, opts.now, opts.batchLimit)
    if (claimedRows.length === 0) break
    claimedPulses += claimedRows.length
    let roundSkipped = 0
    for (const pulse of claimedRows) {
      try {
        const outcome = await processClaimedPulse(deps, pulse, opts.now)
        if (outcome === 'emitted') emittedPulses += 1
        else if (outcome === 'deferred') deferredPulses += 1
        else { skippedPulses += 1; roundSkipped += 1 }
      } catch (err) {
        await releasePulseLockSafe(deps.pool, pulse.id)
        process.stderr.write(
          `[container-runtime] agent-pulse worker pulse ${pulse.id} error: ${opts.sanitizeError(err)}\n`,
        )
      }
    }
    if (claimedRows.length < opts.batchLimit || roundSkipped === 0) break
  }

  return { claimedPulses, emittedPulses, deferredPulses, skippedPulses }
}
