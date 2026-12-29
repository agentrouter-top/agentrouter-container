// Entitlement, duration-cap, budget-ceiling, and dispatch-lease admission gate before chunk ASR.
import type { Pool } from 'pg'
import type { MeetingAsrPauseReason } from '@agentrouter-top/container-protocol'
import type { ContainerStore } from '../../../store.ts'
import { logMeetingTelemetry } from '../meetings-helpers.ts'
import { pauseSessionAsr } from './stale-and-lease.ts'

export interface BudgetAndLeaseGateInput {
  pool: Pool
  store: ContainerStore
  resolveLane: () => string
  sessionRow: Record<string, unknown>
  chunkRow: Record<string, unknown>
}

export async function checkBudgetAndLeaseBeforeAsr(
  input: BudgetAndLeaseGateInput,
): Promise<{ allowed: boolean; effectiveLane: string }> {
  const { pool, store, resolveLane, sessionRow, chunkRow } = input
  const chunkId = String(chunkRow.id)
  const sessionId = String(sessionRow.id)
  const projectId = String(sessionRow.project_id)
  const charged = Number(sessionRow.charged_credits ?? 0)
  const ceiling = Number(sessionRow.budget_ceiling_credits ?? 1500)
  const effectiveLane = resolveLane()
  const dispatchId = sessionRow.lane_lease_dispatch_id
    ? String(sessionRow.lane_lease_dispatch_id)
    : `mtg:${sessionId}`

  const subject = String(sessionRow.subject ?? '')
  if (subject && typeof store.evaluateAccountEntitlement === 'function') {
    const isGuest =
      subject.startsWith('gst_') &&
      (typeof store.hasCustomerAccount !== 'function' ||
        !(await store.hasCustomerAccount(subject)))
    const isExplicitOperator =
      !isGuest &&
      !subject.startsWith('gst_') &&
      Array.isArray(store.operatorSubjects) &&
      store.operatorSubjects.includes(subject)
    const { resolved, decision } = await store.evaluateAccountEntitlement({
      subject,
      isGuest,
      isExplicitOperator,
      key: 'meetingCaptureEnabled',
    })
    if (!decision.allowed) {
      await pauseSessionAsr(pool, store, sessionId, projectId, chunkId, 'entitlement_duration_cap', dispatchId)
      logMeetingTelemetry('meeting_asr_paused', {
        projectId,
        sessionId,
        reason: 'entitlement_duration_cap',
        entitlementKey: 'meetingCaptureEnabled',
      })
      return { allowed: false, effectiveLane }
    }
    const capMinRaw = resolved.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator &&
      typeof capMinRaw === 'number' &&
      Number.isFinite(capMinRaw) &&
      capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    if (capMin > 0) {
      const capSec = capMin * 60
      const priorRes = await pool.query(
        `SELECT COALESCE(SUM(
           CASE WHEN id = $2 THEN 0
                ELSE GREATEST(COALESCE(asr_duration_sec, 0), COALESCE(duration_ms, 0) / 1000.0)
           END
         ), 0)::float8 AS prior_sec
         FROM meeting_audio_chunks
         WHERE session_id = $1 AND status = 'transcribed'`,
        [sessionId, chunkId],
      )
      const transcribedPriorSec = Number(priorRes.rows[0]?.prior_sec ?? 0)
      const chunkKnownSec = Number(chunkRow.duration_ms ?? 0) / 1000
      if (transcribedPriorSec >= capSec || transcribedPriorSec + chunkKnownSec > capSec) {
        await pauseSessionAsr(pool, store, sessionId, projectId, chunkId, 'entitlement_duration_cap', dispatchId)
        logMeetingTelemetry('meeting_asr_paused', {
          projectId,
          sessionId,
          reason: 'entitlement_duration_cap',
          transcribedPriorSec,
          capSec,
        })
        return { allowed: false, effectiveLane }
      }
    }
  }

  if (charged >= ceiling) {
    await pauseSessionAsr(pool, store, sessionId, projectId, chunkId, 'budget_ceiling', dispatchId)
    logMeetingTelemetry('meeting_asr_paused', {
      projectId,
      sessionId,
      reason: 'budget_ceiling',
      chargedCredits: charged,
      budgetCeilingCredits: ceiling,
    })
    return { allowed: false, effectiveLane }
  }

  const lease = await store.acquireWorkerDispatchLease(projectId, {
    dispatchId,
    lane: effectiveLane,
    estimatedCredits: Math.min(Math.max(1, ceiling - charged), 200),
    estimatedTokens: 30_000,
    leaseTtlSeconds: 900,
  })
  const leaseDenied =
    lease.reason !== 'manual_release_mode' &&
    (!lease.admitted || lease.decision?.allowed === false)
  if (leaseDenied) {
    const pauseReason: MeetingAsrPauseReason =
      lease.workerQuotaState === 'exhausted' || lease.decision?.state === 'exhausted'
        ? 'quota_exhausted'
        : 'reserve_only'
    await pauseSessionAsr(pool, store, sessionId, projectId, chunkId, pauseReason, dispatchId)
    logMeetingTelemetry('meeting_asr_paused', {
      projectId,
      sessionId,
      reason: pauseReason,
      workerQuotaState: lease.workerQuotaState,
    })
    return { allowed: false, effectiveLane }
  }
  if (lease.admitted && !sessionRow.lane_lease_dispatch_id) {
    await pool.query(
      `UPDATE meeting_sessions SET lane_lease_dispatch_id = $2, updated_at = NOW() WHERE id = $1`,
      [sessionId, dispatchId],
    )
  }
  return { allowed: true, effectiveLane }
}
