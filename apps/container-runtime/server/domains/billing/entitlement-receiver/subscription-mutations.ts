// Subscription SQL mutations for Store entitlement grants, same-tier renewals, and cross-tier upgrades.
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  DEFAULT_ROLLING_WINDOW_SECONDS,
  PlanSnapshotSchema,
  PoolResetPolicySchema,
  type PlanCatalogEntry,
  type PoolResetPolicy,
} from '@agentrouter-top/container-protocol'
import { toIso, toIsoOrNull } from '../../shared/mappers.ts'
import type { BillingAccountRow } from '../../shared/types.ts'
import {
  parseStoredPlanSnapshot,
  resetCycleSecondsForPolicy,
} from '../plan-catalog-repo.ts'
import {
  buildPlanSnapshotFromPayload,
  resolveInitialNextResetAtForGrant,
} from './account-and-snapshot.ts'
import type { StoreEntitlementGrantPayload } from './types-and-signing.ts'

export interface SubscriptionMutationInput {
  billingAccount: BillingAccountRow
  payload: StoreEntitlementGrantPayload
  catalogEntry: PlanCatalogEntry | null
  periodStart: Date
  periodEnd: Date
  now: Date
}

export interface SubscriptionMutationResult {
  subscriptionId: string
  periodStart: string
  periodEnd: string
  nextResetAt: string | null
  poolPointsTotal: number
}

function computeLegacyMonthlyTokensTotal(
  poolPointsTotal: number,
  catalogEntry: PlanCatalogEntry | null,
): number {
  return Math.max(
    1,
    catalogEntry?.monthlyTokens && catalogEntry.monthlyTokens > 0
      ? catalogEntry.monthlyTokens
      : poolPointsTotal > 0
        ? poolPointsTotal * 100
        : 100_000,
  )
}

export async function insertNewSubscriptionTx(
  client: PoolClient,
  input: SubscriptionMutationInput,
): Promise<SubscriptionMutationResult> {
  const { billingAccount, payload, catalogEntry, periodStart, periodEnd, now } = input
  const isTopUpPack = payload.grantKind === 'topup_pack'
  const effectivePlanKind = isTopUpPack ? 'project_pack' : payload.planKind
  const effectiveResetPolicy: PoolResetPolicy = isTopUpPack ? 'never' : payload.resetPolicy
  const effectiveNextResetAt = isTopUpPack
    ? null
    : resolveInitialNextResetAtForGrant(
        effectiveResetPolicy,
        periodStart,
        periodEnd,
        payload.nextResetAt,
      )
  const effectiveWinCap =
    !isTopUpPack && payload.windowCapPoints !== null && payload.windowCapPoints > 0
      ? payload.windowCapPoints
      : null
  const effectiveWinSecs =
    effectiveWinCap !== null ? (payload.windowSeconds ?? DEFAULT_ROLLING_WINDOW_SECONDS) : null
  const planSnapshot = buildPlanSnapshotFromPayload(
    payload,
    catalogEntry,
    payload.cycleDays,
    now.toISOString(),
  )
  const poolUnit: 'points' | 'billable_tokens' =
    payload.poolPointsTotal > 0 ? 'points' : 'billable_tokens'
  const legacyTokensTotal = computeLegacyMonthlyTokensTotal(payload.poolPointsTotal, catalogEntry)
  const subId = `sub_st_${randomUUID().replace(/-/g, '').slice(0, 12)}`

  const { rows } = await client.query(
    `INSERT INTO billing_subscriptions (
       id, billing_account_id, plan_id, plan_label, status,
       monthly_tokens_total, monthly_tokens_used, price_credits,
       scope, plan_kind, reset_policy, pool_unit,
       pool_points_total, pool_points_used,
       worker_pool_cap_points, worker_pool_used_points,
       worker_frozen_reason, next_reset_at,
       window_seconds, window_cap_points, window_used_points,
       window_started_at, window_reset_at,
       plan_snapshot, external_order_id,
       period_start, period_end, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, 'active',
       $5, 0, 0,
       'app_scoped', $6, $7, $8,
       $9, 0,
       $10, 0,
       NULL, $11::timestamptz,
       $12, $13, 0,
       NULL, NULL,
       $14::jsonb, $15,
       $16::timestamptz, $17::timestamptz, NOW(), NOW()
     )
     RETURNING *`,
    [
      subId,
      billingAccount.id,
      payload.offerId.slice(0, 64),
      payload.title.slice(0, 120),
      legacyTokensTotal,
      effectivePlanKind,
      effectiveResetPolicy,
      poolUnit,
      payload.poolPointsTotal,
      payload.workerPoolCapPoints,
      effectiveNextResetAt ? effectiveNextResetAt.toISOString() : null,
      effectiveWinSecs,
      effectiveWinCap,
      JSON.stringify(planSnapshot),
      payload.orderId,
      periodStart.toISOString(),
      periodEnd.toISOString(),
    ],
  )
  const inserted = rows[0]!
  return {
    subscriptionId: String(inserted.id),
    periodStart: toIso(inserted.period_start),
    periodEnd: toIso(inserted.period_end),
    nextResetAt: toIsoOrNull(inserted.next_reset_at),
    poolPointsTotal: Number(inserted.pool_points_total ?? payload.poolPointsTotal),
  }
}

/**
 * Atomically upgrade an active subscription to a different tier (`existing.plan_id !== payload.offerId`)
 * without losing paid remaining headroom or leaving the user pinned to the previous tier's quota caps.
 */
async function applyCrossTierSubscriptionUpgradeTx(
  client: PoolClient,
  existing: Record<string, unknown>,
  input: SubscriptionMutationInput,
): Promise<SubscriptionMutationResult> {
  const { payload, catalogEntry, periodEnd, now } = input
  const existingStartMs = new Date(String(existing.period_start)).getTime()
  const existingEndMs = new Date(String(existing.period_end)).getTime()
  const newPeriodEndMs = Math.max(periodEnd.getTime(), existingEndMs)
  const newPeriodEndDate = new Date(newPeriodEndMs)
  const newPeriodEndIso = newPeriodEndDate.toISOString()

  const existingPoolTotal = Math.max(0, Number(existing.pool_points_total ?? 0))
  const existingPoolUsed = Math.max(0, Number(existing.pool_points_used ?? 0))
  const existingRemainingPool = Math.max(0, existingPoolTotal - existingPoolUsed)
  const upgradedPoolTotal = Math.max(payload.poolPointsTotal, existingRemainingPool)

  const existingWinCap =
    existing.window_cap_points !== null && existing.window_cap_points !== undefined
      ? Math.max(0, Number(existing.window_cap_points))
      : null
  const existingWinUsed = Math.max(0, Number(existing.window_used_points ?? 0))
  const existingRemainingWin = existingWinCap !== null ? Math.max(0, existingWinCap - existingWinUsed) : 0
  const upgradedWinCap =
    payload.windowCapPoints !== null && payload.windowCapPoints > 0
      ? Math.max(payload.windowCapPoints, existingRemainingWin)
      : null
  const upgradedWinSecs =
    upgradedWinCap !== null ? (payload.windowSeconds ?? DEFAULT_ROLLING_WINDOW_SECONDS) : null

  const existingMonthlyTotal = Math.max(0, Number(existing.monthly_tokens_total ?? 0))
  const existingMonthlyUsed = Math.max(0, Number(existing.monthly_tokens_used ?? 0))
  const existingRemainingMonthly = Math.max(0, existingMonthlyTotal - existingMonthlyUsed)
  const targetMonthlyTokens = computeLegacyMonthlyTokensTotal(upgradedPoolTotal, catalogEntry)
  const upgradedMonthlyTotal = Math.max(targetMonthlyTokens, existingRemainingMonthly)

  const upgradedPoolUnit: 'points' | 'billable_tokens' =
    upgradedPoolTotal > 0 ? 'points' : 'billable_tokens'
  const effectiveNextResetAt = resolveInitialNextResetAtForGrant(
    payload.resetPolicy,
    now,
    newPeriodEndDate,
    payload.nextResetAt,
  )
  const totalCycleDays = Math.max(
    payload.cycleDays,
    Math.round((newPeriodEndMs - existingStartMs) / 86_400_000),
  )
  const freshSnapshot = buildPlanSnapshotFromPayload(
    { ...payload, poolPointsTotal: upgradedPoolTotal },
    catalogEntry,
    totalCycleDays,
    now.toISOString(),
  )

  const { rows: updatedRows } = await client.query(
    `UPDATE billing_subscriptions
     SET plan_id = $2,
         plan_label = $3,
         plan_kind = $4,
         reset_policy = $5,
         pool_unit = $6,
         pool_points_total = $7,
         pool_points_used = 0,
         worker_pool_cap_points = $8,
         worker_pool_used_points = 0,
         worker_frozen_reason = NULL,
         window_seconds = $9,
         window_cap_points = $10,
         window_used_points = 0,
         window_started_at = NULL,
         window_reset_at = NULL,
         monthly_tokens_total = $11,
         monthly_tokens_used = 0,
         period_end = $12::timestamptz,
         next_reset_at = $13::timestamptz,
         plan_snapshot = $14::jsonb,
         external_order_id = $15,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      String(existing.id),
      payload.offerId.slice(0, 64),
      payload.title.slice(0, 120),
      payload.planKind,
      payload.resetPolicy,
      upgradedPoolUnit,
      upgradedPoolTotal,
      payload.workerPoolCapPoints,
      upgradedWinSecs,
      upgradedWinCap,
      upgradedMonthlyTotal,
      newPeriodEndIso,
      effectiveNextResetAt ? effectiveNextResetAt.toISOString() : null,
      JSON.stringify(freshSnapshot),
      payload.orderId,
    ],
  )
  const updated = updatedRows[0]!
  return {
    subscriptionId: String(updated.id),
    periodStart: toIso(updated.period_start),
    periodEnd: toIso(updated.period_end),
    nextResetAt: toIsoOrNull(updated.next_reset_at),
    poolPointsTotal: Number(updated.pool_points_total ?? upgradedPoolTotal),
  }
}

export async function applySubscriptionExtendTx(
  client: PoolClient,
  input: SubscriptionMutationInput,
): Promise<SubscriptionMutationResult> {
  const { billingAccount, payload, catalogEntry, periodStart, periodEnd, now } = input
  const prevEndMs = payload.previousPeriodEnd ? Date.parse(payload.previousPeriodEnd) : NaN
  // Look for the active recurring (non-pack, non-trial) subscription to extend seamlessly.
  // Accept subscriptions still active relative to `now` OR anchored at `previousPeriodEnd`.
  const activeRes = await client.query(
    `SELECT * FROM billing_subscriptions
     WHERE billing_account_id = $1
       AND status = 'active'
       AND COALESCE(plan_kind, 'monthly_pool') NOT IN ('project_pack', 'trial_welcome', 'referral_trial')
       AND (period_end > $2::timestamptz OR ($3::timestamptz IS NOT NULL AND period_end >= $3::timestamptz - INTERVAL '5 seconds'))
     ORDER BY period_end DESC, created_at ASC
     LIMIT 1
     FOR UPDATE`,
    [
      billingAccount.id,
      now.toISOString(),
      Number.isFinite(prevEndMs) ? new Date(prevEndMs).toISOString() : null,
    ],
  )

  const existing = activeRes.rows[0]
  if (!existing) {
    // Graceful fallback: no active recurring subscription exists locally -> provision cleanly.
    return insertNewSubscriptionTx(client, input)
  }

  // Extend in-place ONLY when `plan_id === payload.offerId`; cross-tier mid-cycle upgrades
  // atomically upgrade `plan_id`, `pool_points_total`, `window_cap_points`, and `monthly_tokens_total`.
  const incomingPlanId = payload.offerId.slice(0, 64)
  if (String(existing.plan_id ?? '') !== incomingPlanId) {
    return applyCrossTierSubscriptionUpgradeTx(client, existing, input)
  }

  const existingStartMs = new Date(existing.period_start).getTime()
  const existingEndMs = new Date(existing.period_end).getTime()
  const extensionDeltaMs = Math.max(
    payload.cycleDays * 86_400_000,
    periodEnd.getTime() - periodStart.getTime(),
  )
  // Commutative active-period extension: always appends the purchased extension duration onto
  // the current active `period_end`, preserving `period_start` and all mid-cycle usage counters!
  const newPeriodEndMs = existingEndMs + extensionDeltaMs
  const newPeriodEndIso = new Date(newPeriodEndMs).toISOString()

  const existingResetPolicy = (
    PoolResetPolicySchema.safeParse(existing.reset_policy).success
      ? existing.reset_policy
      : payload.resetPolicy
  ) as PoolResetPolicy
  const existingNextResetIso = toIsoOrNull(existing.next_reset_at)
  const existingNextResetMs = existingNextResetIso ? Date.parse(existingNextResetIso) : NaN

  let nextResetAtIso: string | null = existingNextResetIso
  const cycleSec = resetCycleSecondsForPolicy(existingResetPolicy)
  if (cycleSec !== null) {
    if (Number.isFinite(existingNextResetMs) && existingNextResetMs < newPeriodEndMs) {
      // Mid-cycle (e.g. Week 1/2/3): preserve exact scheduled weekly reset timestamp untouched!
      nextResetAtIso = new Date(existingNextResetMs).toISOString()
    } else if (!existingNextResetIso && existingEndMs < newPeriodEndMs) {
      // Renewed during the final window (e.g. Week 4 where `next_reset_at` had been cleared to NULL
      // to avoid a 5th reset): schedule the next weekly reset cleanly at the former `period_end`!
      nextResetAtIso = new Date(existingEndMs).toISOString()
    }
  } else {
    nextResetAtIso = null
  }

  const existingSnapshot = parseStoredPlanSnapshot(existing.plan_snapshot)
  const totalCycleDays = Math.max(
    payload.cycleDays,
    Math.round((newPeriodEndMs - existingStartMs) / 86_400_000),
  )
  const freshSnapshot = buildPlanSnapshotFromPayload(
    payload,
    catalogEntry,
    totalCycleDays,
    existingSnapshot?.capturedAt ?? now.toISOString(),
  )
  const mergedSnapshot = existingSnapshot
    ? PlanSnapshotSchema.parse({
        ...existingSnapshot,
        revision: freshSnapshot.revision,
        billingCycleDays: Math.max(1, Math.min(3660, totalCycleDays)),
        poolPoints: Math.max(existingSnapshot.poolPoints, freshSnapshot.poolPoints),
        entitlements: {
          ...existingSnapshot.entitlements,
          ...freshSnapshot.entitlements,
        },
        ...(freshSnapshot.laneQuotaPolicy ? { laneQuotaPolicy: freshSnapshot.laneQuotaPolicy } : {}),
      })
    : freshSnapshot

  // Preserve `pool_points_used`, `worker_pool_used_points`, `monthly_tokens_used`, `window_used_points`,
  // `window_started_at`, `window_reset_at`, and `period_start` verbatim — ZERO mid-week progress reset!
  const { rows: updatedRows } = await client.query(
    `UPDATE billing_subscriptions
     SET period_end = $2::timestamptz,
         next_reset_at = $3::timestamptz,
         plan_snapshot = $4::jsonb,
         external_order_id = $5,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      String(existing.id),
      newPeriodEndIso,
      nextResetAtIso,
      JSON.stringify(mergedSnapshot),
      payload.orderId,
    ],
  )
  const updated = updatedRows[0]!
  return {
    subscriptionId: String(updated.id),
    periodStart: toIso(updated.period_start),
    periodEnd: toIso(updated.period_end),
    nextResetAt: toIsoOrNull(updated.next_reset_at),
    poolPointsTotal: Number(updated.pool_points_total ?? payload.poolPointsTotal),
  }
}
