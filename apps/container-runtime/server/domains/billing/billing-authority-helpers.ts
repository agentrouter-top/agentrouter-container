// Pure normalization, objective-meter, split-leg & waterfall pool-debit helpers for `billing-authority.ts`.
import type { PoolClient } from 'pg'
import {
  BillingQuotaPoolSchema,
  PlanKindSchema,
  PlanScopeSchema,
  PoolResetPolicySchema,
  computeWalletTargetReserveCredits,
  evaluateWaterfallDeduction,
  resolvePoolPriority,
  type BillingAuthorityMode,
  type BillingQuotaPool,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type ObjectiveMeterObservation,
  type PlanCatalogEntry,
  type PlanKind,
  type PlanScope,
  type PlanSnapshot,
  type PoolResetPolicy,
} from '@agentrouter-top/container-protocol'
import { toIsoOrNull } from '../shared/mappers.ts'
import type { BillingAccountRow } from '../shared/types.ts'
import { parseStoredPlanSnapshot } from './plan-catalog-repo.ts'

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
  (plan.planKind === 'trial_welcome' || plan.planKind === 'referral_trial' ? 0 : 1000) +
  (plan.tierOrder ?? 0)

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
  if (protBill > 0 && gatedBill > 0 && input.lanePolicy.enabled) {
    const total = protBill + gatedBill
    const split = (v: number) => {
      const p = Math.floor((v * protBill) / total)
      return [p, Math.max(0, v - p)] as const
    }
    const [inP, inG] = split(Math.max(0, input.deltaInput))
    const [crP, crG] = split(Math.max(0, input.deltaCacheRead))
    const [outP, outG] = split(Math.max(0, input.deltaOutput))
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
      },
    ]
  }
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
  metadata?: Record<string, unknown>
}): ObjectiveMeterObservation[] {
  const meters: ObjectiveMeterObservation[] = []
  const durationSec =
    typeof input.metadata?.durationSeconds === 'number'
      ? Math.ceil(input.metadata.durationSeconds)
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
  const totalRaw =
    Math.max(0, input.deltaInput) +
    Math.max(0, input.deltaCacheRead) +
    Math.max(0, input.deltaOutput)
  if (totalRaw > 0 || input.deltaBillableTokens > 0) {
    const collab =
      typeof input.metadata?.collaborationMode === 'string'
        ? input.metadata.collaborationMode
        : ''
    const meterKey =
      collab === 'swarm'
        ? 'ag_swarm_tokens'
        : input.lane === 'frontdesk'
          ? 'ag_frontdesk_tokens'
          : 'ag_worker_tokens'
    meters.push({
      meterKey,
      quantity: totalRaw > 0 ? totalRaw : input.deltaBillableTokens,
      breakdown: {
        inputTokens: Math.max(0, input.deltaInput),
        cacheReadTokens: Math.max(0, input.deltaCacheRead),
        outputTokens: Math.max(0, input.deltaOutput),
        billableTokens: Math.max(0, input.deltaBillableTokens),
        ...(input.effectiveModel ? { model: input.effectiveModel } : {}),
      },
    })
  }
  return meters
}

export function normalizeStoreQuotaPool(raw: BillingQuotaPool): BillingQuotaPool {
  const scope = parsePlanScope(raw.scope)
  const planKind = parsePlanKind(raw.planKind)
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
    softSpillOnLimit: raw.softSpillOnLimit !== false,
    workerPoolCapAmount:
      raw.workerPoolCapAmount !== null && raw.workerPoolCapAmount !== undefined
        ? Math.max(0, Math.floor(Number(raw.workerPoolCapAmount)))
        : null,
    workerPoolUsedAmount: Math.max(0, Math.ceil(Number(raw.workerPoolUsedAmount ?? 0))),
    workerFrozenReason: raw.workerFrozenReason ?? null,
  })
}

export function computeCachedWorkerBufferPoints(
  snapshot: BillingSnapshot,
  lanePolicy: LaneQuotaPolicy,
  activeLeasedCredits = 0,
): number {
  let poolWorkerPoints = 0
  for (const pool of snapshot.pools) {
    if (pool.unit !== 'points' || pool.remainingAmount <= 0 || pool.workerFrozenReason) continue
    let avail = pool.remainingAmount
    if (pool.workerPoolCapAmount !== null && pool.workerPoolCapAmount !== undefined) {
      avail = Math.min(avail, Math.max(0, pool.workerPoolCapAmount - pool.workerPoolUsedAmount))
    }
    if (pool.dailyAppCapPoints !== null && pool.dailyAppCapPoints !== undefined) {
      avail = Math.min(avail, Math.max(0, pool.dailyAppCapPoints - pool.dailyAppUsedPoints))
    }
    poolWorkerPoints += Math.max(0, avail)
  }
  const walletTotal = snapshot.wallet.effectiveTotalBalancePoints
  const floor = computeWalletTargetReserveCredits(walletTotal, snapshot.payerType, lanePolicy)
  return Math.max(0, poolWorkerPoints + Math.max(0, walletTotal - floor) - Math.max(0, activeLeasedCredits))
}

export function mapSubscriptionRowToQuotaPool(
  row: Record<string, unknown>,
  appId: string,
  catalogById?: ReadonlyMap<string, PlanCatalogEntry>,
): { pool: BillingQuotaPool; snapshot: PlanSnapshot | null } {
  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const planId = String(row.plan_id)
  const cat = catalogById?.get(planId) ?? null
  const scope = snapshot?.scope ?? parsePlanScope(row.scope ?? cat?.scope)
  const planKind = snapshot?.planKind ?? parsePlanKind(row.plan_kind ?? cat?.planKind)
  const resetPolicy = snapshot?.resetPolicy ?? parseResetPolicy(row.reset_policy ?? cat?.resetPolicy)
  const poolPointsTotal = Math.max(0, Number(row.pool_points_total ?? snapshot?.poolPoints ?? 0))
  const unit: 'points' | 'billable_tokens' =
    String(row.pool_unit ?? '') === 'points' || poolPointsTotal > 0 ? 'points' : 'billable_tokens'
  const totalAmount =
    unit === 'points'
      ? poolPointsTotal
      : Math.max(0, Number(row.monthly_tokens_total ?? snapshot?.monthlyTokens ?? 0))
  const usedAmount =
    unit === 'points'
      ? Math.max(0, Number(row.pool_points_used ?? 0))
      : Math.max(0, Number(row.monthly_tokens_used ?? 0))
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
  return {
    snapshot,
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
      nextResetAt: toIsoOrNull(row.next_reset_at),
      expiresAt: toIsoOrNull(row.period_end),
      appBurnMultiplier: Object.prototype.hasOwnProperty.call(appBurnMap, appId)
        ? appBurnMap[appId]!
        : 1.0,
      dailyAppCapPoints: Object.prototype.hasOwnProperty.call(dailyCapByApp, appId)
        ? Math.max(0, Math.floor(dailyCapByApp[appId]!))
        : null,
      dailyAppUsedPoints: 0,
      softSpillOnLimit: true,
      workerPoolCapAmount:
        rawWorkerCap !== null && Number.isFinite(rawWorkerCap) && rawWorkerCap >= 0
          ? Math.floor(rawWorkerCap)
          : null,
      workerPoolUsedAmount: Math.max(0, Number(row.worker_pool_used_points ?? 0)),
      workerFrozenReason,
    },
  }
}

export async function applyLocalPointsLegTx(
  client: PoolClient,
  input: {
    leg: UsageDebitLeg
    localPools: BillingQuotaPool[]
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
  })
  let poolDebited = 0
  for (const line of wf.lines) {
    if (line.tier === 'local_wallet' || line.tier === 'platform_wallet' || line.poolDebitedPoints <= 0) continue
    await client.query(
      `UPDATE billing_subscriptions
       SET pool_points_used = pool_points_used + $2,
           worker_pool_used_points = worker_pool_used_points + $3,
           updated_at = NOW()
       WHERE id = $1`,
      [line.poolId, line.poolDebitedPoints, input.leg.isGatedLane ? line.poolDebitedPoints : 0],
    )
    const poolRef = input.localPools.find((p) => p.poolId === line.poolId)
    if (poolRef) {
      poolRef.usedAmount += line.poolDebitedPoints
      poolRef.remainingAmount = Math.max(0, poolRef.remainingAmount - line.poolDebitedPoints)
      if (input.leg.isGatedLane) poolRef.workerPoolUsedAmount += line.poolDebitedPoints
    }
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
