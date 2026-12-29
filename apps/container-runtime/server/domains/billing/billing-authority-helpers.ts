// Pure normalization, objective-meter, split-leg & waterfall pool-debit helpers for `billing-authority.ts`.
import type { Pool, PoolClient } from 'pg'
import {
  BillingQuotaPoolSchema,
  DEFAULT_ROLLING_WINDOW_SECONDS,
  PlanKindSchema,
  PlanScopeSchema,
  PoolResetPolicySchema,
  computeEffectiveWindowUsage,
  computeWalletTargetReserveCredits,
  evaluateWaterfallDeduction,
  resolvePoolPriority,
  type BillingAuthorityMode,
  type BillingQuotaPool,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type ModelBillingTier,
  type ObjectiveMeterObservation,
  type PlanCatalogEntry,
  type PlanKind,
  type PlanScope,
  type PlanSnapshot,
  type PoolResetPolicy,
} from '@agentrouter-top/container-protocol'
import type { BillingAccountRow } from '../shared/types.ts'
import {
  buildTierObjectiveMeters,
  hasNonZeroTierUsage,
  sumTierRawTokens,
  type ModelTierBreakdownMap,
} from './model-tier-metering.ts'
import {
  advanceLocalResetIfDue,
  computeInitialNextResetAt,
  parseStoredPlanSnapshot,
  resetCycleSecondsForPolicy,
  type LocalResetResolution,
} from './plan-catalog-repo.ts'

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? val.toISOString() : null
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  return null
}

export {
  advanceLocalResetIfDue,
  computeInitialNextResetAt,
  resetCycleSecondsForPolicy,
  type LocalResetResolution,
}

export interface PrepareRemoteUsageDebitInput {
  projectId: string
  subject: string
  billingAccount: BillingAccountRow
  walletSubject: string
  lane: string
  isGatedLane: boolean
  idempotencyKey: string
  occurredAt: string
  deltaInput: number
  deltaCacheRead: number
  deltaOutput: number
  deltaBillableTokens: number
  deltaProtectedBillable?: number
  deltaGatedBillable?: number
  protectedLane?: string | null
  gatedLane?: string | null
  effectiveModel: string | null
  byTier?: ModelTierBreakdownMap
  protectedByTier?: ModelTierBreakdownMap
  gatedByTier?: ModelTierBreakdownMap
  modelTierOverrides?: Record<string, ModelBillingTier>
  turnDueCredits: number
  protectedDueCredits: number
  gatedDueCredits: number
  localPassAbsorbed?: number
  hasLocalPricing?: boolean
  lanePolicy: LaneQuotaPolicy
  metadata?: Record<string, unknown>
  chargeLocalWalletTx: (
    amountCredits: number,
    reason: string,
    idemKey: string,
  ) => Promise<{ balanceAfter: number; entryId: string | null }>
}

export interface PrepareRemoteUsageDebitResult {
  handled: boolean
  authorityMode: BillingAuthorityMode
  objectiveMeters: ObjectiveMeterObservation[]
  outboxId: string | null
  outboxIds: string[]
  storeQueuedCredits: number
  localPointsPoolDebited: number
  localWalletCharged: number
  localProtectedCharged: number
  localGatedCharged: number
  localWorkerArrearsDelta: number
  localWalletBalanceAfter?: number
  localLedgerEntryId: string | null
}

export interface UsageDebitLeg {
  suffix: string
  lane: string
  isGatedLane: boolean
  dueCredits: number
  deltaInput: number
  deltaCacheRead: number
  deltaOutput: number
  deltaBillableTokens: number
  byTier?: ModelTierBreakdownMap
}

export const parsePlanScope = (raw: unknown): PlanScope =>
  PlanScopeSchema.safeParse(raw).success ? (raw as PlanScope) : 'app_scoped'
export const parsePlanKind = (raw: unknown): PlanKind =>
  PlanKindSchema.safeParse(raw).success ? (raw as PlanKind) : 'monthly_pool'
export const parseResetPolicy = (raw: unknown): PoolResetPolicy =>
  PoolResetPolicySchema.safeParse(raw).success ? (raw as PoolResetPolicy) : 'monthly_cycle'

export const sortBillingPools = (pools: BillingQuotaPool[]): BillingQuotaPool[] =>
  [...pools].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    const expA = a.expiresAt ? Date.parse(a.expiresAt) : Number.MAX_SAFE_INTEGER
    const expB = b.expiresAt ? Date.parse(b.expiresAt) : Number.MAX_SAFE_INTEGER
    return expA !== expB ? expA - expB : a.poolId.localeCompare(b.poolId)
  })

export const rankActivePlan = (plan: NonNullable<BillingSnapshot['activePlan']>): number =>
  (plan.planKind === 'trial_welcome' || plan.planKind === 'referral_trial'
    ? 0
    : plan.planKind === 'project_pack'
      ? 500
      : 1000) + (plan.tierOrder ?? 0)

export function emptyRemoteDebitResult(
  authorityMode: BillingAuthorityMode,
  handled: boolean,
  objectiveMeters: ObjectiveMeterObservation[],
  outboxIds: string[] = [],
): PrepareRemoteUsageDebitResult {
  return {
    handled,
    authorityMode,
    objectiveMeters,
    outboxId: outboxIds[0] ?? null,
    outboxIds,
    storeQueuedCredits: 0,
    localPointsPoolDebited: 0,
    localWalletCharged: 0,
    localProtectedCharged: 0,
    localGatedCharged: 0,
    localWorkerArrearsDelta: 0,
    localLedgerEntryId: null,
  }
}

export function buildSplitUsageLegs(input: PrepareRemoteUsageDebitInput): UsageDebitLeg[] {
  const protBill = Math.max(0, Math.floor(input.deltaProtectedBillable ?? 0))
  const gatedBill = Math.max(0, Math.floor(input.deltaGatedBillable ?? 0))
  const hasProt = protBill > 0 || hasNonZeroTierUsage(input.protectedByTier)
  const hasGated = gatedBill > 0 || hasNonZeroTierUsage(input.gatedByTier)
  if (hasProt && hasGated && input.lanePolicy.enabled) {
    const hasExactTiers =
      hasNonZeroTierUsage(input.protectedByTier) || hasNonZeroTierUsage(input.gatedByTier)
    let inP: number, inG: number, crP: number, crG: number, outP: number, outG: number
    if (hasExactTiers) {
      const pRaw = sumTierRawTokens(input.protectedByTier)
      const gRaw = sumTierRawTokens(input.gatedByTier)
      inP = pRaw.inputTokens; crP = pRaw.cacheReadTokens; outP = pRaw.outputTokens
      inG = gRaw.inputTokens; crG = gRaw.cacheReadTokens; outG = gRaw.outputTokens
    } else {
      const total = protBill + gatedBill
      const split = (v: number) => {
        const p = Math.floor((v * protBill) / total)
        return [p, Math.max(0, v - p)] as const
      }
      ;[inP, inG] = split(Math.max(0, input.deltaInput))
      ;[crP, crG] = split(Math.max(0, input.deltaCacheRead))
      ;[outP, outG] = split(Math.max(0, input.deltaOutput))
    }
    return [
      {
        suffix: ':protected',
        lane: input.protectedLane || input.lane,
        isGatedLane: false,
        dueCredits: Math.max(0, Math.floor(input.protectedDueCredits)),
        deltaInput: inP,
        deltaCacheRead: crP,
        deltaOutput: outP,
        deltaBillableTokens: protBill,
        ...(input.protectedByTier ? { byTier: input.protectedByTier } : {}),
      },
      {
        suffix: ':gated',
        lane: input.gatedLane || input.lanePolicy.gatedLanes[0] || 'worker',
        isGatedLane: true,
        dueCredits: Math.max(0, Math.floor(input.gatedDueCredits)),
        deltaInput: inG,
        deltaCacheRead: crG,
        deltaOutput: outG,
        deltaBillableTokens: gatedBill,
        ...(input.gatedByTier ? { byTier: input.gatedByTier } : {}),
      },
    ]
  }
  if (!hasProt && hasGated && !input.isGatedLane && input.lanePolicy.enabled) {
    const gRaw = hasNonZeroTierUsage(input.gatedByTier)
      ? sumTierRawTokens(input.gatedByTier)
      : { inputTokens: input.deltaInput, cacheReadTokens: input.deltaCacheRead, outputTokens: input.deltaOutput }
    return [
      {
        suffix: ':gated',
        lane: input.gatedLane || input.lanePolicy.gatedLanes[0] || 'worker',
        isGatedLane: true,
        dueCredits: Math.max(0, Math.floor(input.gatedDueCredits)),
        deltaInput: gRaw.inputTokens,
        deltaCacheRead: gRaw.cacheReadTokens,
        deltaOutput: gRaw.outputTokens,
        deltaBillableTokens: gatedBill,
        ...(input.gatedByTier ? { byTier: input.gatedByTier } : {}),
      },
    ]
  }
  const preferredByTier = input.isGatedLane ? input.gatedByTier : input.protectedByTier
  const singleByTier = hasNonZeroTierUsage(preferredByTier) ? preferredByTier : input.byTier
  return [
    {
      suffix: '',
      lane: input.lane,
      isGatedLane: input.isGatedLane,
      dueCredits: Math.max(0, Math.floor(input.turnDueCredits)),
      deltaInput: input.deltaInput,
      deltaCacheRead: input.deltaCacheRead,
      deltaOutput: input.deltaOutput,
      deltaBillableTokens: input.deltaBillableTokens,
      ...(singleByTier ? { byTier: singleByTier } : {}),
    },
  ]
}

export function buildObjectiveMetersFromUsage(input: {
  lane: string
  deltaInput: number
  deltaCacheRead: number
  deltaOutput: number
  deltaBillableTokens: number
  effectiveModel: string | null
  byTier?: ModelTierBreakdownMap
  modelTierOverrides?: Record<string, ModelBillingTier>
  emitTierMeters?: boolean
  metadata?: Record<string, unknown>
}): ObjectiveMeterObservation[] {
  const meters: ObjectiveMeterObservation[] = []
  const durationSec =
    typeof input.metadata?.durationSeconds === 'number'
      ? Math.ceil(input.metadata.durationSeconds)
      : typeof input.metadata?.ttsSeconds === 'number'
        ? Math.ceil(input.metadata.ttsSeconds)
        : typeof input.metadata?.audioSeconds === 'number'
          ? Math.ceil(input.metadata.audioSeconds)
          : 0
  if (input.lane === 'meeting_asr' && durationSec > 0) {
    meters.push({
      meterKey: 'moss_asr_seconds',
      quantity: durationSec,
      breakdown: {
        durationSeconds: durationSec,
        ...(input.effectiveModel ? { model: input.effectiveModel } : {}),
      },
    })
  }
  if ((input.lane === 'im_tts' || input.metadata?.source === 'im_tts') && durationSec > 0) {
    meters.push({
      meterKey: 'tts_seconds',
      quantity: durationSec,
      breakdown: {
        durationSeconds: durationSec,
        ...(input.effectiveModel ? { model: input.effectiveModel } : {}),
      },
    })
  }
  meters.push(...buildTierObjectiveMeters(input))
  return meters
}

export function normalizeStoreQuotaPool(
  raw: BillingQuotaPool,
  nowMs = Date.now(),
): BillingQuotaPool {
  const scope = parsePlanScope(raw.scope)
  const planKind = parsePlanKind(raw.planKind)
  const rawWinCap =
    raw.windowCapPoints !== null && raw.windowCapPoints !== undefined && Number(raw.windowCapPoints) > 0
      ? Math.floor(Number(raw.windowCapPoints))
      : null
  const rawWinSecs =
    rawWinCap !== null
      ? raw.windowSeconds !== null && raw.windowSeconds !== undefined && Number(raw.windowSeconds) > 0
        ? Math.floor(Number(raw.windowSeconds))
        : DEFAULT_ROLLING_WINDOW_SECONDS
      : null
  const rawWinResetIso = rawWinCap !== null && raw.windowResetAt ? toIsoOrNull(raw.windowResetAt) : null
  const winActive = rawWinResetIso !== null && Date.parse(rawWinResetIso) > nowMs
  return BillingQuotaPoolSchema.parse({
    poolId: String(raw.poolId),
    sourceAuthority: 'platform_store',
    scope,
    planKind,
    planId: String(raw.planId),
    planLabel: String(raw.planLabel || raw.planId),
    priority: Number.isInteger(raw.priority) ? raw.priority : resolvePoolPriority(scope, planKind),
    unit: raw.unit === 'billable_tokens' ? 'billable_tokens' : 'points',
    totalAmount: Math.max(0, Math.floor(Number(raw.totalAmount ?? 0))),
    usedAmount: Math.max(0, Math.ceil(Number(raw.usedAmount ?? 0))),
    remainingAmount: Math.max(0, Math.floor(Number(raw.remainingAmount ?? 0))),
    resetPolicy: parseResetPolicy(raw.resetPolicy),
    nextResetAt: raw.nextResetAt ?? null,
    expiresAt: raw.expiresAt ?? null,
    appBurnMultiplier:
      Number.isFinite(raw.appBurnMultiplier) && raw.appBurnMultiplier > 0
        ? raw.appBurnMultiplier
        : 1.0,
    dailyAppCapPoints:
      raw.dailyAppCapPoints !== null && raw.dailyAppCapPoints !== undefined
        ? Math.max(0, Math.floor(Number(raw.dailyAppCapPoints)))
        : null,
    dailyAppUsedPoints: Math.max(0, Math.ceil(Number(raw.dailyAppUsedPoints ?? 0))),
    windowSeconds: rawWinSecs,
    windowCapPoints: rawWinCap,
    windowUsedPoints:
      rawWinCap !== null && winActive ? Math.max(0, Math.ceil(Number(raw.windowUsedPoints ?? 0))) : 0,
    windowResetAt: rawWinCap !== null && winActive ? rawWinResetIso : null,
    softSpillOnLimit: raw.softSpillOnLimit !== false,
    workerPoolCapAmount:
      raw.workerPoolCapAmount !== null && raw.workerPoolCapAmount !== undefined
        ? Math.max(0, Math.floor(Number(raw.workerPoolCapAmount)))
        : null,
    workerPoolUsedAmount: Math.max(0, Math.ceil(Number(raw.workerPoolUsedAmount ?? 0))),
    workerFrozenReason: raw.workerFrozenReason ?? null,
  })
}

export function resolvePlatformWalletFields(
  storeSnap: { wallet?: { balancePoints?: number; allowWalletDraw?: boolean; autoPlatformOverflow?: boolean } } | null | undefined,
  storeClient: { isWalletDrawAllowed?: (w?: { allowWalletDraw?: boolean; autoPlatformOverflow?: boolean } | null) => boolean } | null | undefined,
  envAllowWalletDraw: boolean,
  fallbackOverflow = true,
): { allowWalletDraw: boolean; platformBalancePoints: number; effectiveTotalBalancePoints: number; autoPlatformOverflow: boolean } {
  const allowWalletDraw = typeof storeClient?.isWalletDrawAllowed === "function" ? storeClient.isWalletDrawAllowed(storeSnap?.wallet) : (envAllowWalletDraw && storeSnap?.wallet?.allowWalletDraw !== false && storeSnap?.wallet?.autoPlatformOverflow !== false)
  const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
  return {
    allowWalletDraw,
    platformBalancePoints,
    effectiveTotalBalancePoints: allowWalletDraw ? platformBalancePoints : 0,
    autoPlatformOverflow: allowWalletDraw ? fallbackOverflow : false,
  }
}

export function computeCachedWorkerBufferPoints(
  snapshot: BillingSnapshot,
  lanePolicy: LaneQuotaPolicy,
  activeLeasedCredits = 0,
  nowMs = Date.now(),
): number {
  let poolWorkerPoints = 0
  for (const pool of snapshot.pools) {
    if (pool.unit !== 'points' || pool.remainingAmount <= 0 || pool.workerFrozenReason) continue
    let avail = pool.remainingAmount
    const win = computeEffectiveWindowUsage(pool, nowMs)
    if (win.enabled && win.windowRemainingPoints !== null) {
      avail = Math.min(avail, win.windowRemainingPoints)
    }
    if (pool.workerPoolCapAmount !== null && pool.workerPoolCapAmount !== undefined) {
      avail = Math.min(avail, Math.max(0, pool.workerPoolCapAmount - pool.workerPoolUsedAmount))
    }
    if (pool.dailyAppCapPoints !== null && pool.dailyAppCapPoints !== undefined) {
      avail = Math.min(avail, Math.max(0, pool.dailyAppCapPoints - pool.dailyAppUsedPoints))
    }
    poolWorkerPoints += Math.max(0, avail)
  }
  const walletTotal = snapshot.wallet.allowWalletDraw === false ? 0 : snapshot.wallet.effectiveTotalBalancePoints
  const floor = computeWalletTargetReserveCredits(walletTotal, snapshot.payerType, lanePolicy)
  return Math.max(0, poolWorkerPoints + Math.max(0, walletTotal - floor) - Math.max(0, activeLeasedCredits))
}

export function mapSubscriptionRowToQuotaPool(
  row: Record<string, unknown>,
  appId: string,
  catalogById?: ReadonlyMap<string, PlanCatalogEntry>,
  now: Date | number = new Date(),
): { pool: BillingQuotaPool; snapshot: PlanSnapshot | null; resetResolution: LocalResetResolution } {
  const nowMs = typeof now === 'number' ? now : now.getTime()
  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const planId = String(row.plan_id)
  const cat = catalogById?.get(planId) ?? null
  const scope = snapshot?.scope ?? parsePlanScope(row.scope ?? cat?.scope)
  const planKind = snapshot?.planKind ?? parsePlanKind(row.plan_kind ?? cat?.planKind)
  const resetPolicy = snapshot?.resetPolicy ?? parseResetPolicy(row.reset_policy ?? cat?.resetPolicy)
  const resetResolution = advanceLocalResetIfDue(row, nowMs, resetPolicy)
  const poolPointsTotal = Math.max(0, Number(row.pool_points_total ?? snapshot?.poolPoints ?? 0))
  const unit: 'points' | 'billable_tokens' =
    String(row.pool_unit ?? '') === 'points' || poolPointsTotal > 0 ? 'points' : 'billable_tokens'
  const totalAmount =
    unit === 'points'
      ? poolPointsTotal
      : Math.max(0, Number(row.monthly_tokens_total ?? snapshot?.monthlyTokens ?? 0))
  const usedAmount =
    unit === 'points'
      ? resetResolution.poolPointsUsed
      : resetResolution.monthlyTokensUsed
  const rawWorkerCap =
    row.worker_pool_cap_points !== null && row.worker_pool_cap_points !== undefined
      ? Number(row.worker_pool_cap_points)
      : (snapshot?.workerPoolCapPoints ?? cat?.workerPoolCapPoints ?? null)
  const workerFrozenReason =
    typeof row.worker_frozen_reason === 'string' && row.worker_frozen_reason.trim()
      ? row.worker_frozen_reason.trim()
      : typeof row.abuse_flag === 'string' && row.abuse_flag.trim()
        ? row.abuse_flag.trim()
        : null
  const dailyCapByApp = snapshot?.dailyCapByApp ?? cat?.dailyCapByApp ?? {}
  const appBurnMap = snapshot?.appBurnMultiplier ?? cat?.appBurnMultiplier ?? {}
  const rawWinCap =
    row.window_cap_points !== null && row.window_cap_points !== undefined
      ? Number(row.window_cap_points)
      : (snapshot?.windowCapPoints ?? cat?.windowCapPoints ?? null)
  const windowCapPoints =
    rawWinCap !== null && Number.isFinite(rawWinCap) && rawWinCap > 0 ? Math.floor(rawWinCap) : null
  const rawWinSecs =
    row.window_seconds !== null && row.window_seconds !== undefined
      ? Number(row.window_seconds)
      : (snapshot?.windowSeconds ?? cat?.windowSeconds ?? null)
  const windowSeconds =
    windowCapPoints !== null
      ? rawWinSecs !== null && Number.isFinite(rawWinSecs) && rawWinSecs > 0
        ? Math.floor(rawWinSecs)
        : DEFAULT_ROLLING_WINDOW_SECONDS
      : null
  const rawWinResetIso = windowCapPoints !== null ? toIsoOrNull(row.window_reset_at) : null
  const winActive = rawWinResetIso !== null && Date.parse(rawWinResetIso) > nowMs
  const windowUsedPoints =
    windowCapPoints !== null && winActive
      ? Math.max(0, Math.floor(Number(row.window_used_points ?? 0)))
      : 0
  const windowResetAt = windowCapPoints !== null && winActive ? rawWinResetIso : null
  return {
    snapshot,
    resetResolution,
    pool: {
      poolId: String(row.id),
      sourceAuthority: 'local',
      scope,
      planKind,
      planId,
      planLabel: String(row.plan_label ?? snapshot?.label ?? planId),
      priority: resolvePoolPriority(scope, planKind),
      unit,
      totalAmount,
      usedAmount,
      remainingAmount: Math.max(0, totalAmount - usedAmount),
      resetPolicy,
      nextResetAt: resetResolution.nextResetAt,
      expiresAt: toIsoOrNull(row.period_end),
      appBurnMultiplier: Object.prototype.hasOwnProperty.call(appBurnMap, appId)
        ? appBurnMap[appId]!
        : 1.0,
      dailyAppCapPoints: Object.prototype.hasOwnProperty.call(dailyCapByApp, appId)
        ? Math.max(0, Math.floor(dailyCapByApp[appId]!))
        : null,
      dailyAppUsedPoints: 0,
      windowSeconds,
      windowCapPoints,
      windowUsedPoints,
      windowResetAt,
      softSpillOnLimit: true,
      workerPoolCapAmount:
        rawWorkerCap !== null && Number.isFinite(rawWorkerCap) && rawWorkerCap >= 0
          ? Math.floor(rawWorkerCap)
          : null,
      workerPoolUsedAmount: resetResolution.workerPoolUsedPoints,
      workerFrozenReason,
    },
  }
}

export async function loadLocalActiveQuotaPoolsTx(
  queryable: Pool | PoolClient,
  billingAccountId: string,
  appId = 'default',
  catalogById?: ReadonlyMap<string, PlanCatalogEntry>,
  now: Date | number = new Date(),
): Promise<BillingQuotaPool[]> {
  const { rows } = await queryable.query(
    `SELECT * FROM billing_subscriptions
     WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW()
     ORDER BY period_end ASC, created_at ASC`,
    [billingAccountId],
  )
  return sortBillingPools(rows.map((r) => mapSubscriptionRowToQuotaPool(r, appId, catalogById, now).pool))
}

/**
 * Loads all active local quota pools for lane-quota evaluation ONLY when at least one active
 * subscription uses unified points pools, worker caps, anti-farming freeze, or a 5h burst window
 * (preserving legacy `allowed_monthly_pass` semantics for pure token-only passes).
 */
export async function loadLocalActiveLanePoolsTx(
  queryable: Pool | PoolClient,
  billingAccountId: string,
  appId = 'default',
  catalogById?: ReadonlyMap<string, PlanCatalogEntry>,
  now: Date | number = new Date(),
): Promise<BillingQuotaPool[] | undefined> {
  const pools = await loadLocalActiveQuotaPoolsTx(queryable, billingAccountId, appId, catalogById, now)
  const hasUnified = pools.some(
    (p) =>
      p.unit === 'points' ||
      p.workerFrozenReason !== null ||
      p.workerPoolCapAmount !== null ||
      (p.windowCapPoints !== null && p.windowCapPoints !== undefined && p.windowCapPoints > 0),
  )
  return hasUnified ? pools : undefined
}

/**
 * Batch-loads all active local subscriptions & unified lane pools across multiple billing accounts
 * in ONE query (used by `enrichProjectRowsQuery` so project lists stay consistent with detail/lease
 * when an account holds both a 5h-capped plan and a `project_pack`).
 */
export async function loadLocalActiveLanePoolsByAccountsTx(
  queryable: Pool | PoolClient,
  billingAccountIds: readonly string[],
  appId = 'default',
  now: Date | number = new Date(),
): Promise<{
  primaryRowByAccount: Map<string, Record<string, unknown>>
  lanePoolsByAccount: Map<string, BillingQuotaPool[]>
}> {
  const primaryRowByAccount = new Map<string, Record<string, unknown>>()
  const lanePoolsByAccount = new Map<string, BillingQuotaPool[]>()
  if (billingAccountIds.length === 0) return { primaryRowByAccount, lanePoolsByAccount }
  const { rows } = await queryable.query(
    `SELECT * FROM billing_subscriptions
     WHERE billing_account_id = ANY($1::text[])
       AND status = 'active'
       AND period_end > NOW()
     ORDER BY billing_account_id,
              CASE
                WHEN COALESCE(plan_kind, 'monthly_pool') IN ('trial_welcome', 'referral_trial') THEN 2
                WHEN COALESCE(plan_kind, 'monthly_pool') = 'project_pack' THEN 1
                ELSE 0
              END ASC,
              period_end DESC,
              created_at ASC`,
    [billingAccountIds],
  )
  const rawPoolsByAcct = new Map<string, BillingQuotaPool[]>()
  for (const row of rows) {
    const acctId = String(row.billing_account_id)
    if (!primaryRowByAccount.has(acctId)) primaryRowByAccount.set(acctId, row)
    const { pool } = mapSubscriptionRowToQuotaPool(row, appId, undefined, now)
    const list = rawPoolsByAcct.get(acctId) ?? []
    list.push(pool)
    rawPoolsByAcct.set(acctId, list)
  }
  for (const [acctId, pools] of rawPoolsByAcct) {
    const hasUnified = pools.some(
      (p) =>
        p.unit === 'points' ||
        p.workerFrozenReason !== null ||
        p.workerPoolCapAmount !== null ||
        (p.windowCapPoints !== null && p.windowCapPoints !== undefined && p.windowCapPoints > 0),
    )
    if (hasUnified) lanePoolsByAccount.set(acctId, sortBillingPools(pools))
  }
  return { primaryRowByAccount, lanePoolsByAccount }
}

export async function persistLocalPoolDebitTx(
  client: PoolClient,
  input: {
    poolId: string
    poolDebitedPoints: number
    isGatedLane: boolean
    row?: Record<string, unknown> | null
    poolRef?: BillingQuotaPool | null
    now?: Date
  },
): Promise<void> {
  if (input.poolDebitedPoints <= 0) return
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  let row = input.row ?? null
  if (!row) {
    const r = await client.query(`SELECT * FROM billing_subscriptions WHERE id = $1 FOR UPDATE`, [
      input.poolId,
    ])
    row = r.rows[0] ?? null
  }
  if (!row) return

  const reset = advanceLocalResetIfDue(row, nowMs, input.poolRef?.resetPolicy)
  const nextPoolUsed = reset.poolPointsUsed + input.poolDebitedPoints
  const nextWorkerUsed = reset.workerPoolUsedPoints + (input.isGatedLane ? input.poolDebitedPoints : 0)
  const nextResetAtIso = reset.nextResetAt

  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const rawWinCap =
    row.window_cap_points !== null && row.window_cap_points !== undefined
      ? Number(row.window_cap_points)
      : (input.poolRef?.windowCapPoints ?? snapshot?.windowCapPoints ?? null)
  const winEnabled = rawWinCap !== null && Number.isFinite(rawWinCap) && rawWinCap > 0
  const rawWinSecs =
    row.window_seconds !== null && row.window_seconds !== undefined
      ? Number(row.window_seconds)
      : (input.poolRef?.windowSeconds ?? snapshot?.windowSeconds ?? null)
  const winSecs = winEnabled
    ? rawWinSecs !== null && Number.isFinite(rawWinSecs) && rawWinSecs > 0
      ? Math.floor(rawWinSecs)
      : DEFAULT_ROLLING_WINDOW_SECONDS
    : null

  let nextWinUsed = Math.max(0, Math.floor(Number(row.window_used_points ?? 0)))
  let nextWinStartedAt = toIsoOrNull(row.window_started_at)
  let nextWinResetAt = toIsoOrNull(row.window_reset_at)

  if (winEnabled && winSecs !== null) {
    const prevResetMs = nextWinResetAt ? Date.parse(nextWinResetAt) : NaN
    if (!Number.isFinite(prevResetMs) || prevResetMs <= nowMs) {
      nextWinStartedAt = nowIso
      nextWinResetAt = new Date(nowMs + winSecs * 1000).toISOString()
      nextWinUsed = input.poolDebitedPoints
    } else {
      nextWinStartedAt = nextWinStartedAt ?? nowIso
      nextWinResetAt = new Date(prevResetMs).toISOString()
      nextWinUsed += input.poolDebitedPoints
    }
  }

  await client.query(
    `UPDATE billing_subscriptions
     SET pool_points_used = $2,
         worker_pool_used_points = $3,
         next_reset_at = $4::timestamptz,
         window_used_points = $5,
         window_started_at = $6::timestamptz,
         window_reset_at = $7::timestamptz,
         updated_at = NOW()
     WHERE id = $1`,
    [
      input.poolId,
      nextPoolUsed,
      nextWorkerUsed,
      nextResetAtIso,
      nextWinUsed,
      nextWinStartedAt,
      nextWinResetAt,
    ],
  )

  row.pool_points_used = nextPoolUsed
  row.worker_pool_used_points = nextWorkerUsed
  row.next_reset_at = nextResetAtIso
  row.window_used_points = nextWinUsed
  row.window_started_at = nextWinStartedAt
  row.window_reset_at = nextWinResetAt

  if (input.poolRef) {
    input.poolRef.usedAmount = nextPoolUsed
    input.poolRef.remainingAmount = Math.max(0, input.poolRef.totalAmount - nextPoolUsed)
    input.poolRef.workerPoolUsedAmount = nextWorkerUsed
    input.poolRef.nextResetAt = nextResetAtIso
    if (winEnabled) {
      input.poolRef.windowUsedPoints = nextWinUsed
      input.poolRef.windowResetAt = nextWinResetAt
    }
  }
}

export async function applyLocalPointsLegTx(
  client: PoolClient,
  input: {
    leg: UsageDebitLeg
    localPools: BillingQuotaPool[]
    rowByPoolId?: ReadonlyMap<string, Record<string, unknown>>
    now?: Date
    localBal: number
    platformBal: number
    canOverflow: boolean
    billingAccountType: 'personal' | 'organization'
    lanePolicy: LaneQuotaPolicy
    projectId: string
    idempotencyKey: string
    walletReason: string
    chargeLocalWalletTx: PrepareRemoteUsageDebitInput['chargeLocalWalletTx']
  },
): Promise<{
  poolDebited: number
  walletCharged: number
  localBalAfter: number
  ledgerEntryId: string | null
  protectedFloorPoints: number
  unsettledWorkerArrears: number
}> {
  const now = input.now ?? new Date()
  const protectedFloorPoints = computeWalletTargetReserveCredits(
    input.localBal + input.platformBal,
    input.billingAccountType,
    input.lanePolicy,
  )
  const wf = evaluateWaterfallDeduction({
    amountPoints: input.leg.dueCredits,
    isGatedLane: input.leg.isGatedLane,
    pools: input.localPools,
    localWalletPoints: input.localBal,
    platformWalletPoints: input.platformBal,
    autoPlatformOverflow: input.canOverflow,
    protectedFloorPoints,
    allowProtectedFloorDraw: !input.leg.isGatedLane,
    nowMs: now.getTime(),
  })
  let poolDebited = 0
  for (const line of wf.lines) {
    if (line.tier === 'local_wallet' || line.tier === 'platform_wallet' || line.poolDebitedPoints <= 0) continue
    const poolRef = input.localPools.find((p) => p.poolId === line.poolId) ?? null
    await persistLocalPoolDebitTx(client, {
      poolId: line.poolId,
      poolDebitedPoints: line.poolDebitedPoints,
      isGatedLane: input.leg.isGatedLane,
      row: input.rowByPoolId?.get(line.poolId) ?? null,
      poolRef,
      now,
    })
    poolDebited += line.grossCoveredPoints
  }
  let walletCharged = 0
  let localBalAfter = input.localBal
  let ledgerEntryId: string | null = null
  if (wf.localWalletDebitedPoints > 0) {
    const charged = await input.chargeLocalWalletTx(
      wf.localWalletDebitedPoints,
      input.walletReason,
      `usage:${input.projectId}:${input.idempotencyKey}${input.leg.suffix}`,
    )
    walletCharged = wf.localWalletDebitedPoints
    localBalAfter = charged.balanceAfter
    ledgerEntryId = charged.entryId
  }
  return {
    poolDebited,
    walletCharged,
    localBalAfter,
    ledgerEntryId,
    protectedFloorPoints,
    unsettledWorkerArrears: wf.unsettledArrearsPoints,
  }
}
