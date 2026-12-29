import type { Pool, PoolClient } from 'pg'
import type { EntitlementMap, PlanSnapshot } from '@agentrouter-top/container-protocol'
import { parseStoredPlanSnapshot } from '../plan-catalog-repo.ts'
import {
  cloneMap,
  type ActivePlanOverrideInput,
  type ActivePlanRecord,
  type NormalizedMonthlyPlan,
} from './types-and-presets.ts'

export function buildActivePlanRecordFromOverride(
  ov: ActivePlanOverrideInput,
): ActivePlanRecord {
  const hasSnapshot = Boolean(
    ov.entitlementsSnapshot && Object.keys(ov.entitlementsSnapshot).length > 0,
  )
  return {
    planId: ov.planId,
    planLabel: ov.planLabel,
    planSnapshot: hasSnapshot
      ? ({
          schemaVersion: '1.0',
          planId: ov.planId,
          revision: 'r1',
          label: ov.planLabel,
          scope: 'platform_universal',
          planKind: 'monthly_pool',
          resetPolicy: 'monthly_cycle',
          tierOrder: ov.tierOrder ?? 0,
          priceFen: null,
          priceCredits: 0,
          poolPoints: 0,
          monthlyTokens: 0,
          workerPoolCapPoints: null,
          windowSeconds: null,
          windowCapPoints: null,
          carryOverUnusedOnRenew: false,
          walletOverflow: true,
          allowedApps: '*',
          dailyCapByApp: {},
          appBurnMultiplier: {},
          entitlements: ov.entitlementsSnapshot!,
          laneQuotaPolicy: null,
          capturedAt: new Date().toISOString(),
        } satisfies PlanSnapshot)
      : null,
  }
}

export async function findActivePlanRecord(
  queryable: Pool | PoolClient,
  subject: string,
  billingAccountIdOverride?: string | null,
): Promise<ActivePlanRecord | null> {
  let billingAccountId: string | null = null

  if (billingAccountIdOverride) {
    const verifiedOverride = await queryable.query(
      `SELECT a.id
       FROM billing_accounts a
       LEFT JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $2
       WHERE a.id = $1
         AND (
           (a.type = 'personal' AND a.wallet_subject = $2)
           OR (a.type = 'organization' AND m.status = 'active')
         )
       LIMIT 1`,
      [billingAccountIdOverride, subject],
    )
    if (verifiedOverride.rows[0]?.id) {
      billingAccountId = String(verifiedOverride.rows[0].id)
    }
  }

  if (!billingAccountId) {
    const ctxRes = await queryable.query(
      `SELECT a.id
       FROM user_billing_context u
       INNER JOIN billing_accounts a ON a.id = u.active_billing_account_id
       LEFT JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $1
       WHERE u.subject = $1
         AND (
           (a.type = 'personal' AND a.wallet_subject = $1)
           OR (a.type = 'organization' AND m.status = 'active')
         )
       LIMIT 1`,
      [subject],
    )
    if (ctxRes.rows[0]?.id) {
      billingAccountId = String(ctxRes.rows[0].id)
    } else {
      const personalRes = await queryable.query(
        `SELECT id FROM billing_accounts
         WHERE type = 'personal' AND (wallet_subject = $1 OR store_account_id = $1)
         ORDER BY CASE WHEN wallet_subject = $1 THEN 0 ELSE 1 END
         LIMIT 1`,
        [subject],
      )
      if (personalRes.rows[0]?.id) {
        billingAccountId = String(personalRes.rows[0].id)
      }
    }
  }
  if (!billingAccountId) return null

  // Prefer non-trial paid plans over trial plans when multiple active pools coexist;
  // also tolerate older schemas that do not yet have plan_snapshot / plan_kind columns.
  try {
    const subRes = await queryable.query(
      `SELECT plan_id, plan_label, plan_snapshot
       FROM billing_subscriptions
       WHERE billing_account_id = $1
         AND status = 'active'
         AND period_end > NOW()
       ORDER BY
         CASE
           WHEN COALESCE(plan_kind, 'monthly_pool') IN ('trial_welcome', 'referral_trial') THEN 2
           WHEN COALESCE(plan_kind, 'monthly_pool') = 'project_pack' THEN 1
           ELSE 0
         END ASC,
         period_end DESC
       LIMIT 1`,
      [billingAccountId],
    )
    if (!subRes.rows[0]?.plan_id) return null
    return {
      planId: String(subRes.rows[0].plan_id),
      planLabel: String(subRes.rows[0].plan_label ?? subRes.rows[0].plan_id),
      planSnapshot: parseStoredPlanSnapshot(subRes.rows[0].plan_snapshot),
    }
  } catch {
    const fallbackRes = await queryable.query(
      `SELECT plan_id, plan_label
       FROM billing_subscriptions
       WHERE billing_account_id = $1
         AND status = 'active'
         AND period_end > NOW()
       ORDER BY period_end DESC
       LIMIT 1`,
      [billingAccountId],
    )
    if (!fallbackRes.rows[0]?.plan_id) return null
    return {
      planId: String(fallbackRes.rows[0].plan_id),
      planLabel: String(fallbackRes.rows[0].plan_label ?? fallbackRes.rows[0].plan_id),
      planSnapshot: null,
    }
  }
}

export async function findTenantOperatorMaxActiveProjects(
  queryable: Pool | PoolClient,
  subject: string,
): Promise<number | null> {
  try {
    const ovRes = await queryable.query(
      `SELECT max_active_projects FROM tenant_operator_overrides WHERE subject = $1`,
      [subject],
    )
    const rawMax = ovRes.rows[0]?.max_active_projects
    if (rawMax === null || rawMax === undefined) return null
    const parsedMax = Number(rawMax)
    return Number.isInteger(parsedMax) && parsedMax >= 0 ? parsedMax : null
  } catch {
    // Fail-open on minimal mock queryables without tenant_operator_overrides
    return null
  }
}

export interface EffectivePlansResolutionInput {
  upgradePlans: NormalizedMonthlyPlan[]
  effectivePlansForResolve: Array<{
    id: string
    label: string
    priceCredits: number
    tierOrder?: number
    entitlements: EntitlementMap
  }>
  recomputeUpgradePathsAgainstVisible: boolean
}

/**
 * Assemble plans for entitlement resolution:
 * - Always honor buy-time `plan_snapshot.entitlements` when present.
 * - When the subscriber's active plan is hidden/grandfathered (`visibleOnPricingPage === false`)
 *   without a stored snapshot, include that plan from the full catalog so paid entitlements are
 *   never silently stripped, while strictly recomputing upgrade paths against visible plans only.
 */
export function selectEffectivePlansForResolution(
  allPlans: readonly NormalizedMonthlyPlan[],
  activePlanRec: ActivePlanRecord | null,
): EffectivePlansResolutionInput {
  const upgradePlans = allPlans.filter((p) => p.visibleOnPricingPage !== false)
  const snapshotEnt = activePlanRec?.planSnapshot?.entitlements
  const hasSnapshotEnt = Boolean(snapshotEnt && Object.keys(snapshotEnt).length > 0)

  if (hasSnapshotEnt && activePlanRec) {
    return {
      upgradePlans,
      effectivePlansForResolve: [
        ...upgradePlans.filter((p) => p.id !== activePlanRec.planId),
        {
          id: activePlanRec.planId,
          label: activePlanRec.planSnapshot?.label ?? activePlanRec.planLabel,
          priceCredits: activePlanRec.planSnapshot?.priceCredits ?? 0,
          tierOrder: activePlanRec.planSnapshot?.tierOrder ?? 0,
          entitlements: cloneMap(snapshotEnt!),
        },
      ],
      recomputeUpgradePathsAgainstVisible: true,
    }
  }

  const matchedHiddenCatalogPlan = activePlanRec
    ? allPlans.find((p) => p.id === activePlanRec.planId && p.visibleOnPricingPage === false) ?? null
    : null

  if (matchedHiddenCatalogPlan) {
    return {
      upgradePlans,
      effectivePlansForResolve: [...upgradePlans, matchedHiddenCatalogPlan],
      recomputeUpgradePathsAgainstVisible: true,
    }
  }

  return {
    upgradePlans,
    effectivePlansForResolve: upgradePlans,
    recomputeUpgradePathsAgainstVisible: false,
  }
}
