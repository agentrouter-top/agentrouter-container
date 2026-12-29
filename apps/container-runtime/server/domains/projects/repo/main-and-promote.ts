// Idempotent race-safe Pinned Main Assistant (`kind='main'`) and zero-copy in-place
// promotion (`chat -> space`) with active-Space quota enforcement.

import { randomUUID } from 'node:crypto'
import {
  PromoteProjectInputSchema,
  type DeliveryReleaseMode,
  type PaymentStatus,
  type Project,
  type ProjectQuotaStatus,
  type ProjectQuotaSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import { enqueueTelemetryEvent } from '../../../telemetry.ts'
import type { EntitlementsService } from '../../billing/entitlements-service.ts'
import {
  loadSubjectAutoReleaseOverride,
  resolveSubjectEffectiveReleaseModeWithOverride,
} from '../../operator/operator-overrides-query.ts'
import {
  currentBillingPeriodKey,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../../shared/types.ts'
import {
  computeAdvisoryLockKeys,
  computeSubjectProjectQuota,
  computeSubjectProjectQuotaWithEntitlement,
  throwActiveProjectLimitError,
} from './quota-and-locks.ts'

const MAIN_ASSISTANT_DEFAULT_TITLE = '主助理'

const SELECT_ACTIVE_MAIN_SQL = `
  SELECT * FROM projects
  WHERE subject = $1
    AND kind = 'main'
    AND purged_at IS NULL
    AND archived_at IS NULL
    AND status NOT IN ('archived', 'deleted', 'purged', 'cancelled')
  ORDER BY created_at ASC
  LIMIT 1
`

export async function ensureMainAssistant(
  ctx: StoreDomainContext,
  mainAssistantMutexes: Map<string, Promise<void>>,
  subjectOrAccess: string | ProjectAccessContext,
  displayName?: string | null,
): Promise<{ project: Project; created: boolean }> {
  const subject = ctx.assertOperatorWorkspaceCreateAccess(subjectOrAccess)
  const policy = ctx.getUsageQuotaPolicy()
  const billingMode = ctx.getBillingMode()

  // Serialize concurrent same-subject `ensureMainAssistant` calls within this runtime instance
  // (avoids single-worker PGlite overlapping-BEGIN collisions while PG advisory lock +
  // conditional unique index `idx_projects_subject_active_main` enforce cross-pod atomicity).
  const prev = mainAssistantMutexes.get(subject) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  mainAssistantMutexes.set(subject, chained)
  await prev

  let row: Record<string, unknown>
  let created: boolean
  try {
    const txRes = await withTransaction(ctx.pool, async (client) => {
    // Advisory lock serializes concurrent tab opens per subject; partial unique index
    // `idx_projects_subject_active_main` + savepoint fallback provides belt-and-suspenders safety.
    const [lk1, lk2] = computeAdvisoryLockKeys('subject_main_assistant', subject)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])

    const existingRes = await client.query(SELECT_ACTIVE_MAIN_SQL, [subject])
    if (existingRes.rows[0]) {
      return { row: existingRes.rows[0] as Record<string, unknown>, created: false }
    }

    // Active Space quota is NOT checked for `kind='main'`, while compute/token billing
    // remains 100% active via the user's resolved billing account.
    const activeBilling = await ctx.resolveActiveBillingAccountTx(client, subject, displayName, {
      grantStarter: true,
    })
    const billingAccount = activeBilling.account
    const activeSub = await ctx.getActiveSubscriptionTx(client, billingAccount.id, false)
    const matchedPlan = activeSub ? ctx.findMonthlyPlan(activeSub.planId) : null

    let memberUsed = 0
    if (billingAccount.type === 'organization') {
      const useRes = await client.query(
        `SELECT billable_tokens
         FROM billing_member_period_usage
         WHERE billing_account_id = $1 AND subject = $2 AND period_key = $3`,
        [billingAccount.id, subject, currentBillingPeriodKey()],
      )
      memberUsed = useRes.rows[0] ? Number(useRes.rows[0].billable_tokens ?? 0) : 0
    }

    const hasActiveMonthlyPass = Boolean(
      activeSub && activeSub.monthlyTokensTotal > activeSub.monthlyTokensUsed,
    )
    const planWaivesOutcomeFee = matchedPlan ? matchedPlan.waiveOutcomeFee : true
    const memberBlocked =
      billingAccount.type === 'organization' &&
      activeBilling.memberMonthlyTokenLimit !== null &&
      memberUsed >= activeBilling.memberMonthlyTokenLimit
    const paymentStatus: PaymentStatus =
      hasActiveMonthlyPass && planWaivesOutcomeFee
        ? 'waived'
        : billingMode === 'payg' && !memberBlocked
          ? 'waived'
          : 'unpaid'
    const initialQuotaStatus: ProjectQuotaStatus = memberBlocked
      ? 'blocked_member_limit'
      : 'normal'
    const initialStage = ctx.container.stages[0]?.id ?? null

    const dbAutoRelease = await loadSubjectAutoReleaseOverride(client, subject)
    const deliveryReleaseMode: DeliveryReleaseMode = resolveSubjectEffectiveReleaseModeWithOverride(
      {
        dbAutoRelease,
        globalDeliveryReleaseMode: ctx.deliveryReleaseMode,
        autoReleaseSubjects: ctx.autoReleaseSubjects,
        subject,
      },
    )

    const id = `prj_${randomUUID().slice(0, 12)}`
    const intakeData = { entry: 'blank_project', kind: 'main' }

    await client.query(`SAVEPOINT sp_insert_main_assistant`)
    try {
      const { rows } = await client.query(
        `INSERT INTO projects (
           id, container_id, subject, billing_account_id, title, kind, status, workflow_mode,
           collaboration_mode, delivery_release_mode, payment_status, upload_unlocked, studio_status,
           quota_status, usage_monthly_pass_tokens, current_stage_id, intake_data,
           mounted_vault_profile_id, last_event_seq, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, 'main', 'open', 'direct',
           'autonomous', $6, $7, TRUE, NULL,
           $8, 0, $9, $10::jsonb,
           NULL, 0, NOW(), NOW()
         )
         RETURNING *`,
        [
          id,
          ctx.container.id,
          subject,
          billingAccount.id,
          MAIN_ASSISTANT_DEFAULT_TITLE,
          deliveryReleaseMode,
          paymentStatus,
          initialQuotaStatus,
          initialStage,
          JSON.stringify(intakeData),
        ],
      )
      await client.query(`RELEASE SAVEPOINT sp_insert_main_assistant`)
      return { row: rows[0] as Record<string, unknown>, created: true }
    } catch (err) {
      const pgCode = (err as { code?: string } | null)?.code
      if (pgCode === '23505') {
        await client.query(`ROLLBACK TO SAVEPOINT sp_insert_main_assistant`)
        await client.query(`RELEASE SAVEPOINT sp_insert_main_assistant`)
        const winnerRes = await client.query(SELECT_ACTIVE_MAIN_SQL, [subject])
        if (winnerRes.rows[0]) {
          return { row: winnerRes.rows[0] as Record<string, unknown>, created: false }
        }
      }
      throw err
    }
    })
    row = txRes.row
    created = txRes.created
  } finally {
    release()
    if (mainAssistantMutexes.get(subject) === chained) {
      mainAssistantMutexes.delete(subject)
    }
  }

  // Keep reference to policy used only for potential overlay parity; enrichProjectRows computes full billing overlay.
  void policy
  const enriched = await ctx.enrichProjectRows([row])
  return { project: enriched[0]!, created }
}

export async function promoteProjectToSpace(
  ctx: StoreDomainContext,
  entitlementsService: EntitlementsService,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown = {},
): Promise<{
  project: Project
  promoted: boolean
  projectQuota: ProjectQuotaSummary
}> {
  const body = PromoteProjectInputSchema.parse(rawBody ?? {})
  const isExplicitOp =
    typeof expectedAccess === 'object' && Boolean(expectedAccess.isExplicitOperator)

  const { updatedRow, promoted, projectQuota } = await withTransaction(ctx.pool, async (client) => {
    const subjectLookup = await client.query(`SELECT subject FROM projects WHERE id = $1`, [
      projectId,
    ])
    if (!subjectLookup.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const ownerSubject = String(subjectLookup.rows[0].subject)
    const [lk1, lk2] = computeAdvisoryLockKeys('subject_active_projects', ownerSubject)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])

    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const existing = ctx.mapProjectRow(projRes.rows[0])
    ctx.requireProjectAccess(existing, expectedAccess)

    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${existing.id} has been purged`)
    }
    if (existing.status === 'cancelled') {
      throw new HttpError(409, 'project_closed', `Project ${existing.id} is cancelled`)
    }
    if (existing.kind === 'main') {
      throw new HttpError(
        400,
        'main_assistant_protected',
        'Main assistant cannot be promoted to a space',
      )
    }

    if (existing.kind === 'space') {
      let row = projRes.rows[0] as Record<string, unknown>
      if (body.title && body.title !== existing.title) {
        const renameRes = await client.query(
          `UPDATE projects SET title = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
          [projectId, body.title],
        )
        row = renameRes.rows[0] as Record<string, unknown>
      }
      const quota = await computeSubjectProjectQuota(
        ctx,
        entitlementsService,
        client,
        existing.subject,
        isExplicitOp,
        existing.billingAccountId ?? null,
      )
      return { updatedRow: row, promoted: false, projectQuota: quota }
    }

    // Enforce active Space quota when promoting an active (non-archived) `chat` -> `space`.
    const isArchived =
      projRes.rows[0].archived_at !== null && projRes.rows[0].archived_at !== undefined
    if (!isArchived) {
      const billingAccountId = existing.billingAccountId ?? null
      let lockAccountId = billingAccountId
      if (!lockAccountId) {
        const activeBilling = await ctx.resolveActiveBillingAccountTx(client, existing.subject, null, {
          grantStarter: false,
        })
        lockAccountId = activeBilling.account.id
      }
      await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [lockAccountId])

      const quotaEval = await computeSubjectProjectQuotaWithEntitlement(
        ctx,
        entitlementsService,
        client,
        existing.subject,
        isExplicitOp,
        lockAccountId,
      )
      if (!quotaEval.allowed) {
        throwActiveProjectLimitError({
          action: 'promote',
          subject: existing.subject,
          projectId,
          quotaEval,
        })
      }
    }

    const baseIntake: Record<string, unknown> =
      existing.intakeData && typeof existing.intakeData === 'object' && !Array.isArray(existing.intakeData)
        ? { ...existing.intakeData }
        : {}
    delete baseIntake.autoTitlePending
    baseIntake.promotedFromChatAt = new Date().toISOString()
    if (body.description !== undefined) {
      baseIntake.description = body.description
    }

    const nextTitle = body.title ?? existing.title
    const res = await client.query(
      `UPDATE projects
       SET kind = 'space',
           title = $2,
           intake_data = $3::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId, nextTitle, JSON.stringify(baseIntake)],
    )
    const updatedRow = res.rows[0] as Record<string, unknown>
    const mapped = ctx.mapProjectRow(updatedRow)

    // Emit `order.created` telemetry once the chat is promoted to a formal business Space.
    await enqueueTelemetryEvent(client, {
      idempotencyKey: `order:created:${mapped.id}`,
      occurredAt: mapped.updatedAt,
      eventType: 'order.created',
      externalOrderId: mapped.id,
      customerRef: mapped.subject,
      revenueFen: 0,
      creditsDelta: 0,
      status: mapped.status,
      dimensions: {
        ...ctx.telemetryBaseDimensions(),
        workflowMode: mapped.workflowMode,
        projectKind: 'space',
        promotedFromChat: true,
      },
    })

    const quotaAfter = await computeSubjectProjectQuota(
      ctx,
      entitlementsService,
      client,
      existing.subject,
      isExplicitOp,
      existing.billingAccountId ?? null,
    )
    return { updatedRow, promoted: true, projectQuota: quotaAfter }
  })

  const enriched = await ctx.enrichProjectRows([updatedRow])
  return { project: enriched[0]!, promoted, projectQuota }
}
