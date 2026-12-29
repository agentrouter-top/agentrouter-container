// Advisory lock key derivation & active-project quota entitlement helpers for ProjectsDomain.

import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { ProjectQuotaSummary } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../../errors.ts'
import type { EntitlementsService } from '../../billing/entitlements-service.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../../shared/types.ts'

export interface SubjectQuotaEvaluation {
  quota: ProjectQuotaSummary
  allowed: boolean
  currentPlanId: string | null
  currentPlanName: string | null
  requiredPlanId: string | null
  requiredPlanName: string | null
  upgradeSuggested: boolean
}

export function computeAdvisoryLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

export function isQuotaExempt(
  ctx: StoreDomainContext,
  subject: string,
  accessOrFlag?: boolean | string | ProjectAccessContext,
): boolean {
  if (ctx.operatorSubjects.includes(subject)) return true
  if (typeof accessOrFlag === 'boolean') return accessOrFlag
  if (accessOrFlag && typeof accessOrFlag === 'object') {
    return Boolean(
      accessOrFlag.isExplicitOperator || ctx.operatorSubjects.includes(accessOrFlag.subject),
    )
  }
  return false
}

export async function computeSubjectProjectQuotaWithEntitlement(
  ctx: StoreDomainContext,
  entitlementsService: EntitlementsService,
  queryable: Pool | PoolClient,
  subject: string,
  isExplicitOperator: boolean,
  billingAccountIdOverride?: string | null,
): Promise<SubjectQuotaEvaluation> {
  const countsRes = await queryable.query(
    `SELECT
       COALESCE(SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END), 0)::int AS active_count,
       COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int AS archived_count
     FROM projects
     WHERE subject = $1 AND purged_at IS NULL AND kind = 'space'`,
    [subject],
  )
  const activeCount = Number(countsRes.rows[0]?.active_count ?? 0)
  const archivedCount = Number(countsRes.rows[0]?.archived_count ?? 0)

  const { resolved, decision } = await entitlementsService.evaluateForSubject({
    subject,
    isGuest: subject.startsWith('gst_'),
    isExplicitOperator,
    billingAccountId: billingAccountIdOverride,
    queryable,
    key: 'maxActiveProjects',
    currentUsage: activeCount,
  })

  const rawLimit = resolved.values.maxActiveProjects
  const resolvedLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0
      ? Math.floor(rawLimit)
      : 0

  // Backward-compatible floor: if the plan itself did NOT set maxActiveProjects to 0 (unlimited)
  // and MAX_ACTIVE_PROJECTS_PER_ACCOUNT was configured higher than a legacy finite plan limit,
  // honor the higher finite cap unless overridden by subjectOverrides or explicit unlimited (0).
  const envLimit = Math.max(0, Math.floor(ctx.maxActiveProjectsPerAccount))
  const limitSource = resolved.sources.maxActiveProjects
  const isTrialPlan =
    resolved.planId === 'trial_welcome' || resolved.planId === 'referral_trial'
  const maxActiveProjects =
    resolvedLimit === 0
      ? 0
      : limitSource === 'subject_override' || limitSource === 'env_override' || isTrialPlan
        ? resolvedLimit
        : Math.max(envLimit, resolvedLimit)

  const exempt = isQuotaExempt(ctx, subject, isExplicitOperator)
  const allowed =
    exempt || maxActiveProjects === 0 || (decision.allowed && activeCount < maxActiveProjects)

  return {
    quota: {
      activeCount,
      archivedCount,
      maxActiveProjects,
      exempt,
    },
    allowed,
    currentPlanId: resolved.planId,
    currentPlanName: resolved.planName,
    requiredPlanId: decision.requiredPlanId,
    requiredPlanName: decision.requiredPlanName,
    upgradeSuggested: !allowed && decision.upgradeSuggested,
  }
}

export async function computeSubjectProjectQuota(
  ctx: StoreDomainContext,
  entitlementsService: EntitlementsService,
  queryable: Pool | PoolClient,
  subject: string,
  isExplicitOperator: boolean,
  billingAccountIdOverride?: string | null,
): Promise<ProjectQuotaSummary> {
  const result = await computeSubjectProjectQuotaWithEntitlement(
    ctx,
    entitlementsService,
    queryable,
    subject,
    isExplicitOperator,
    billingAccountIdOverride,
  )
  return result.quota
}

export function throwActiveProjectLimitError(input: {
  action: 'create' | 'unarchive' | 'promote'
  subject: string
  projectId?: string
  quotaEval: SubjectQuotaEvaluation
}): never {
  const { quota } = input.quotaEval
  console.warn(
    JSON.stringify({
      event: 'active_project_limit_reached',
      code: 'active_project_limit_reached',
      status: 403,
      subjectId: input.subject,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      scope: 'active_projects',
      action: input.action,
      current: quota.activeCount,
      limit: quota.maxActiveProjects,
      archivedCount: quota.archivedCount,
      timestamp: new Date().toISOString(),
    }),
  )
  const message =
    input.action === 'unarchive'
      ? `活跃工程数量已达上限（当前 ${quota.activeCount}/${quota.maxActiveProjects}），请先归档其他工程释放名额或升级套餐后再恢复。`
      : input.action === 'promote'
        ? `活跃空间数量已达上限（当前 ${quota.activeCount}/${quota.maxActiveProjects}），请先归档其他空间释放名额或升级套餐后再升格。`
        : `活跃工程数量已达上限（当前 ${quota.activeCount}/${quota.maxActiveProjects}），请先归档已完成工程释放名额或升级套餐。`
  throw new HttpError(403, 'active_project_limit_reached', message, {
    activeCount: quota.activeCount,
    archivedCount: quota.archivedCount,
    maxActiveProjects: quota.maxActiveProjects,
    featureKey: 'maxActiveProjects',
    currentPlanId: input.quotaEval.currentPlanId,
    currentPlanName: input.quotaEval.currentPlanName,
    requiredPlanId: input.quotaEval.requiredPlanId,
    requiredPlanName: input.quotaEval.requiredPlanName,
    upgradeSuggested: input.quotaEval.upgradeSuggested,
  })
}
