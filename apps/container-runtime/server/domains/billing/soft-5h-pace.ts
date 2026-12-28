// Soft 5-Hour Pace Advisory Engine (Non-Blocking; Zero Cache-Miss Telemetry).
// Computes rolling 5h weighted points burn relative to the active weekly pool and emits a
// concise, non-intrusive passive pulse hint when unusually fast burn is detected.
// Cleanly toggleable via `AR_SOFT_5H_PACE_ENABLED` (default true).
import type { Pool, PoolClient } from 'pg'
import {
  DEFAULT_SOFT_5H_PACE_COOLDOWN_SECONDS,
  DEFAULT_SOFT_5H_PACE_WARN_RATIO_BPS,
  DEFAULT_SOFT_5H_PACE_WINDOW_SECONDS,
  Soft5hPaceAdvisoryConfigSchema,
  evaluateSoft5hPaceAdvisory,
  stripForbiddenAgentPulseFacts,
  type AgentPulseFacts,
  type Soft5hPaceAdvisory,
  type Soft5hPaceAdvisoryConfig,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'

function parseBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
  const norm = raw?.trim().toLowerCase()
  if (!norm) return defaultValue
  if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false
  return defaultValue
}

function parseOptionalIntEnv(raw: string | undefined, min: number, max: number): number | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  if (!Number.isInteger(num)) return undefined
  return Math.max(min, Math.min(max, num))
}

/**
 * Load Soft 5h Pace Advisory configuration from environment variables:
 * - `AR_SOFT_5H_PACE_ENABLED` (default `true`; set `false`/`0`/`off` to disable cleanly)
 * - `AR_SOFT_5H_PACE_WINDOW_SECONDS` (default `18000` = 5h)
 * - `AR_SOFT_5H_PACE_WARN_RATIO_BPS` (default `2500` = 25% of weekly pool in 5h)
 * - `AR_SOFT_5H_PACE_WARN_PERCENT` (optional ergonomic alias 1..100 when BPS unset)
 * - `AR_SOFT_5H_PACE_COOLDOWN_SECONDS` (default `3600` = 1h dedup bucket)
 */
export function loadSoft5hPaceConfig(
  env: Record<string, string | undefined> = process.env,
): Soft5hPaceAdvisoryConfig {
  const enabled = parseBooleanEnv(env.AR_SOFT_5H_PACE_ENABLED, true)
  const windowSeconds =
    parseOptionalIntEnv(env.AR_SOFT_5H_PACE_WINDOW_SECONDS, 300, 86_400) ??
    DEFAULT_SOFT_5H_PACE_WINDOW_SECONDS
  const bpsExplicit = parseOptionalIntEnv(env.AR_SOFT_5H_PACE_WARN_RATIO_BPS, 100, 10_000)
  const pctAlias = parseOptionalIntEnv(env.AR_SOFT_5H_PACE_WARN_PERCENT, 1, 100)
  const warnRatioBps =
    bpsExplicit ?? (pctAlias !== undefined ? pctAlias * 100 : DEFAULT_SOFT_5H_PACE_WARN_RATIO_BPS)
  const cooldownSeconds =
    parseOptionalIntEnv(env.AR_SOFT_5H_PACE_COOLDOWN_SECONDS, 0, 86_400) ??
    DEFAULT_SOFT_5H_PACE_COOLDOWN_SECONDS

  return Soft5hPaceAdvisoryConfigSchema.parse({
    enabled,
    windowSeconds,
    warnRatioBps,
    cooldownSeconds,
  })
}

/**
 * Construct strictly sanitized Agent-facing pulse facts for `quota.pace_5h_advisory`.
 * Guarantees ZERO cache-miss / cache-drop / cache-read / cache-hit telemetry fields.
 */
export function buildSoft5hPacePulseFacts(advisory: Soft5hPaceAdvisory): AgentPulseFacts {
  return stripForbiddenAgentPulseFacts({
    windowHours: advisory.windowHours,
    rolling5hPointsBurned: advisory.rolling5hPointsBurned,
    weeklyPoolTotalPoints: advisory.weeklyPoolTotalPoints,
    weeklyPoolRemainingPoints: advisory.weeklyPoolRemainingPoints,
    burnPercentOfWeeklyPool: advisory.burnPercentOfWeeklyPool,
    warnThresholdPercent: advisory.warnThresholdPercent,
    nextWeeklyResetAt: advisory.nextWeeklyResetAt,
    hardBlocked: false,
  })
}

export interface EvaluatedSoft5hPaceResult {
  advisory: Soft5hPaceAdvisory
  cooldownBucket: string
}

/**
 * Evaluate rolling 5h weighted points burn vs the active weekly pool (read-only, non-blocking).
 * NEVER reads or exposes `cache_read_tokens` or cache-miss/drop stats to the Agent.
 */
export async function evaluateAccountSoft5hPaceTx(
  queryable: Pool | PoolClient,
  params: {
    config: Soft5hPaceAdvisoryConfig
    billingAccountId: string
    subject: string
    pools?: ReadonlyArray<{
      planKind: string
      resetPolicy?: string | null
      unit: 'points' | 'billable_tokens'
      totalAmount: number
      remainingAmount: number
      nextResetAt?: string | null
      windowUsedPoints?: number
    }>
    usageQuotaPolicy?: Pick<UsageQuotaPolicy, 'overageUnitTokens' | 'overageCreditsPerUnit'> | null
    reportId: string
    now?: Date
  },
): Promise<EvaluatedSoft5hPaceResult | null> {
  const { config } = params
  const now = params.now ?? new Date()
  const nowMs = now.getTime()

  // Locate active weekly-rolling points pool (zero hardcoded prices/sizes; 100% pool-driven)
  const weeklyPool = params.pools?.find(
    (p) =>
      p.unit === 'points' &&
      p.totalAmount > 0 &&
      (p.planKind === 'weekly_rolling' || p.resetPolicy === 'weekly_rolling'),
  )
  if (!weeklyPool) return null

  const cooldownBucket =
    config.cooldownSeconds > 0
      ? String(Math.floor(nowMs / (config.cooldownSeconds * 1000)))
      : params.reportId

  // Fast-path when toggled off via AR_SOFT_5H_PACE_ENABLED=false (0 SQL overhead!)
  if (!config.enabled) {
    return {
      advisory: evaluateSoft5hPaceAdvisory({
        config,
        rolling5hPointsBurned: 0,
        weeklyPoolTotalPoints: weeklyPool.totalAmount,
        weeklyPoolRemainingPoints: weeklyPool.remainingAmount,
        nextWeeklyResetAt: weeklyPool.nextResetAt ?? null,
      }),
      cooldownBucket,
    }
  }

  const windowStartIso = new Date(nowMs - config.windowSeconds * 1000).toISOString()
  // Strictly aggregate weighted billable_tokens & charged_credits ONLY (never cache_read_tokens!)
  const { rows } = await queryable.query(
    `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS rolling_billable_tokens,
            COALESCE(SUM(charged_credits), 0)::bigint AS rolling_charged_credits
     FROM project_usage_reports
     WHERE (billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
       AND created_at >= $3::timestamptz`,
    [params.billingAccountId, params.subject, windowStartIso],
  )

  const rollingBillableTokens = Math.max(0, Number(rows[0]?.rolling_billable_tokens ?? 0))
  const rollingChargedCredits = Math.max(0, Number(rows[0]?.rolling_charged_credits ?? 0))
  const unitTokens = Math.max(0, Math.floor(params.usageQuotaPolicy?.overageUnitTokens ?? 0))
  const creditsPerUnit = Math.max(0, Math.floor(params.usageQuotaPolicy?.overageCreditsPerUnit ?? 0))
  const weightedPointsFromTokens =
    unitTokens > 0 && creditsPerUnit > 0
      ? Math.ceil((rollingBillableTokens * creditsPerUnit) / unitTokens)
      : 0

  const rolling5hPointsBurned = Math.max(
    rollingChargedCredits,
    weightedPointsFromTokens,
    Math.max(0, Math.floor(Number(weeklyPool.windowUsedPoints ?? 0))),
  )

  const advisory = evaluateSoft5hPaceAdvisory({
    config,
    rolling5hPointsBurned,
    weeklyPoolTotalPoints: weeklyPool.totalAmount,
    weeklyPoolRemainingPoints: weeklyPool.remainingAmount,
    nextWeeklyResetAt: weeklyPool.nextResetAt ?? null,
  })

  return { advisory, cooldownBucket }
}
