// Shared pre-flight project lifecycle & billing/quota guard for customer AI execution routes
// (reused by `POST /voice/transcribe` and `POST /voice/live/session` — one path, zero divergence).
import type { IncomingMessage } from 'node:http'
import type { Project } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import {
  resolveClientIp,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../../routes/helpers.ts'

export async function resolveProjectWalletSubject(
  ctx: RouteContext,
  projectSubject: string,
  billingAccountId: string | null,
): Promise<string> {
  if (billingAccountId) {
    const accRes = await ctx.store.pool.query(
      `SELECT wallet_subject FROM billing_accounts WHERE id = $1`,
      [billingAccountId],
    )
    const walletSubject = accRes.rows[0]?.wallet_subject
    if (typeof walletSubject === 'string' && walletSubject.trim()) {
      return walletSubject.trim()
    }
  }
  return projectSubject
}

/**
 * Verifies the project row still exists and is neither purged nor cancelled (`404` / `409`).
 */
export async function assertProjectNotPurgedOrCancelled(
  ctx: RouteContext,
  projectId: string,
  project: Pick<Project, 'id' | 'status'>,
  actionDesc = 'voice input',
): Promise<void> {
  const stateRes = await ctx.store.pool.query(
    `SELECT purged_at, status FROM projects WHERE id = $1`,
    [projectId],
  )
  const projRow = stateRes.rows[0]
  if (!projRow) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  if (projRow.purged_at) {
    throw new HttpError(
      409,
      'project_purged',
      `Project ${project.id} has been purged and can no longer accept ${actionDesc}`,
    )
  }
  if (project.status === 'cancelled' || projRow.status === 'cancelled') {
    throw new HttpError(
      409,
      'project_closed',
      `Project ${project.id} is cancelled and can no longer accept ${actionDesc}`,
    )
  }
}

export interface AssertProjectQuotaAllowsAiExecutionOptions {
  /** Human-readable Chinese action label used in fallback block messages. */
  actionLabel?: string
  /** Whether to skip concurrent-turn lock in AiAccessGateService (defaults to true for voice endpoints). */
  skipConcurrentTurnLock?: boolean
}

/**
 * Shared pre-flight access-gate & billing/quota guard for customer AI execution endpoints.
 * Enforces invite/rate/daily caps, org member disablement, project hard cap, member monthly cap,
 * insufficient credits (with automatic wallet reconciliation), and PAYG cross-project wallet drain,
 * while preserving the `manual_release` concierge exemption.
 */
export async function assertProjectQuotaAllowsAiExecution(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  req: IncomingMessage,
  options: AssertProjectQuotaAllowsAiExecutionOptions = {},
): Promise<Project> {
  const { store, accessGate } = ctx
  const { subject, isGuest, isExplicitOperator, access } = customer
  const actionLabel = options.actionLabel?.trim() || '语音转写'
  const skipConcurrentTurnLock = options.skipConcurrentTurnLock ?? true

  let project = await store.getProjectOrThrow(projectId, access)

  // Check Access Gate (invite / rate limit / daily caps; PR #83 exempts funded accounts from
  // free-trial daily cap; skipConcurrentTurnLock allows voice actions while a turn runs).
  await accessGate.assertAiTurnAllowed({
    projectId,
    subject,
    clientIp: resolveClientIp(req),
    isGuest,
    isOperator: isExplicitOperator,
    skipConcurrentTurnLock,
    studioStatus: project.studioStatus,
  })

  // Manual-release concierge mode never blocks 0-credit invited pilot customers on PAYG gates
  if (project.deliveryReleaseMode === 'manual_release') {
    return project
  }

  let summary = project.usageSummary
  if (summary?.quotaStatus === 'blocked_insufficient_credits') {
    const walletSubject = await resolveProjectWalletSubject(
      ctx,
      project.subject,
      project.billingAccountId ?? null,
    )
    await store.reconcileBlockedProjectsForSubject(walletSubject)
    project = await store.getProjectOrThrow(projectId, access)
    summary = project.usageSummary
  }

  const orgAccountId =
    summary?.payerType === 'organization'
      ? summary.payerAccountId
      : !summary && project.billingAccountId
        ? project.billingAccountId
        : null
  if (orgAccountId) {
    const memRes = await store.pool.query(
      `SELECT status FROM billing_account_members
       WHERE billing_account_id = $1 AND subject = $2`,
      [orgAccountId, project.subject],
    )
    if (memRes.rows[0]?.status === 'disabled') {
      throw new HttpError(
        403,
        'member_disabled',
        '您在当前企业统一账户中的成员权限已被停用，请联系企业管理员。',
        { billingAccountId: orgAccountId },
      )
    }
  }

  if (summary?.quotaStatus === 'blocked_hard_cap') {
    throw new HttpError(
      402,
      'project_quota_hard_cap',
      summary.blockReason ?? `本项目已达到用量上限，已暂停${actionLabel}。`,
      { quotaStatus: 'blocked_hard_cap' },
    )
  }

  if (summary?.quotaStatus === 'blocked_member_limit') {
    throw new HttpError(
      402,
      'member_monthly_limit_reached',
      summary.blockReason ?? `您本月的个人可用额度已达上限，已暂停${actionLabel}。`,
      { quotaStatus: 'blocked_member_limit' },
    )
  }

  if (summary?.quotaStatus === 'blocked_insufficient_credits') {
    throw new HttpError(
      402,
      'insufficient_credits_for_overage',
      summary.blockReason ?? `当前账户余额不足，已暂停${actionLabel}。请充值或开通月卡后继续。`,
      { quotaStatus: 'blocked_insufficient_credits' },
    )
  }

  // Catch cross-project wallet drain for metered_overage / pure PAYG accounts when not covered by monthly pass
  const policy = store.container.pricingPolicy?.usageQuota
  if (policy?.enabled && policy.overageMode === 'metered_overage' && summary) {
    const monthlyPassRemaining =
      summary.monthlyPassTokensTotal !== null
        ? Math.max(0, summary.monthlyPassTokensTotal - summary.monthlyPassTokensUsed)
        : 0
    if (monthlyPassRemaining === 0) {
      const nonPassBillable = Math.max(0, summary.billableTokens - summary.monthlyTokensCharged)
      if (nonPassBillable >= summary.effectiveIncludedTokens) {
        const walletSubject = await resolveProjectWalletSubject(
          ctx,
          project.subject,
          project.billingAccountId ?? null,
        )
        const balRes = await store.pool.query(
          `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
          [walletSubject],
        )
        const availableCredits = Number(balRes.rows[0]?.balance_credits ?? 0)
        const minCredits = policy.minCreditsToContinue ?? policy.overageCreditsPerUnit
        const unpaid = summary.unpaidOverageCredits ?? 0
        if (unpaid > 0 || availableCredits < minCredits) {
          throw new HttpError(
            402,
            'insufficient_credits_for_overage',
            `当前账户余额不足，已暂停${actionLabel}。请充值或开通月卡后继续。`,
            {
              quotaStatus: 'blocked_insufficient_credits',
              availableCredits,
              requiredCredits: unpaid + minCredits,
            },
          )
        }
      }
    }
  }

  return project
}
