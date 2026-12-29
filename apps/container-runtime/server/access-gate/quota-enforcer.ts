// Tier 2a (per-account daily token cap), Tier 2b (per-project daily turn cap),
// Tier 3 (global daily site kill-switch + telemetry outbox alert), and lane daily-cap evaluation.
import type { Pool, PoolClient } from 'pg'
import type { AiAccessGateConfig } from '../config.ts'
import { HttpError } from '../errors.ts'
import { enqueueTelemetryEvent } from '../telemetry.ts'
import {
  hasFundedBalanceOrActiveSubscription,
  isAllowlistedSubject,
  isDailyTokenCapExemptOverride,
} from './entitlement-queries.ts'
import {
  nextUtcDayStartIso,
  utcDayKey,
  utcDayStartIso,
  type AiAccessEvaluation,
  type ExternalFundingResolver,
  type FundingStatusResult,
  type GateBlockedEventFields,
  type GateRuntimeMeta,
  type TurnGateCheckInput,
} from './types.ts'

export interface QuotaEnforcerDeps {
  pool: Pool
  config: AiAccessGateConfig
  runtimeMeta: GateRuntimeMeta
  allowlistSet: ReadonlySet<string>
  logGateBlocked: (fields: GateBlockedEventFields) => Promise<void>
  resolveExternalFunding?: ExternalFundingResolver | null
}

/**
 * Resolve effective funding status combining local PG credit/subscription records with
 * optional external billing authority (e.g. Store `platform_shared` active monthly pass / pool).
 */
export async function resolveEffectiveFundingStatus(
  queryable: Pool | PoolClient,
  subject: string,
  projectId: string,
  isGuest = false,
  resolveExternalFunding?: ExternalFundingResolver | null,
): Promise<FundingStatusResult> {
  const local = await hasFundedBalanceOrActiveSubscription(queryable, subject, projectId)
  if ((local.hasCreditBalance || local.hasActiveSubscription) || !resolveExternalFunding) {
    return local
  }
  const external = await resolveExternalFunding({ subject, projectId, isGuest }).catch(() => null)
  if (!external) return local
  return {
    hasCreditBalance: local.hasCreditBalance || Boolean(external.hasCreditBalance),
    hasActiveSubscription: local.hasActiveSubscription || Boolean(external.hasActiveSubscription),
  }
}

export async function enforceDailyQuotasAndSiteBudget(
  deps: QuotaEnforcerDeps,
  input: TurnGateCheckInput,
  access: AiAccessEvaluation,
  now: Date,
): Promise<void> {
  const { pool, config, runtimeMeta, allowlistSet, logGateBlocked, resolveExternalFunding } = deps
  const dayStart = utcDayStartIso(now)
  const resetsAt = nextUtcDayStartIso(now)

  // Memoize privileged & funded checks once per turn so Tier 2a and Tier 2b share identical semantics
  // without issuing duplicate DB or Store queries.
  let cachedPrivileged: boolean | undefined
  const resolveIsPrivileged = async (): Promise<boolean> => {
    if (cachedPrivileged !== undefined) return cachedPrivileged
    cachedPrivileged =
      input.isOperator ||
      access.reason === 'operator' ||
      access.allowlisted ||
      (await isAllowlistedSubject(allowlistSet, input.subject, input.isGuest, pool)) ||
      (await isDailyTokenCapExemptOverride(pool, input.subject))
    return cachedPrivileged
  }

  let cachedFunded: boolean | undefined
  const resolveIsFunded = async (): Promise<boolean> => {
    if (cachedFunded !== undefined) return cachedFunded
    const funding = await resolveEffectiveFundingStatus(
      pool,
      input.subject,
      input.projectId,
      input.isGuest,
      resolveExternalFunding,
    )
    cachedFunded = funding.hasCreditBalance || funding.hasActiveSubscription
    return cachedFunded
  }

  // Tier 2a: Per-account daily billable token cap.
  // Free-trial cap (`dailyAccountTokenCap`) applies ONLY to unfunded free-trial accounts.
  // Operators and allowlisted accounts are exempt from per-account caps; accounts with positive
  // credit balance (> 0) or an active paid/monthly subscription/pool are exempt from the free-trial
  // cap and only bounded if an explicit `paidDailyAccountTokenCap` (> 0) is configured.
  const freeAccountCap = config.dailyAccountTokenCap
  const paidAccountCap = config.paidDailyAccountTokenCap ?? 0
  if (freeAccountCap > 0 || paidAccountCap > 0) {
    if (!(await resolveIsPrivileged())) {
      const isFunded = await resolveIsFunded()
      const effectiveAccountCap = isFunded ? paidAccountCap : freeAccountCap
      if (effectiveAccountCap > 0) {
        const accUsageRes = await pool.query(
          `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS used
           FROM project_usage_reports
           WHERE subject = $1 AND created_at >= $2::timestamptz`,
          [input.subject, dayStart],
        )
        const used = Number(accUsageRes.rows[0]?.used ?? 0)
        if (used >= effectiveAccountCap) {
          await logGateBlocked({
            code: 'DAILY_QUOTA_EXCEEDED',
            status: 429,
            subjectId: input.subject,
            projectId: input.projectId,
            scope: 'account_tokens',
            current: used,
            limit: effectiveAccountCap,
            reason: isFunded ? 'paid_daily_cap' : 'free_trial_daily_cap',
          })
          throw new HttpError(
            429,
            'DAILY_QUOTA_EXCEEDED',
            '您的账户今日 AI 算力调用已达上限，将于明日 UTC 00:00 自动重置。',
            {
              scope: 'account_tokens',
              tier: isFunded ? 'paid' : 'free_trial',
              used,
              cap: effectiveAccountCap,
              resetsAt,
            },
          )
        }
      }
    }
  }

  // Tier 2b: Per-project daily turn cap.
  // Mirrors Tier 2a: privileged accounts (operators/allowlist/override) are exempt; funded or
  // subscribed accounts (including Store `platform_shared` monthly pass/active pool) use
  // `paidDailyProjectTurnCap` (default 0 = unlimited), while unfunded free-trial accounts remain
  // bounded by `dailyProjectTurnCap`.
  const freeProjectTurnCap = config.dailyProjectTurnCap
  const paidProjectTurnCap = config.paidDailyProjectTurnCap ?? 0
  if (freeProjectTurnCap > 0 || paidProjectTurnCap > 0) {
    if (!(await resolveIsPrivileged())) {
      const isFunded = await resolveIsFunded()
      const effectiveProjectTurnCap = isFunded ? paidProjectTurnCap : freeProjectTurnCap
      if (effectiveProjectTurnCap > 0) {
        const projTurnsRes = await pool.query(
          `SELECT COUNT(*)::int AS turns
           FROM project_events
           WHERE project_id = $1
             AND actor_role = 'customer'
             AND payload->>'kind' IN ('text', 'annotation_batch')
             AND created_at >= $2::timestamptz`,
          [input.projectId, dayStart],
        )
        const turns = Number(projTurnsRes.rows[0]?.turns ?? 0)
        if (turns >= effectiveProjectTurnCap) {
          await logGateBlocked({
            code: 'DAILY_QUOTA_EXCEEDED',
            status: 429,
            subjectId: input.subject,
            projectId: input.projectId,
            scope: 'project_turns',
            current: turns,
            limit: effectiveProjectTurnCap,
            reason: isFunded ? 'paid_daily_project_turn_cap' : 'free_trial_daily_project_turn_cap',
          })
          throw new HttpError(
            429,
            'DAILY_QUOTA_EXCEEDED',
            '当前项目今日对话轮次已达上限，将于明日 UTC 00:00 自动重置。',
            {
              scope: 'project_turns',
              tier: isFunded ? 'paid' : 'free_trial',
              used: turns,
              cap: effectiveProjectTurnCap,
              resetsAt,
            },
          )
        }
      }
    }
  }

  // Tier 3: Global daily site kill-switch
  if (config.globalDailyTokenCap > 0) {
    const globalRes = await pool.query(
      `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS used
       FROM project_usage_reports
       WHERE created_at >= $1::timestamptz`,
      [dayStart],
    )
    const globalUsed = Number(globalRes.rows[0]?.used ?? 0)
    if (globalUsed >= config.globalDailyTokenCap) {
      await logGateBlocked({
        code: 'SITE_DAILY_BUDGET_REACHED',
        status: 503,
        subjectId: input.subject,
        projectId: input.projectId,
        scope: 'global_daily_tokens',
        current: globalUsed,
        limit: config.globalDailyTokenCap,
      })
      // Emit idempotent alert event into telemetry_outbox so Store gets notified once per day
      await enqueueTelemetryEvent(pool, {
        idempotencyKey: `alert:site_daily_budget:${utcDayKey(now)}`,
        occurredAt: now,
        eventType: 'custom',
        externalOrderId: input.projectId,
        customerRef: input.subject,
        billableTokens: globalUsed,
        status: 'site_daily_budget_reached',
        dimensions: {
          alertKind: 'site_daily_budget_reached',
          appId: runtimeMeta.containerAppId,
          recipe: runtimeMeta.container.id,
          executionMode: runtimeMeta.executionMode,
          globalDailyTokenCap: config.globalDailyTokenCap,
          globalUsedTokens: globalUsed,
          resetsAt,
        },
      }).catch(() => {})

      throw new HttpError(
        503,
        'SITE_DAILY_BUDGET_REACHED',
        '站点今日总算力配额已达保护阈值，AI 协作服务已临时熔断，将于明日 UTC 00:00 自动恢复。',
        {
          used: globalUsed,
          cap: config.globalDailyTokenCap,
          resetsAt,
        },
      )
    }
  }
}

export async function evaluateDailyCapForLane(
  config: AiAccessGateConfig,
  allowlistSet: ReadonlySet<string>,
  subject: string,
  projectId: string,
  isGuest: boolean,
  isOperator: boolean,
  queryable: Pool | PoolClient,
  resolveExternalFunding?: ExternalFundingResolver | null,
): Promise<{
  effectiveCap: number
  used: number
  isFunded: boolean
  isPrivileged: boolean
}> {
  const freeAccountCap = config.dailyAccountTokenCap
  const paidAccountCap = config.paidDailyAccountTokenCap ?? 0
  if (freeAccountCap <= 0 && paidAccountCap <= 0) {
    return { effectiveCap: 0, used: 0, isFunded: false, isPrivileged: isOperator }
  }
  const isPrivileged =
    isOperator ||
    (await isAllowlistedSubject(allowlistSet, subject, isGuest, queryable)) ||
    (await isDailyTokenCapExemptOverride(queryable, subject))
  if (isPrivileged) {
    return { effectiveCap: 0, used: 0, isFunded: true, isPrivileged: true }
  }
  const funding = await resolveEffectiveFundingStatus(
    queryable,
    subject,
    projectId,
    isGuest,
    resolveExternalFunding,
  )
  const isFunded = funding.hasCreditBalance || funding.hasActiveSubscription
  const effectiveCap = isFunded ? paidAccountCap : freeAccountCap
  if (effectiveCap <= 0) {
    return { effectiveCap: 0, used: 0, isFunded, isPrivileged: false }
  }
  const accUsageRes = await queryable.query(
    `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS used
     FROM project_usage_reports
     WHERE subject = $1 AND created_at >= $2::timestamptz`,
    [subject, utcDayStartIso(new Date())],
  )
  return {
    effectiveCap,
    used: Number(accUsageRes.rows[0]?.used ?? 0),
    isFunded,
    isPrivileged: false,
  }
}
