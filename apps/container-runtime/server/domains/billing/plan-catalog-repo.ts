// Declarative Plan Catalog Loader, Trial Welcome Preset & Buy-Time Immutable Snapshot Builder.
// ZERO hardcoded commercial retail prices — all prices, pool sizes, and tariffs are declarative config.
import { z } from 'zod'
import {
  BillingAuthorityModeSchema,
  DAILY_RESET_SECONDS,
  DEFAULT_ROLLING_WINDOW_SECONDS,
  EntitlementMapSchema,
  EntitlementPlanInputSchema,
  MONTHLY_CYCLE_SECONDS,
  PlanCatalogEntrySchema,
  PlanKindSchema,
  PlanLaneQuotaPolicyPatchSchema,
  PlanScopeSchema,
  PlanSnapshotSchema,
  PoolResetPolicySchema,
  WEEKLY_ROLLING_SECONDS,
  resolveDefaultBillingCycleDays,
  type BillingAuthorityMode,
  type EntitlementMap,
  type MonthlyPlanDefinition,
  type PlanCatalogEntry,
  type PlanKind,
  type PlanLaneQuotaPolicyPatch,
  type PlanScope,
  type PlanSnapshot,
  type PoolResetPolicy,
} from '@agentrouter-top/container-protocol'

/**
 * Founder-locked declarative default entitlements for `trial_welcome`:
 * - `collaborationModes: ['teamwork']` (NO `'swarm'`!)
 * - `maxActiveProjects: 1`, `liveTeamBoard: false`, `meetingCaptureEnabled: true`,
 *   `meetingCaptureMaxMinutes: 15`, `wechatChannelsLimit: 1`, `peerAgentContactsLimit: 1`
 * All values are overridable via `TRIAL_WELCOME_CONFIG_JSON` / `PLAN_CATALOG_JSON`.
 */
export const DEFAULT_TRIAL_WELCOME_ENTITLEMENTS: EntitlementMap = Object.freeze({
  collaborationModes: ['teamwork'],
  maxActiveProjects: 1,
  liveTeamBoard: false,
  meetingCaptureEnabled: true,
  meetingCaptureMaxMinutes: 15,
  wechatChannelsLimit: 1,
  peerAgentContactsLimit: 1,
})

export const DEFAULT_TRIAL_WELCOME_LANE_POLICY: PlanLaneQuotaPolicyPatch = Object.freeze({
  enabled: true,
  reserveMode: 'fixed',
  reserveEffortLevel: 'medium',
  reserveEffortApplyStrategy: 'prompt_only_no_respawn',
})

export type SwarmEntitlementDowngradeMode = 'slash_graceful' | 'graceful_downgrade' | 'hard_403'

export function parseBillingAuthorityMode(
  env: Record<string, string | undefined> = process.env,
): BillingAuthorityMode {
  const raw = env.BILLING_AUTHORITY_MODE?.trim()
  if (!raw) return 'standalone'
  const parsed = BillingAuthorityModeSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `Invalid BILLING_AUTHORITY_MODE="${raw}" (expected standalone | platform_shared | hybrid)`,
    )
  }
  return parsed.data
}

export function parseSwarmEntitlementDowngradeMode(
  env: Record<string, string | undefined> = process.env,
): SwarmEntitlementDowngradeMode {
  const raw = env.SWARM_ENTITLEMENT_DOWNGRADE_MODE?.trim()
  if (!raw) return 'slash_graceful'
  if (raw === 'graceful_downgrade' || raw === 'hard_403' || raw === 'slash_graceful') {
    return raw
  }
  throw new Error(
    `Invalid SWARM_ENTITLEMENT_DOWNGRADE_MODE="${raw}" (expected graceful_downgrade | hard_403 | slash_graceful)`,
  )
}

export interface PlanOverlayMetadata {
  entitlements?: EntitlementMap
  featureHighlights?: string[]
  tierOrder?: number
  scope?: PlanScope
  planKind?: PlanKind
  resetPolicy?: PoolResetPolicy
  poolPoints?: number
  workerPoolCapPoints?: number | null
  windowSeconds?: number | null
  windowCapPoints?: number | null
  billingCycleDays?: number | null
  priceFen?: number | null
  carryOverUnusedOnRenew?: boolean
  walletOverflow?: boolean
  allowedApps?: '*' | string[]
  dailyCapByApp?: Record<string, number>
  appBurnMultiplier?: Record<string, number>
  laneQuotaPolicy?: PlanLaneQuotaPolicyPatch
  visibleOnPricingPage?: boolean
  revision?: string
}

/**
 * Extract optional developer-supplied entitlement & unified plan catalog metadata
 * from raw monthly plan JSON before `MonthlyPlanDefinitionSchema` strips unknown properties.
 * Also mirrors `entitlements.maxActiveProjects` onto `maxActiveProjects` when the legacy field is omitted.
 */
export function extractRawPlanEntitlementOverlays(rawPlans: unknown): {
  plansForSchema: unknown[]
  overlaysByPlanId: Map<string, PlanOverlayMetadata>
} {
  if (!Array.isArray(rawPlans)) {
    return { plansForSchema: [], overlaysByPlanId: new Map() }
  }
  const overlaysByPlanId = new Map<string, PlanOverlayMetadata>()
  const plansForSchema = rawPlans.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry
    }
    const obj = entry as Record<string, unknown>
    const parsedExtra = EntitlementPlanInputSchema.partial({ label: true }).parse({
      id: obj.id,
      label: typeof obj.label === 'string' && obj.label.trim() ? obj.label : String(obj.id ?? 'plan'),
      priceCredits: obj.priceCredits,
      monthlyTokens: obj.monthlyTokens,
      waiveOutcomeFee: obj.waiveOutcomeFee,
      allowImmediateUpload: obj.allowImmediateUpload,
      maxActiveProjects: obj.maxActiveProjects,
      tierOrder: obj.tierOrder,
      summary: obj.summary,
      entitlements: obj.entitlements,
      featureHighlights: obj.featureHighlights,
    })

    const overlay: PlanOverlayMetadata = {}
    if (parsedExtra.entitlements) overlay.entitlements = parsedExtra.entitlements
    if (parsedExtra.featureHighlights) overlay.featureHighlights = parsedExtra.featureHighlights
    if (parsedExtra.tierOrder !== undefined) overlay.tierOrder = parsedExtra.tierOrder
    if (obj.scope !== undefined) overlay.scope = PlanScopeSchema.parse(obj.scope)
    if (obj.planKind !== undefined) overlay.planKind = PlanKindSchema.parse(obj.planKind)
    if (obj.resetPolicy !== undefined) overlay.resetPolicy = PoolResetPolicySchema.parse(obj.resetPolicy)
    if (typeof obj.poolPoints === 'number' && Number.isInteger(obj.poolPoints) && obj.poolPoints >= 0) {
      overlay.poolPoints = obj.poolPoints
    }
    if (obj.workerPoolCapPoints === null) {
      overlay.workerPoolCapPoints = null
    } else if (
      typeof obj.workerPoolCapPoints === 'number' &&
      Number.isInteger(obj.workerPoolCapPoints) &&
      obj.workerPoolCapPoints >= 0
    ) {
      overlay.workerPoolCapPoints = obj.workerPoolCapPoints
    }
    if (obj.windowSeconds === null) {
      overlay.windowSeconds = null
    } else if (
      typeof obj.windowSeconds === 'number' &&
      Number.isInteger(obj.windowSeconds) &&
      obj.windowSeconds > 0
    ) {
      overlay.windowSeconds = obj.windowSeconds
    }
    if (obj.windowCapPoints === null) {
      overlay.windowCapPoints = null
    } else if (
      typeof obj.windowCapPoints === 'number' &&
      Number.isInteger(obj.windowCapPoints) &&
      obj.windowCapPoints >= 0
    ) {
      overlay.windowCapPoints = obj.windowCapPoints
    }
    const rawCycleDays = obj.billingCycleDays ?? obj.cycleDays
    if (typeof rawCycleDays === 'number' && Number.isInteger(rawCycleDays) && rawCycleDays > 0) {
      overlay.billingCycleDays = rawCycleDays
    }
    if (obj.laneQuotaPolicy && typeof obj.laneQuotaPolicy === 'object' && !Array.isArray(obj.laneQuotaPolicy)) {
      overlay.laneQuotaPolicy = PlanLaneQuotaPolicyPatchSchema.parse(obj.laneQuotaPolicy)
    }
    if (typeof obj.visibleOnPricingPage === 'boolean') {
      overlay.visibleOnPricingPage = obj.visibleOnPricingPage
    }
    if (typeof parsedExtra.id === 'string' && parsedExtra.id) {
      overlaysByPlanId.set(parsedExtra.id, overlay)
    }

    const entMax = parsedExtra.entitlements?.maxActiveProjects
    if (
      obj.maxActiveProjects === undefined &&
      typeof entMax === 'number' &&
      Number.isInteger(entMax) &&
      entMax >= 0
    ) {
      return { ...obj, maxActiveProjects: entMax }
    }
    return obj
  })
  return { plansForSchema, overlaysByPlanId }
}

const TrialWelcomeEnvConfigSchema = z.object({
  planId: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{1,63}$/).default('trial_welcome'),
  revision: z.string().trim().min(1).max(32).default('r1'),
  label: z.string().trim().min(1).max(120).default('新人体验计划'),
  summary: z.string().trim().min(1).max(400).default('含标准协同完整体验与主顾问常驻咨询额度'),
  durationDays: z.number().int().min(1).max(365).default(14),
  /** Configurable pool allowance in unified Points (¥1 = 100 pts); zero retail price. */
  poolPoints: z.number().int().nonnegative().default(0),
  /** Configurable worker taste ceiling inside trial pool; remainder stays protected Frontdesk reserve. */
  workerPoolCapPoints: z.number().int().nonnegative().nullable().default(null),
  /** Optional legacy token allowance when billing is token-metered. */
  monthlyTokens: z.number().int().nonnegative().default(0),
  entitlements: EntitlementMapSchema.optional(),
  laneQuotaPolicy: PlanLaneQuotaPolicyPatchSchema.optional(),
})

function parseOptionalNonNegInt(
  env: Record<string, string | undefined>,
  key: string,
): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${key}="${raw}" (expected non-negative integer)`)
  }
  return n
}

export function resolveTrialWelcomePlanEntry(
  env: Record<string, string | undefined> = process.env,
  catalogEntries: readonly PlanCatalogEntry[] = [],
): PlanCatalogEntry {
  const fromCatalog = catalogEntries.find((e) => e.planKind === 'trial_welcome')
  if (fromCatalog) {
    return {
      ...fromCatalog,
      priceFen: null,
      priceCredits: 0,
      entitlements: {
        ...DEFAULT_TRIAL_WELCOME_ENTITLEMENTS,
        ...fromCatalog.entitlements,
      },
      laneQuotaPolicy: {
        ...DEFAULT_TRIAL_WELCOME_LANE_POLICY,
        ...(fromCatalog.laneQuotaPolicy ?? {}),
      },
    }
  }

  let parsedEnv: z.infer<typeof TrialWelcomeEnvConfigSchema> = TrialWelcomeEnvConfigSchema.parse({})
  const rawJson = env.TRIAL_WELCOME_CONFIG_JSON?.trim()
  if (rawJson) {
    let rawObj: unknown
    try {
      rawObj = JSON.parse(rawJson)
    } catch (err) {
      throw new Error(
        `Invalid TRIAL_WELCOME_CONFIG_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    parsedEnv = TrialWelcomeEnvConfigSchema.parse(rawObj)
  }

  const poolPtsEnv = parseOptionalNonNegInt(env, 'TRIAL_WELCOME_POOL_POINTS')
  const workerCapEnv = parseOptionalNonNegInt(env, 'TRIAL_WELCOME_WORKER_CAP_POINTS')
  const daysEnv = parseOptionalNonNegInt(env, 'TRIAL_WELCOME_DURATION_DAYS')

  const mergedEntitlements: EntitlementMap = {
    ...DEFAULT_TRIAL_WELCOME_ENTITLEMENTS,
    ...(parsedEnv.entitlements ?? {}),
  }
  // Enforce founder lock: if caller did not explicitly override collaborationModes, guarantee NO swarm
  if (!Array.isArray(mergedEntitlements.collaborationModes)) {
    mergedEntitlements.collaborationModes = ['teamwork']
  }

  const effectivePoolPoints = poolPtsEnv ?? parsedEnv.poolPoints
  const effectiveWorkerCap =
    workerCapEnv !== undefined
      ? workerCapEnv
      : parsedEnv.workerPoolCapPoints !== null
        ? parsedEnv.workerPoolCapPoints
        : effectivePoolPoints > 0
          ? Math.floor((effectivePoolPoints * 70) / 100)
          : null

  return PlanCatalogEntrySchema.parse({
    planId: parsedEnv.planId,
    revision: parsedEnv.revision,
    label: parsedEnv.label,
    summary: parsedEnv.summary,
    tierOrder: 0,
    scope: 'app_scoped',
    planKind: 'trial_welcome',
    priceFen: null,
    priceCredits: 0,
    billingCycleDays: daysEnv && daysEnv > 0 ? daysEnv : parsedEnv.durationDays,
    resetPolicy: 'never',
    poolPoints: effectivePoolPoints,
    monthlyTokens: parsedEnv.monthlyTokens,
    workerPoolCapPoints: effectiveWorkerCap,
    carryOverUnusedOnRenew: false,
    walletOverflow: true,
    waiveOutcomeFee: true,
    allowImmediateUpload: true,
    entitlements: mergedEntitlements,
    laneQuotaPolicy: {
      ...DEFAULT_TRIAL_WELCOME_LANE_POLICY,
      ...(parsedEnv.laneQuotaPolicy ?? {}),
    },
    visibleOnPricingPage: false,
  })
}

export function loadDeclarativePlanCatalog(options: {
  env?: Record<string, string | undefined>
  legacyPlans?: readonly MonthlyPlanDefinition[]
  overlaysByPlanId?: ReadonlyMap<string, PlanOverlayMetadata>
}): PlanCatalogEntry[] {
  const env = options.env ?? {}
  const byId = new Map<string, PlanCatalogEntry>()

  for (const legacy of options.legacyPlans ?? []) {
    const ov = options.overlaysByPlanId?.get(legacy.id)
    const planKind = ov?.planKind ?? 'monthly_pool'
    const resetPolicy = ov?.resetPolicy ?? (planKind === 'weekly_rolling' ? 'weekly_rolling' : planKind === 'project_pack' ? 'never' : 'monthly_cycle')
    const entry = PlanCatalogEntrySchema.parse({
      planId: legacy.id,
      revision: ov?.revision ?? 'r1',
      label: legacy.label,
      summary: legacy.summary,
      tierOrder: ov?.tierOrder ?? 10,
      scope: ov?.scope ?? 'app_scoped',
      planKind,
      priceFen: ov?.priceFen ?? legacy.priceCredits,
      priceCredits: legacy.priceCredits,
      billingCycleDays: ov?.billingCycleDays ?? resolveDefaultBillingCycleDays(planKind, resetPolicy),
      resetPolicy,
      poolPoints: ov?.poolPoints ?? 0,
      monthlyTokens: legacy.monthlyTokens,
      workerPoolCapPoints: ov?.workerPoolCapPoints ?? null,
      windowSeconds: ov?.windowSeconds ?? null,
      windowCapPoints: ov?.windowCapPoints ?? null,
      carryOverUnusedOnRenew: ov?.carryOverUnusedOnRenew ?? false,
      walletOverflow: ov?.walletOverflow ?? true,
      waiveOutcomeFee: legacy.waiveOutcomeFee,
      allowImmediateUpload: legacy.allowImmediateUpload,
      allowedApps: ov?.allowedApps ?? '*',
      dailyCapByApp: ov?.dailyCapByApp ?? {},
      appBurnMultiplier: ov?.appBurnMultiplier ?? {},
      entitlements: {
        ...(ov?.entitlements ?? {}),
        ...(legacy.maxActiveProjects !== undefined && ov?.entitlements?.maxActiveProjects === undefined
          ? { maxActiveProjects: legacy.maxActiveProjects }
          : {}),
      },
      ...(ov?.laneQuotaPolicy ? { laneQuotaPolicy: ov.laneQuotaPolicy } : {}),
      featureHighlights: ov?.featureHighlights ?? [],
      visibleOnPricingPage: ov?.visibleOnPricingPage ?? true,
    })
    byId.set(entry.planId, entry)
  }

  const rawCatalogJson = env.PLAN_CATALOG_JSON?.trim()
  if (rawCatalogJson) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawCatalogJson)
    } catch (err) {
      throw new Error(
        `Invalid PLAN_CATALOG_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const entries = z.array(PlanCatalogEntrySchema).parse(parsedJson)
    for (const entry of entries) {
      byId.set(entry.planId, entry)
    }
  }

  return [...byId.values()].sort((a, b) => a.tierOrder - b.tierOrder || a.planId.localeCompare(b.planId))
}

/**
 * Freeze a `PlanCatalogEntry` (or legacy `MonthlyPlanDefinition` + overlay) into a buy-time
 * immutable `PlanSnapshot` persisted on `billing_subscriptions.plan_snapshot`.
 */
export function buildImmutablePlanSnapshot(
  entry: PlanCatalogEntry,
  options: { capturedAt?: string; entitlementsOverride?: EntitlementMap } = {},
): PlanSnapshot {
  const capturedAt = options.capturedAt ?? new Date().toISOString()
  const entitlements: EntitlementMap = {}
  for (const [k, v] of Object.entries(options.entitlementsOverride ?? entry.entitlements)) {
    entitlements[k] = Array.isArray(v) ? [...v] : v
  }
  return PlanSnapshotSchema.parse({
    schemaVersion: '1.0',
    planId: entry.planId,
    revision: entry.revision,
    label: entry.label,
    scope: entry.scope,
    planKind: entry.planKind,
    resetPolicy: entry.resetPolicy,
    billingCycleDays:
      entry.billingCycleDays ?? resolveDefaultBillingCycleDays(entry.planKind, entry.resetPolicy),
    tierOrder: entry.tierOrder,
    priceFen: entry.priceFen,
    priceCredits: entry.priceCredits,
    poolPoints: entry.poolPoints,
    monthlyTokens: entry.monthlyTokens ?? 0,
    workerPoolCapPoints: entry.workerPoolCapPoints,
    windowSeconds: entry.windowSeconds ?? null,
    windowCapPoints: entry.windowCapPoints ?? null,
    carryOverUnusedOnRenew: entry.carryOverUnusedOnRenew,
    walletOverflow: entry.walletOverflow,
    allowedApps: Array.isArray(entry.allowedApps) ? [...entry.allowedApps] : entry.allowedApps,
    dailyCapByApp: { ...entry.dailyCapByApp },
    appBurnMultiplier: { ...entry.appBurnMultiplier },
    entitlements,
    laneQuotaPolicy: entry.laneQuotaPolicy ? { ...entry.laneQuotaPolicy } : null,
    capturedAt,
  })
}

export function parseStoredPlanSnapshot(raw: unknown): PlanSnapshot | null {
  if (!raw) return null
  let candidate: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      candidate = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  const parsed = PlanSnapshotSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export interface LocalResetResolution {
  resetDue: boolean
  poolPointsUsed: number
  workerPoolUsedPoints: number
  monthlyTokensUsed: number
  nextResetAt: string | null
}

function toIsoDateOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? val.toISOString() : null
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  return null
}

export function resetCycleSecondsForPolicy(policy: PoolResetPolicy): number | null {
  if (policy === 'weekly_rolling') return WEEKLY_ROLLING_SECONDS
  if (policy === 'monthly_cycle') return MONTHLY_CYCLE_SECONDS
  if (policy === 'daily_soft_spill') return DAILY_RESET_SECONDS
  return null
}

export function computeInitialNextResetAt(
  policy: PoolResetPolicy,
  startedAt: Date | number = new Date(),
  periodEnd?: Date | number | null,
): Date | null {
  const cycleSec = resetCycleSecondsForPolicy(policy)
  if (cycleSec === null) return null
  const baseMs = typeof startedAt === 'number' ? startedAt : startedAt.getTime()
  const nextMs = baseMs + cycleSec * 1000
  if (periodEnd !== undefined && periodEnd !== null) {
    const endMs = typeof periodEnd === 'number' ? periodEnd : periodEnd.getTime()
    if (Number.isFinite(endMs)) {
      if (policy === 'weekly_rolling' ? nextMs >= endMs : nextMs > endMs) return null
    }
  }
  return new Date(nextMs)
}

/**
 * Pure O(1) lazy-reset evaluator for standalone / hybrid-local `billing_subscriptions` rows.
 * Used identically on BOTH read (`mapSubscriptionRowToQuotaPool` / `extractSubscriptionUnifiedFields`)
 * and debit (`applyLocalPointsLegTx` / `applyUsageDeductionTx`): when `next_reset_at <= now`,
 * zeroes `pool_points_used` / `worker_pool_used_points` / `monthly_tokens_used` and advances
 * `next_reset_at` by exact cycle multiples until strictly `> now`.
 *
 * Boundary guarantee for 28-day weekly-pool plans (`4 × 7d = 28d`):
 * - When `row.period_end` is present, resets ONLY occur strictly before `period_end` (days 7, 14, 21).
 * - Entering the final window (day 21..28) clears `nextResetAt = null` (no 5th reset at day 28!).
 * - At/after `period_end` (day 28+), NEVER triggers a 5th reset (`resetDue: false`, `nextResetAt: null`).
 */
export function advanceLocalResetIfDue(
  row: Record<string, unknown>,
  now: Date | number = new Date(),
  resetPolicyOverride?: PoolResetPolicy,
): LocalResetResolution {
  const nowMs = typeof now === 'number' ? now : now.getTime()
  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const rawResetParsed = PoolResetPolicySchema.safeParse(row.reset_policy)
  const resetPolicy: PoolResetPolicy =
    resetPolicyOverride ??
    snapshot?.resetPolicy ??
    (rawResetParsed.success ? rawResetParsed.data : 'monthly_cycle')
  const rawPoolUsed = Math.max(0, Math.floor(Number(row.pool_points_used ?? 0)))
  const rawWorkerUsed = Math.max(0, Math.floor(Number(row.worker_pool_used_points ?? 0)))
  const rawTokensUsed = Math.max(0, Math.floor(Number(row.monthly_tokens_used ?? 0)))
  const rawNextResetIso = toIsoDateOrNull(row.next_reset_at)
  const periodEndIso = toIsoDateOrNull(row.period_end)
  const periodEndMs = periodEndIso ? Date.parse(periodEndIso) : null
  const cycleSec = resetCycleSecondsForPolicy(resetPolicy)

  if (cycleSec === null || !rawNextResetIso) {
    return {
      resetDue: false,
      poolPointsUsed: rawPoolUsed,
      workerPoolUsedPoints: rawWorkerUsed,
      monthlyTokensUsed: rawTokensUsed,
      nextResetAt: rawNextResetIso,
    }
  }

  const nextResetMs = Date.parse(rawNextResetIso)
  // Subscription already expired at/after period_end OR next_reset_at falls at/after expiry -> never fire a 5th reset!
  if (periodEndMs !== null && Number.isFinite(periodEndMs)) {
    if (nowMs >= periodEndMs || !Number.isFinite(nextResetMs) || nextResetMs >= periodEndMs) {
      return {
        resetDue: false,
        poolPointsUsed: rawPoolUsed,
        workerPoolUsedPoints: rawWorkerUsed,
        monthlyTokensUsed: rawTokensUsed,
        nextResetAt: null,
      }
    }
  }

  if (!Number.isFinite(nextResetMs) || nextResetMs > nowMs) {
    return {
      resetDue: false,
      poolPointsUsed: rawPoolUsed,
      workerPoolUsedPoints: rawWorkerUsed,
      monthlyTokensUsed: rawTokensUsed,
      nextResetAt: rawNextResetIso,
    }
  }

  const cycleMs = cycleSec * 1000
  const cyclesToAdvance = Math.floor((nowMs - nextResetMs) / cycleMs) + 1
  const advancedMs = nextResetMs + cyclesToAdvance * cycleMs
  const cappedNextResetAt =
    periodEndMs !== null && Number.isFinite(periodEndMs) && advancedMs >= periodEndMs
      ? null
      : new Date(advancedMs).toISOString()

  return {
    resetDue: true,
    poolPointsUsed: 0,
    workerPoolUsedPoints: 0,
    monthlyTokensUsed: 0,
    nextResetAt: cappedNextResetAt,
  }
}

export function extractSubscriptionUnifiedFields(row: Record<string, unknown>, now: Date | number = new Date()) {
  const nowMs = typeof now === 'number' ? now : now.getTime()
  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const scopeParsed = PlanScopeSchema.safeParse(row.scope ?? snapshot?.scope)
  const kindParsed = PlanKindSchema.safeParse(row.plan_kind ?? snapshot?.planKind)
  const resetParsed = PoolResetPolicySchema.safeParse(row.reset_policy ?? snapshot?.resetPolicy)
  const effectiveReset = advanceLocalResetIfDue(row, nowMs, resetParsed.success ? resetParsed.data : undefined)
  const poolUnit =
    row.pool_unit === 'points' || Number(row.pool_points_total ?? 0) > 0
      ? ('points' as const)
      : ('billable_tokens' as const)
  const workerCap =
    row.worker_pool_cap_points !== null && row.worker_pool_cap_points !== undefined
      ? Math.max(0, Number(row.worker_pool_cap_points))
      : (snapshot?.workerPoolCapPoints ?? null)
  const workerFrozenReason =
    typeof row.worker_frozen_reason === 'string' && row.worker_frozen_reason.trim()
      ? row.worker_frozen_reason.trim()
      : typeof row.abuse_flag === 'string' && row.abuse_flag.trim()
        ? row.abuse_flag.trim()
        : null
  const rawWinCap =
    row.window_cap_points !== null && row.window_cap_points !== undefined
      ? Number(row.window_cap_points)
      : (snapshot?.windowCapPoints ?? null)
  const winCap = rawWinCap !== null && Number.isFinite(rawWinCap) && rawWinCap > 0 ? Math.floor(rawWinCap) : null
  const rawWinSecs =
    row.window_seconds !== null && row.window_seconds !== undefined
      ? Number(row.window_seconds)
      : (snapshot?.windowSeconds ?? null)
  const winSecs =
    winCap !== null
      ? rawWinSecs !== null && Number.isFinite(rawWinSecs) && rawWinSecs > 0
        ? Math.floor(rawWinSecs)
        : DEFAULT_ROLLING_WINDOW_SECONDS
      : null
  const rawWinResetIso = winCap !== null ? toIsoDateOrNull(row.window_reset_at) : null
  const winActive = rawWinResetIso !== null && Date.parse(rawWinResetIso) > nowMs
  const tokensTotal = Math.max(0, Number(row.monthly_tokens_total ?? 0))
  return {
    ...(effectiveReset.resetDue
      ? { monthlyTokensUsed: 0, monthlyTokensRemaining: tokensTotal }
      : {}),
    ...(scopeParsed.success ? { scope: scopeParsed.data } : {}),
    ...(kindParsed.success ? { planKind: kindParsed.data } : {}),
    ...(resetParsed.success ? { resetPolicy: resetParsed.data } : {}),
    poolUnit,
    ...(row.pool_points_total !== undefined ? { poolPointsTotal: Math.max(0, Number(row.pool_points_total ?? 0)) } : {}),
    ...(row.pool_points_used !== undefined || effectiveReset.resetDue
      ? { poolPointsUsed: effectiveReset.poolPointsUsed }
      : {}),
    ...(workerCap !== null ? { workerPoolCapPoints: workerCap } : {}),
    ...(row.worker_pool_used_points !== undefined || effectiveReset.resetDue
      ? { workerPoolUsedPoints: effectiveReset.workerPoolUsedPoints }
      : {}),
    ...(workerFrozenReason !== null ? { workerFrozenReason } : {}),
    ...(effectiveReset.nextResetAt !== null ? { nextResetAt: effectiveReset.nextResetAt } : {}),
    ...(winCap !== null
      ? {
          windowSeconds: winSecs,
          windowCapPoints: winCap,
          windowUsedPoints: winActive ? Math.max(0, Math.floor(Number(row.window_used_points ?? 0))) : 0,
          windowResetAt: winActive ? rawWinResetIso : null,
        }
      : {}),
    ...(snapshot ? { planSnapshot: snapshot } : {}),
  }
}
