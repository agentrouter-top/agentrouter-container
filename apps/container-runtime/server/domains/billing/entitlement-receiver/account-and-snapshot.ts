// Account resolution, PlanSnapshot building, and idempotent replay response helpers.
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  DEFAULT_ROLLING_WINDOW_SECONDS,
  EntitlementMapSchema,
  PlanCatalogEntrySchema,
  PlanLaneQuotaPolicyPatchSchema,
  type EntitlementMap,
  type PlanCatalogEntry,
  type PlanLaneQuotaPolicyPatch,
  type PlanSnapshot,
  type PoolResetPolicy,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../../errors.ts'
import { mapBillingAccountRow } from '../../shared/mappers.ts'
import { personalBillingAccountIdFor, type BillingAccountRow } from '../../shared/types.ts'
import { buildImmutablePlanSnapshot, computeInitialNextResetAt } from '../plan-catalog-repo.ts'
import type {
  StoreEntitlementGrantKind,
  StoreEntitlementGrantPayload,
  StoreEntitlementProcessResult,
} from './types-and-signing.ts'
export function parseStrictIsoDate(raw: string, fieldName: string): Date {
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, 'invalid_timestamp_field', `${fieldName} must be a valid ISO timestamp`)
  }
  return new Date(ms)
}

function sanitizeEntitlements(raw: Record<string, unknown> | undefined): EntitlementMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const parsed = EntitlementMapSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const clean: EntitlementMap = {}
  for (const [k, v] of Object.entries(raw)) {
    if (
      typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isInteger(v) && v >= 0) ||
      (Array.isArray(v) && v.every((item) => typeof item === 'string' && item.trim().length > 0))
    ) {
      clean[k] = Array.isArray(v) ? [...v] : v
    }
  }
  return clean
}

function sanitizeLaneQuotaPolicy(
  raw: Record<string, unknown> | null | undefined,
): PlanLaneQuotaPolicyPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = PlanLaneQuotaPolicyPatchSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function buildPlanSnapshotFromPayload(
  payload: StoreEntitlementGrantPayload,
  catalogEntry: PlanCatalogEntry | null,
  effectiveCycleDays: number,
  capturedAt: string,
): PlanSnapshot {
  const payloadEntitlements = sanitizeEntitlements(payload.entitlements)
  const mergedEntitlements: EntitlementMap = {
    ...(catalogEntry?.entitlements ?? {}),
    ...payloadEntitlements,
  }
  const laneQuotaPolicy =
    sanitizeLaneQuotaPolicy(payload.laneQuotaPolicy) ?? catalogEntry?.laneQuotaPolicy ?? null
  const winCap =
    payload.windowCapPoints !== null && payload.windowCapPoints > 0
      ? payload.windowCapPoints
      : null
  const winSecs =
    winCap !== null ? (payload.windowSeconds ?? DEFAULT_ROLLING_WINDOW_SECONDS) : null

  const entry = PlanCatalogEntrySchema.parse({
    planId: payload.offerId.slice(0, 64),
    revision: payload.revision.slice(0, 32),
    label: payload.title.slice(0, 120),
    summary: catalogEntry?.summary ?? payload.title.slice(0, 400),
    tierOrder: catalogEntry?.tierOrder ?? (payload.grantKind === 'topup_pack' ? 5 : 20),
    scope: 'app_scoped',
    planKind: payload.grantKind === 'topup_pack' ? 'project_pack' : payload.planKind,
    priceFen: catalogEntry?.priceFen ?? null,
    priceCredits: catalogEntry?.priceCredits ?? 0,
    billingCycleDays: Math.max(1, Math.min(3660, Math.floor(effectiveCycleDays))),
    resetPolicy: payload.grantKind === 'topup_pack' ? 'never' : payload.resetPolicy,
    poolPoints: payload.poolPointsTotal,
    monthlyTokens: catalogEntry?.monthlyTokens ?? 0,
    workerPoolCapPoints: payload.workerPoolCapPoints,
    windowSeconds: winSecs,
    windowCapPoints: winCap,
    carryOverUnusedOnRenew: catalogEntry?.carryOverUnusedOnRenew ?? false,
    walletOverflow: catalogEntry?.walletOverflow ?? true,
    waiveOutcomeFee: catalogEntry?.waiveOutcomeFee ?? true,
    allowImmediateUpload: catalogEntry?.allowImmediateUpload ?? true,
    allowedApps: payload.allowedApps.length > 0 ? payload.allowedApps : [payload.appId],
    dailyCapByApp: catalogEntry?.dailyCapByApp ?? {},
    appBurnMultiplier: catalogEntry?.appBurnMultiplier ?? {},
    entitlements: mergedEntitlements,
    ...(laneQuotaPolicy ? { laneQuotaPolicy } : {}),
    visibleOnPricingPage: catalogEntry?.visibleOnPricingPage ?? true,
  })
  return buildImmutablePlanSnapshot(entry, { capturedAt })
}

export function resolveInitialNextResetAtForGrant(
  resetPolicy: PoolResetPolicy,
  periodStart: Date,
  periodEnd: Date,
  payloadNextResetAt: string | null | undefined,
): Date | null {
  if (resetPolicy === 'never') return null
  if (payloadNextResetAt) {
    const ms = Date.parse(payloadNextResetAt)
    if (Number.isFinite(ms) && ms > periodStart.getTime() && ms < periodEnd.getTime()) {
      return new Date(ms)
    }
  }
  return computeInitialNextResetAt(resetPolicy, periodStart, periodEnd)
}

export async function resolveOrCreateBillingAccountForStoreTx(
  client: PoolClient,
  storeAccount: string,
): Promise<BillingAccountRow> {
  const cleanAccount = storeAccount.trim()
  const bareSubject =
    cleanAccount.startsWith('acc_') && cleanAccount.length > 4
      ? cleanAccount.slice(4)
      : cleanAccount
  const storeAccountLink = /^acc_.+$/.test(cleanAccount) ? cleanAccount : null

  // 1. Direct match by `store_account_id`
  const byStore = await client.query(
    `SELECT * FROM billing_accounts
     WHERE store_account_id = $1
     ORDER BY CASE WHEN type = 'personal' THEN 0 ELSE 1 END, created_at ASC
     LIMIT 1`,
    [cleanAccount],
  )
  if (byStore.rows[0]) {
    const locked = await client.query(`SELECT * FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
      String(byStore.rows[0].id),
    ])
    return mapBillingAccountRow(locked.rows[0]!)
  }

  // 2. Match existing personal/org billing account by `wallet_subject` or `owner_subject`
  const bySubject = await client.query(
    `SELECT * FROM billing_accounts
     WHERE wallet_subject = $1 OR wallet_subject = $2 OR owner_subject = $1 OR owner_subject = $2
     ORDER BY
       CASE WHEN type = 'personal' THEN 0 ELSE 1 END,
       CASE WHEN wallet_subject = $2 THEN 0 WHEN wallet_subject = $1 THEN 1 ELSE 2 END,
       created_at ASC
     LIMIT 1`,
    [cleanAccount, bareSubject],
  )
  if (bySubject.rows[0]) {
    const acctId = String(bySubject.rows[0].id)
    const locked = await client.query(`SELECT * FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
      acctId,
    ])
    if (storeAccountLink && !locked.rows[0]!.store_account_id) {
      await client.query(
        `UPDATE billing_accounts SET store_account_id = $2, updated_at = NOW() WHERE id = $1`,
        [acctId, storeAccountLink],
      )
      locked.rows[0]!.store_account_id = storeAccountLink
    }
    return mapBillingAccountRow(locked.rows[0]!)
  }

  // 3. Provision personal billing account (prefer matching `customer_accounts` subject if registered)
  let targetSubject = bareSubject
  let displayName: string | null = null
  try {
    const cust = await client.query(
      `SELECT subject, display_name FROM customer_accounts
       WHERE subject = $1 OR subject = $2
       ORDER BY CASE WHEN subject = $2 THEN 0 ELSE 1 END
       LIMIT 1`,
      [cleanAccount, bareSubject],
    )
    if (cust.rows[0]) {
      targetSubject = String(cust.rows[0].subject)
      displayName = cust.rows[0].display_name ? String(cust.rows[0].display_name) : null
    }
  } catch {
    // Minimal DB fixtures may omit customer_accounts
  }

  const personalId = personalBillingAccountIdFor(targetSubject)
  const accountName = displayName?.trim() ? `${displayName.trim()}（个人账户）` : '个人账户'
  await client.query(
    `INSERT INTO billing_accounts (
       id, type, name, owner_subject, wallet_subject, store_account_id, created_at, updated_at
     ) VALUES ($1, 'personal', $2, $3, $3, $4, NOW(), NOW())
     ON CONFLICT (wallet_subject) DO UPDATE
     SET store_account_id = COALESCE(billing_accounts.store_account_id, EXCLUDED.store_account_id),
         updated_at = NOW()`,
    [personalId, accountName, targetSubject, storeAccountLink],
  )
  const { rows: acctRows } = await client.query(
    `SELECT * FROM billing_accounts WHERE wallet_subject = $1 FOR UPDATE`,
    [targetSubject],
  )
  const account = mapBillingAccountRow(acctRows[0]!)
  await client.query(
    `INSERT INTO billing_account_members (
       billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
     ) VALUES ($1, $2, $3, 'owner', NULL, 'active', NOW(), NOW())
     ON CONFLICT (billing_account_id, subject) DO NOTHING`,
    [account.id, targetSubject, displayName],
  )
  await client.query(
    `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
     VALUES ($1, 0, 0, 'CNY', 100, NOW())
     ON CONFLICT (subject) DO NOTHING`,
    [targetSubject],
  )
  return account
}

export function buildReplayResultFromDeliveryRow(
  row: Record<string, unknown>,
  source: 'webhook' | 'reconcile',
): StoreEntitlementProcessResult {
  const saved =
    row.result_json && typeof row.result_json === 'object' && !Array.isArray(row.result_json)
      ? (row.result_json as Record<string, unknown>)
      : {}
  const payload =
    row.payload_json && typeof row.payload_json === 'object' && !Array.isArray(row.payload_json)
      ? (row.payload_json as Record<string, unknown>)
      : {}
  return {
    ok: true,
    idempotentReplay: true,
    ...(saved.staleSuperseded === true
      ? {
          staleSuperseded: true,
          supersededBySeq:
            typeof saved.supersededBySeq === 'number' && Number.isFinite(saved.supersededBySeq)
              ? saved.supersededBySeq
              : null,
        }
      : {}),
    source,
    deliveryId: String(row.id),
    storeDeliveryId: row.store_delivery_id ? String(row.store_delivery_id) : null,
    orderId: String(row.order_id),
    idempotencyKey: String(row.idempotency_key),
    appId: String(row.app_id),
    account: String(row.account),
    billingAccountId: String(row.billing_account_id),
    grantKind: String(row.grant_kind) as StoreEntitlementGrantKind,
    subscriptionId: String(saved.subscriptionId ?? row.subscription_id ?? ''),
    periodStart: String(saved.periodStart ?? payload.periodStart ?? ''),
    periodEnd: String(saved.periodEnd ?? payload.periodEnd ?? ''),
    nextResetAt:
      saved.nextResetAt !== undefined
        ? (saved.nextResetAt as string | null)
        : typeof payload.nextResetAt === 'string'
          ? payload.nextResetAt
          : null,
    poolPointsTotal: Number(saved.poolPointsTotal ?? payload.poolPointsTotal ?? 0),
    reconciledProjectIds: [],
  }
}
