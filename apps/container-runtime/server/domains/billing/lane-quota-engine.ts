// Server-side Multi-Lane Quota Engine & Dual-Pool Settlement Helpers.
// Re-exports the pure deterministic protocol evaluator (`evaluateLaneQuota`) and provides
// zero-drift Layer 1 Pass + Layer 3 Wallet settlement, per-lane attribution, and snapshot builders.
import type { PoolClient } from 'pg'
import {
  DEFAULT_LANE_QUOTA_MESSAGES,
  DEFAULT_LANE_QUOTA_POLICY,
  buildLaneQuotaSummary,
  classifyLane,
  computeTokenPoolReserveTarget,
  computeWalletTargetReserveCredits,
  evaluateLaneQuota,
  isWorkerQuotaBlocked,
  resolveLaneQuotaMessages,
  type BillingAccountType,
  type LaneQuotaAccountSnapshot,
  type LaneQuotaPolicy,
  type LaneQuotaPolicySource,
  type LaneUsageMetrics,
  type ProjectUsageSummary,
  type UsageOverageMode,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'

import { HttpError } from '../../errors.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import { loadLocalActiveLanePoolsTx } from './billing-authority-helpers.ts'

export {
  DEFAULT_LANE_QUOTA_MESSAGES,
  DEFAULT_LANE_QUOTA_POLICY,
  buildLaneQuotaSummary,
  classifyLane,
  computeTokenPoolReserveTarget,
  computeWalletTargetReserveCredits,
  evaluateLaneQuota,
  isWorkerQuotaBlocked,
  resolveLaneQuotaMessages,
}

export interface WalletActiveLeaseTotals {
  activeWorkerLeases: number
  activeWalletLeases: number
  activePassLeases: number
  activeIncludedLeases: number
  activeLeasedCredits: number
  activeLeasedPassTokens: number
  activeLeasedIncludedTokens: number
}

export const EMPTY_ACTIVE_LEASE_TOTALS: WalletActiveLeaseTotals = Object.freeze({
  activeWorkerLeases: 0,
  activeWalletLeases: 0,
  activePassLeases: 0,
  activeIncludedLeases: 0,
  activeLeasedCredits: 0,
  activeLeasedPassTokens: 0,
  activeLeasedIncludedTokens: 0,
})

function nonNegInt(v: unknown): number {
  const n = Number(v ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function parseUsageByLane(
  raw: unknown,
  fallbackRow?: Record<string, unknown>,
): Record<string, LaneUsageMetrics> {
  const out: Record<string, LaneUsageMetrics> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [lane, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!lane || !val || typeof val !== 'object') continue
      const rec = val as Record<string, unknown>
      out[lane] = {
        billableTokens: nonNegInt(rec.billableTokens),
        creditsCharged: nonNegInt(rec.creditsCharged),
        arrearsCredits: nonNegInt(rec.arrearsCredits),
      }
    }
  }
  if (fallbackRow && Object.keys(out).length === 0) {
    const fdTok = nonNegInt(fallbackRow.usage_frontdesk_billable_tokens)
    const wkTok = nonNegInt(fallbackRow.usage_worker_billable_tokens)
    const fdCr = nonNegInt(fallbackRow.usage_frontdesk_credits_charged)
    const wkCr = nonNegInt(fallbackRow.usage_worker_credits_charged)
    const wkArr = nonNegInt(fallbackRow.worker_arrears_credits)
    if (fdTok > 0 || fdCr > 0) {
      out.frontdesk = { billableTokens: fdTok, creditsCharged: fdCr, arrearsCredits: 0 }
    }
    if (wkTok > 0 || wkCr > 0 || wkArr > 0) {
      out.worker = { billableTokens: wkTok, creditsCharged: wkCr, arrearsCredits: wkArr }
    }
  }
  return out
}

export function applyLaneUsageDeltas(
  prev: Record<string, LaneUsageMetrics>,
  deltas: Record<string, { billableTokens?: number; creditsCharged?: number; arrearsDelta?: number }>,
): Record<string, LaneUsageMetrics> {
  const next: Record<string, LaneUsageMetrics> = {}
  for (const [k, v] of Object.entries(prev)) {
    next[k] = {
      billableTokens: nonNegInt(v.billableTokens),
      creditsCharged: nonNegInt(v.creditsCharged),
      arrearsCredits: nonNegInt(v.arrearsCredits),
    }
  }
  for (const [lane, d] of Object.entries(deltas)) {
    if (!lane) continue
    const cur = next[lane] ?? { billableTokens: 0, creditsCharged: 0, arrearsCredits: 0 }
    next[lane] = {
      billableTokens: Math.max(0, cur.billableTokens + Math.floor(d.billableTokens ?? 0)),
      creditsCharged: Math.max(0, cur.creditsCharged + Math.floor(d.creditsCharged ?? 0)),
      arrearsCredits: Math.max(0, cur.arrearsCredits + Math.floor(d.arrearsDelta ?? 0)),
    }
  }
  return next
}

export interface DualPoolSettlementInput {
  deltaProtectedBillable: number
  deltaGatedBillable: number
  subTotal: number
  subRemaining: number
  balanceBefore: number
  payerType: BillingAccountType
  effectiveIncluded: number
  prevNonPassBillable: number
  prevCreditsCharged: number
  prevWorkerArrears: number
  overageMode: UsageOverageMode | null
  overageUnitTokens: number
  overageCreditsPerUnit: number
  policy: LaneQuotaPolicy
  /** When true (e.g. anti-farming frozen trial), gated lanes NEVER absorb Layer 1 pass tokens. */
  disallowGatedPass?: boolean
}

export interface DualPoolSettlementResult {
  protectedPassAbsorbed: number
  gatedPassAbsorbed: number
  totalPassAbsorbed: number
  nextNonPassBillable: number
  overageTokens: number
  targetUnits: number
  totalDueCredits: number
  protectedDue: number
  gatedDue: number
  protectedChargeNow: number
  gatedChargeNow: number
  totalChargeNow: number
  newWorkerArrearsDelta: number
  nextWorkerArrears: number
  balanceAfter: number
}

/**
 * Pure deterministic Dual-Pool settlement calculator for `POST /usage`.
 * Guarantees:
 * - Gated lanes NEVER consume Monthly Pass tokens below `passReserveTarget`.
 * - Gated lanes NEVER deduct Wallet credits below `targetReserveCredits`.
 * - Any single-worker overrun is isolated into `worker_arrears_credits` (never blocking protected lanes).
 * - Exact zero-drift identity: `prevCreditsCharged + totalChargeNow + nextWorkerArrears <= totalDueCredits`
 *   and `protectedChargeNow + gatedChargeNow === totalChargeNow`.
 */
export function computeDualPoolUsageSettlement(
  input: DualPoolSettlementInput,
): DualPoolSettlementResult {
  const deltaProt = Math.max(0, Math.floor(input.deltaProtectedBillable))
  const deltaGated = Math.max(0, Math.floor(input.deltaGatedBillable))
  const subRemaining = Math.max(0, Math.floor(input.subRemaining))
  const subTotal = Math.max(0, Math.floor(input.subTotal))
  const balanceBefore = Math.max(0, Math.floor(input.balanceBefore))
  const prevNonPass = Math.max(0, Math.floor(input.prevNonPassBillable))
  const prevCharged = Math.max(0, Math.floor(input.prevCreditsCharged))
  const prevWorkerArrears = Math.max(0, Math.floor(input.prevWorkerArrears))

  // Layer 1: Monthly Pass absorption with protected pass reserve floor for gated lanes
  const passReserveTarget = computeTokenPoolReserveTarget(subTotal, input.policy)
  const protectedPassAbsorbed = Math.min(deltaProt, subRemaining)
  const subRemAfterProt = subRemaining - protectedPassAbsorbed
  const gatedPassAllowance = input.disallowGatedPass
    ? 0
    : input.policy.enabled
      ? Math.max(0, subRemAfterProt - passReserveTarget)
      : subRemAfterProt
  const gatedPassAbsorbed = Math.min(deltaGated, gatedPassAllowance)
  const totalPassAbsorbed = protectedPassAbsorbed + gatedPassAbsorbed

  const protNonPass = deltaProt - protectedPassAbsorbed
  const gatedNonPass = deltaGated - gatedPassAbsorbed
  const nextNonPassBillable = prevNonPass + protNonPass + gatedNonPass

  if (input.overageMode !== 'metered_overage' || input.overageUnitTokens <= 0 || input.overageCreditsPerUnit <= 0) {
    return {
      protectedPassAbsorbed,
      gatedPassAbsorbed,
      totalPassAbsorbed,
      nextNonPassBillable,
      overageTokens: Math.max(0, nextNonPassBillable - input.effectiveIncluded),
      targetUnits: 0,
      totalDueCredits: 0,
      protectedDue: 0,
      gatedDue: 0,
      protectedChargeNow: 0,
      gatedChargeNow: 0,
      totalChargeNow: 0,
      newWorkerArrearsDelta: 0,
      nextWorkerArrears: prevWorkerArrears,
      balanceAfter: balanceBefore,
    }
  }

  const prevOverageTokens = Math.max(0, prevNonPass - input.effectiveIncluded)
  const prevTargetUnits =
    prevOverageTokens > 0 ? Math.ceil(prevOverageTokens / input.overageUnitTokens) : 0
  const prevTotalDueCredits = prevTargetUnits * input.overageCreditsPerUnit
  const priorProtectedUnpaid = Math.max(0, prevTotalDueCredits - prevCharged - prevWorkerArrears)

  const overageTokens = Math.max(0, nextNonPassBillable - input.effectiveIncluded)
  const targetUnits = overageTokens > 0 ? Math.ceil(overageTokens / input.overageUnitTokens) : 0
  const totalDueCredits = targetUnits * input.overageCreditsPerUnit

  // Preserve prior protected unpaid debt separately so an in-flight worker turn can never
  // launder prior Frontdesk debt into worker_arrears_credits!
  const deltaDueTotal = Math.max(0, totalDueCredits - prevCharged - prevWorkerArrears)
  const carriedProtectedUnpaid = Math.min(deltaDueTotal, priorProtectedUnpaid)
  const turnNewDue = Math.max(0, deltaDueTotal - carriedProtectedUnpaid)

  let turnProtectedDue = 0
  let gatedDue = 0
  if (turnNewDue > 0) {
    if (gatedNonPass === 0 && deltaGated === 0) {
      turnProtectedDue = turnNewDue
    } else if (protNonPass === 0 && deltaProt === 0) {
      gatedDue = turnNewDue
    } else {
      const denom = protNonPass + gatedNonPass
      if (denom <= 0) {
        turnProtectedDue = turnNewDue
      } else {
        turnProtectedDue = Number((BigInt(turnNewDue) * BigInt(protNonPass)) / BigInt(denom))
        gatedDue = turnNewDue - turnProtectedDue
      }
    }
  }
  const protectedDue = carriedProtectedUnpaid + turnProtectedDue

  // Protected portion draws from full wallet balance
  const protectedChargeNow = Math.min(balanceBefore, protectedDue)
  const balanceAfterProtected = balanceBefore - protectedChargeNow

  // Gated portion draws strictly above targetReserveCredits when dual-pool is enabled
  const targetReserve = computeWalletTargetReserveCredits(
    balanceAfterProtected,
    input.payerType,
    input.policy,
  )
  const gatedSpendable = input.policy.enabled
    ? Math.max(0, balanceAfterProtected - targetReserve)
    : balanceAfterProtected
  const gatedChargeNow = Math.min(gatedSpendable, gatedDue)
  const newWorkerArrearsDelta = input.policy.enabled ? Math.max(0, gatedDue - gatedChargeNow) : 0
  const totalChargeNow = protectedChargeNow + gatedChargeNow
  const nextWorkerArrears = prevWorkerArrears + newWorkerArrearsDelta

  return {
    protectedPassAbsorbed,
    gatedPassAbsorbed,
    totalPassAbsorbed,
    nextNonPassBillable,
    overageTokens,
    targetUnits,
    totalDueCredits,
    protectedDue,
    gatedDue,
    protectedChargeNow,
    gatedChargeNow,
    totalChargeNow,
    newWorkerArrearsDelta,
    nextWorkerArrears,
    balanceAfter: balanceBefore - totalChargeNow,
  }
}

/**
 * Settles `amountCredits` of isolated worker arrears across the lanes in `usageByLane`
 * that actually carry `arrearsCredits > 0` (avoiding phantom `'worker'` keys on custom 3-lane apps).
 */
export function settleArrearsAcrossLanes(
  current: Record<string, LaneUsageMetrics>,
  amountCredits: number,
  fallbackLane: string,
): Record<string, LaneUsageMetrics> {
  let remaining = nonNegInt(amountCredits)
  if (remaining <= 0) return current
  const deltas: Record<string, { creditsCharged?: number; arrearsDelta?: number }> = {}
  const debtorLanes = Object.keys(current)
    .filter((k) => nonNegInt(current[k]?.arrearsCredits) > 0)
    .sort()
  for (const laneKey of debtorLanes) {
    if (remaining <= 0) break
    const owed = nonNegInt(current[laneKey]?.arrearsCredits)
    const take = Math.min(remaining, owed)
    if (take > 0) {
      deltas[laneKey] = { creditsCharged: take, arrearsDelta: -take }
      remaining -= take
    }
  }
  if (remaining > 0) {
    const fb = fallbackLane.trim() || 'worker'
    const prev = deltas[fb]
    deltas[fb] = {
      creditsCharged: (prev?.creditsCharged ?? 0) + remaining,
      arrearsDelta: (prev?.arrearsDelta ?? 0) - remaining,
    }
  }
  return applyLaneUsageDeltas(current, deltas)
}

export function isPointsPoolSubscription(
  sub: { poolUnit?: string | null; poolPointsTotal?: number | null } | null | undefined,
): boolean {
  return Boolean(sub && (sub.poolUnit === 'points' || (sub.poolPointsTotal ?? 0) > 0))
}

export function buildLocalSubscriptionLanePools(
  sub:
    | {
        id?: string
        planKind?: string
        poolUnit?: 'points' | 'billable_tokens'
        poolPointsTotal?: number
        poolPointsUsed?: number
        workerPoolCapPoints?: number | null
        workerPoolUsedPoints?: number
        workerFrozenReason?: string | null
        windowSeconds?: number | null
        windowCapPoints?: number | null
        windowUsedPoints?: number
        windowResetAt?: string | null
        monthlyTokensTotal: number
        monthlyTokensUsed: number
      }
    | null
    | undefined,
): LaneQuotaAccountSnapshot['pools'] | undefined {
  if (!sub) return undefined
  const isPoints = isPointsPoolSubscription(sub)
  if (
    !isPoints &&
    !sub.workerFrozenReason &&
    sub.workerPoolCapPoints === undefined &&
    (sub.windowCapPoints === undefined || sub.windowCapPoints === null)
  ) {
    return undefined
  }
  const totalAmount = isPoints ? nonNegInt(sub.poolPointsTotal) : nonNegInt(sub.monthlyTokensTotal)
  const usedAmount = isPoints ? nonNegInt(sub.poolPointsUsed) : nonNegInt(sub.monthlyTokensUsed)
  return [
    {
      poolId: sub.id ?? 'sub_active',
      planKind: sub.planKind ?? 'monthly_pool',
      unit: isPoints ? 'points' : 'billable_tokens',
      totalAmount,
      usedAmount,
      remainingAmount: Math.max(0, totalAmount - usedAmount),
      ...(sub.windowSeconds !== undefined ? { windowSeconds: sub.windowSeconds } : {}),
      ...(sub.windowCapPoints !== undefined ? { windowCapPoints: sub.windowCapPoints } : {}),
      ...(sub.windowUsedPoints !== undefined ? { windowUsedPoints: nonNegInt(sub.windowUsedPoints) } : {}),
      ...(sub.windowResetAt !== undefined ? { windowResetAt: sub.windowResetAt } : {}),
      workerPoolCapAmount: sub.workerPoolCapPoints ?? null,
      workerPoolUsedAmount: nonNegInt(sub.workerPoolUsedPoints),
      workerFrozenReason: sub.workerFrozenReason ?? null,
    },
  ]
}

export function clearBlockedStatusIfPoolsHaveRemaining<
  T extends { blocked: boolean; quotaStatus: ProjectUsageSummary['quotaStatus']; blockReason?: string | null },
>(summary: T, pools?: LaneQuotaAccountSnapshot['pools']): T {
  if (
    Array.isArray(pools) &&
    pools.some((p) => p.remainingAmount > 0) &&
    summary.blocked &&
    summary.quotaStatus === 'blocked_insufficient_credits'
  ) {
    return { ...summary, blocked: false, quotaStatus: 'normal', blockReason: null }
  }
  return summary
}

export function attachLaneQuotaToUsageSummary(params: {
  summary: ProjectUsageSummary
  usageQuotaPolicy: UsageQuotaPolicy | null
  lanePolicy: LaneQuotaPolicy
  lanePolicySource: LaneQuotaPolicySource
  availableBalanceCredits?: number
  allowWalletDraw?: boolean
  projRow?: Record<string, unknown>
  leases?: WalletActiveLeaseTotals
  dailyAccountTokenCap?: number
  dailyAccountTokensUsed?: number
  perLaneDailyTokensUsed?: Record<string, number>
  pools?: LaneQuotaAccountSnapshot['pools']
}): ProjectUsageSummary {
  const { usageQuotaPolicy, lanePolicy, lanePolicySource, projRow, leases } = params
  const summary = clearBlockedStatusIfPoolsHaveRemaining(params.summary, params.pools)
  const minCreditsToContinue =
    usageQuotaPolicy?.minCreditsToContinue ??
    (usageQuotaPolicy?.overageMode === 'metered_overage'
      ? usageQuotaPolicy.overageCreditsPerUnit
      : 0)
  const workerArrearsCredits =
    projRow !== undefined
      ? nonNegInt(projRow.worker_arrears_credits)
      : nonNegInt(summary.workerArrearsCredits)
  const perLaneUsage =
    projRow !== undefined
      ? parseUsageByLane(projRow.usage_by_lane, projRow)
      : (summary.usageByLane ?? {})
  const nonPassBillableTokens = Math.max(0, summary.billableTokens - summary.monthlyTokensCharged)
  const totalBalanceCredits = nonNegInt(params.availableBalanceCredits)

  const snapshot: LaneQuotaAccountSnapshot = {
    payerType: summary.payerType,
    totalBalanceCredits,
    ...(params.allowWalletDraw !== undefined ? { allowWalletDraw: params.allowWalletDraw } : {}),
    overageMode: summary.overageMode,
    minCreditsToContinue,
    projectQuotaBlocked: summary.blocked,
    projectQuotaStatus: summary.quotaStatus,
    monthlyPassTokensTotal: summary.monthlyPassTokensTotal,
    monthlyPassTokensUsed: summary.monthlyPassTokensUsed,
    effectiveIncludedTokens: summary.effectiveIncludedTokens,
    nonPassBillableTokens,
    hardCapTokens: summary.hardCapTokens,
    billableTokens: summary.billableTokens,
    memberMonthlyTokenLimit: summary.memberMonthlyTokenLimit,
    memberMonthlyTokensUsed: summary.memberMonthlyTokensUsed,
    ...(params.dailyAccountTokenCap !== undefined
      ? {
          dailyAccountTokenCap: params.dailyAccountTokenCap,
          dailyAccountTokensUsed: params.dailyAccountTokensUsed ?? 0,
        }
      : {}),
    activeLeasedCredits: leases?.activeLeasedCredits ?? 0,
    activeLeasedPassTokens: leases?.activeLeasedPassTokens ?? 0,
    activeLeasedIncludedTokens: leases?.activeLeasedIncludedTokens ?? 0,
    activeWorkerLeases: leases?.activeWorkerLeases ?? 0,
    workerArrearsCredits,
    ...(params.pools ? { pools: params.pools } : {}),
    ...(params.perLaneDailyTokensUsed ? { perLaneDailyTokensUsed: params.perLaneDailyTokensUsed } : {}),
    perLaneUsage,
  }

  const laneQuota = buildLaneQuotaSummary(snapshot, lanePolicy, lanePolicySource)
  const fdMetrics = perLaneUsage.frontdesk
  const wkMetrics = perLaneUsage.worker

  return {
    ...summary,
    frontdeskBillableTokens:
      projRow !== undefined
        ? nonNegInt(projRow.usage_frontdesk_billable_tokens)
        : (fdMetrics?.billableTokens ?? 0),
    workerBillableTokens:
      projRow !== undefined
        ? nonNegInt(projRow.usage_worker_billable_tokens)
        : (wkMetrics?.billableTokens ?? 0),
    frontdeskCreditsCharged:
      projRow !== undefined
        ? nonNegInt(projRow.usage_frontdesk_credits_charged)
        : (fdMetrics?.creditsCharged ?? 0),
    workerCreditsCharged:
      projRow !== undefined
        ? nonNegInt(projRow.usage_worker_credits_charged)
        : (wkMetrics?.creditsCharged ?? 0),
    workerArrearsCredits,
    workerQuotaState: laneQuota.workerQuotaState,
    usageByLane: laneQuota.perLaneUsage,
    laneQuota,
  }
}

export function buildAccountBillingLaneQuota(params: {
  payerType: BillingAccountType
  balanceCredits: number
  allowWalletDraw?: boolean
  usageQuotaPolicy: UsageQuotaPolicy | null
  evalSummary: Pick<
    ProjectUsageSummary,
    'overageMode' | 'blocked' | 'quotaStatus' | 'effectiveIncludedTokens' | 'hardCapTokens'
  >
  activeSubscription: {
    id?: string
    planKind?: string
    poolUnit?: 'points' | 'billable_tokens'
    poolPointsTotal?: number
    poolPointsUsed?: number
    workerPoolCapPoints?: number | null
    workerPoolUsedPoints?: number
    workerFrozenReason?: string | null
    monthlyTokensTotal: number
    monthlyTokensUsed: number
  } | null
  memberMonthlyTokenLimit: number | null
  memberMonthlyTokensUsed: number
  activeLeases: WalletActiveLeaseTotals
  workerArrearsCredits?: number
  perLaneUsage?: Record<string, LaneUsageMetrics>
  pools?: LaneQuotaAccountSnapshot['pools']
  lanePolicy: LaneQuotaPolicy
  laneSource: LaneQuotaPolicySource
}) {
  const { usageQuotaPolicy, evalSummary, activeSubscription, activeLeases } = params
  const minCredits =
    usageQuotaPolicy?.minCreditsToContinue ??
    (usageQuotaPolicy?.overageMode === 'metered_overage'
      ? usageQuotaPolicy.overageCreditsPerUnit
      : 0)
  const subIsPoints = isPointsPoolSubscription(activeSubscription)
  const effectivePools = params.pools ?? buildLocalSubscriptionLanePools(activeSubscription)
  const effectiveEval = clearBlockedStatusIfPoolsHaveRemaining(evalSummary, effectivePools)
  return buildLaneQuotaSummary(
    {
      payerType: params.payerType,
      totalBalanceCredits: params.balanceCredits,
      ...(params.allowWalletDraw !== undefined ? { allowWalletDraw: params.allowWalletDraw } : {}),
      overageMode: effectiveEval.overageMode,
      minCreditsToContinue: minCredits,
      projectQuotaBlocked: effectiveEval.blocked,
      projectQuotaStatus: effectiveEval.quotaStatus,
      monthlyPassTokensTotal:
        activeSubscription && !subIsPoints ? activeSubscription.monthlyTokensTotal : null,
      monthlyPassTokensUsed:
        activeSubscription && !subIsPoints ? activeSubscription.monthlyTokensUsed : 0,
      effectiveIncludedTokens: effectiveEval.effectiveIncludedTokens,
      nonPassBillableTokens: 0,
      hardCapTokens: effectiveEval.hardCapTokens,
      billableTokens: 0,
      memberMonthlyTokenLimit: params.memberMonthlyTokenLimit,
      memberMonthlyTokensUsed: params.memberMonthlyTokensUsed,
      activeLeasedCredits: activeLeases.activeLeasedCredits,
      activeLeasedPassTokens: activeLeases.activeLeasedPassTokens,
      activeLeasedIncludedTokens: activeLeases.activeLeasedIncludedTokens,
      activeWorkerLeases: activeLeases.activeWorkerLeases,
      ...(effectivePools ? { pools: effectivePools } : {}),
      ...(params.workerArrearsCredits !== undefined
        ? { workerArrearsCredits: params.workerArrearsCredits }
        : {}),
      ...(params.perLaneUsage ? { perLaneUsage: params.perLaneUsage } : {}),
    },
    params.lanePolicy,
    params.laneSource,
  )
}

/**
 * Server-side anti-bypass write-size guard for protected/unleased writes when gated lanes are paused.
 * Exempts ONLY root `README.md` (`sub/README.md` remains capped). Allows in-flight gated workers
 * strictly when the project holds an active non-expired `worker_dispatch_leases` row.
 */
export async function assertReserveBulkWriteAllowedTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  projRow: Record<string, unknown>,
  targetPath: string,
  byteLength: number,
  agentLane?: string,
): Promise<void> {
  if (targetPath.replace(/\\/g, '/').toLowerCase() === 'readme.md') return
  const billingCtx = await ctx.resolveProjectBillingContextTx(client, projRow, {
    lockSubscription: false,
  })
  const remoteMeta =
    ctx.billingAuthority && ctx.billingAuthority.mode !== 'standalone'
      ? ctx.billingAuthority.getCachedSnapshotForTx(String(projRow.subject), billingCtx.account)
      : null
  const { policy: lanePolicy, source: laneSource } = ctx.resolveLaneQuotaPolicy(
    billingCtx.account.laneQuotaOverride,
    {
      activePlanId:
        remoteMeta?.snapshot.activePlan?.planId ?? billingCtx.subscription?.planId ?? null,
      activePlanLaneQuotaPolicy:
        remoteMeta?.snapshot.activePlan?.laneQuotaPolicySnapshot ??
        billingCtx.subscription?.planSnapshot?.laneQuotaPolicy ??
        null,
    },
  )
  if (
    !lanePolicy.enabled ||
    lanePolicy.protectedLaneMaxWriteBytesWhenGated <= 0 ||
    byteLength <= lanePolicy.protectedLaneMaxWriteBytesWhenGated
  ) {
    return
  }
  const cleanLane = agentLane?.trim()
  const effectiveLane =
    !cleanLane || cleanLane === 'single'
      ? (lanePolicy.protectedLanes[0] ?? 'frontdesk')
      : cleanLane
  const balRes = await client.query(
    `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
    [billingCtx.walletSubject],
  )
  const localAvailBal = balRes.rows[0] ? Number(balRes.rows[0].balance_credits ?? 0) : 0
  const allowWalletDraw = remoteMeta ? remoteMeta.snapshot.wallet.allowWalletDraw !== false : (ctx.billingAuthority?.isWalletDrawAllowed?.() !== false)
  const availBal = !allowWalletDraw ? 0 : (remoteMeta ? remoteMeta.snapshot.wallet.effectiveTotalBalancePoints : localAvailBal)
  const leasesMap = await ctx.getActiveLeaseTotalsByWalletTx(client, [billingCtx.walletSubject])
  const overlay = ctx.buildBillingOverlayFromContext(billingCtx, {
    availableBalanceCredits: availBal,
    allowWalletDraw,
  })
  const localLanePools =
    !remoteMeta?.snapshot.pools?.length
      ? await loadLocalActiveLanePoolsTx(client, billingCtx.account.id, ctx.billingAuthority?.appId ?? 'default')
      : undefined
  const effectivePools =
    remoteMeta?.snapshot.pools?.length
      ? remoteMeta.snapshot.pools
      : (localLanePools ?? buildLocalSubscriptionLanePools(billingCtx.subscription))
  const liveProject = ctx.mapProjectRow(projRow, availBal, {
    ...overlay,
    ...(effectivePools ? { pools: effectivePools } : {}),
    laneQuotaPolicy: lanePolicy,
    laneQuotaSource: laneSource,
    activeLeases: leasesMap.get(billingCtx.walletSubject),
  })
  const wqState = liveProject.usageSummary?.laneQuota?.workerQuotaState
  if (wqState !== 'reserve_only' && wqState !== 'exhausted') return

  if (classifyLane(effectiveLane, lanePolicy) === 'gated') {
    const activeLeaseRes = await client.query(
      `SELECT 1 FROM worker_dispatch_leases
       WHERE project_id = $1 AND status = 'active' AND expires_at > NOW()
       LIMIT 1`,
      [String(projRow.id)],
    )
    if (activeLeaseRes.rows.length > 0) return
  }

  const msgs = resolveLaneQuotaMessages(lanePolicy)
  throw new HttpError(402, 'frontdesk_reserve_bulk_write_guard', msgs.workerReserveProtected, {
    maxBytes: lanePolicy.protectedLaneMaxWriteBytesWhenGated,
    actualBytes: byteLength,
    workerQuotaState: wqState,
    recommendedCustomerMessage: msgs.workerReserveProtected,
  })
}
