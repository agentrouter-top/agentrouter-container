// Store Metered App Entitlement Webhook Receiver & Pull-Reconciliation Processor:
// - Verifies Store #397 HMAC-SHA256 webhooks (`X-Store-Signature-256`, `X-Store-Timestamp`,
//   `X-Store-Idempotency-Key`, canonical `${timestamp}.${idempotencyKey}.${rawBody}`, +/-300s skew,
//   constant-time `timingSafeEqual`, fail-closed 503 when `STORE_ENTITLEMENT_WEBHOOK_SECRET` unset).
// - Persists durable idempotency ledger (`store_entitlement_deliveries`, `UNIQUE (idempotency_key)`)
//   in the EXACT same DB transaction as `billing_subscriptions` mutations -> zero double-crediting.
// - Handles `subscription_grant` (28d 4x7d weekly pool), `subscription_extend` (seamless active
//   period extension preserving mid-cycle usage & weekly progress), and `topup_pack` (coexisting
//   90d non-resetting top-up pool).
// - Exposes `reconcileStoreEntitlementOrder(orderId, deps)` for missed-webhook pull recovery via
//   `GET /api/agentrouter/v1/metered-apps/:appId/entitlement-deliveries/:orderId`.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  DEFAULT_ROLLING_WINDOW_SECONDS,
  EntitlementMapSchema,
  PlanCatalogEntrySchema,
  PlanKindSchema,
  PlanLaneQuotaPolicyPatchSchema,
  PlanSnapshotSchema,
  PoolResetPolicySchema,
  type EntitlementMap,
  type PlanCatalogEntry,
  type PlanLaneQuotaPolicyPatch,
  type PlanSnapshot,
  type PoolResetPolicy,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapBillingAccountRow, toIso, toIsoOrNull } from '../shared/mappers.ts'
import { personalBillingAccountIdFor, type BillingAccountRow } from '../shared/types.ts'
import {
  buildImmutablePlanSnapshot,
  computeInitialNextResetAt,
  parseStoredPlanSnapshot,
  resetCycleSecondsForPolicy,
} from './plan-catalog-repo.ts'
import {
  PlatformStoreClient,
  type StoreEntitlementDeliveryResponse,
} from './platform-store-client.ts'
import { clearFrozenUnpaidTrialsOnPaidFundingTx } from './trial-grants-repo.ts'
import { ensureUnifiedPlanSchema } from './unified-plan-schemas.ts'

export const STORE_ENTITLEMENT_SCHEMA_VERSION = '1.0' as const
export const STORE_ENTITLEMENT_EVENT_TYPE = 'metered_app.entitlement.granted.v1' as const
export const DEFAULT_STORE_ENTITLEMENT_MAX_SKEW_SECONDS = 300 as const

export const STORE_HEADER_APP_ID = 'x-store-app-id' as const
export const STORE_HEADER_DELIVERY_ID = 'x-store-delivery-id' as const
export const STORE_HEADER_IDEMPOTENCY_KEY = 'x-store-idempotency-key' as const
export const STORE_HEADER_TIMESTAMP = 'x-store-timestamp' as const
export const STORE_HEADER_SIGNATURE_256 = 'x-store-signature-256' as const

export const StoreEntitlementGrantKindSchema = z.enum([
  'subscription_grant',
  'subscription_extend',
  'topup_pack',
])
export type StoreEntitlementGrantKind = z.infer<typeof StoreEntitlementGrantKindSchema>

const EntitlementCycleWindowSchema = z.object({
  index: z.number().int().positive(),
  startAt: z.string().trim().min(1),
  endAt: z.string().trim().min(1),
  isFinalWindow: z.boolean(),
})

const EntitlementResetScheduleSchema = z.object({
  periodStart: z.string().trim().min(1),
  periodEnd: z.string().trim().min(1),
  cycleDays: z.number().int().positive(),
  resetPolicy: PoolResetPolicySchema,
  windowCount: z.number().int().positive(),
  windows: z.array(EntitlementCycleWindowSchema),
  resetTimestamps: z.array(z.string().trim().min(1)),
})

export const StoreEntitlementGrantPayloadSchema = z.object({
  schemaVersion: z.literal(STORE_ENTITLEMENT_SCHEMA_VERSION),
  eventType: z.literal(STORE_ENTITLEMENT_EVENT_TYPE),
  idempotencyKey: z.string().trim().min(1).max(256),
  orderId: z.string().trim().min(1).max(256),
  paymentId: z.string().trim().min(1).max(256).nullable().optional().default(null),
  appId: z.string().trim().min(1).max(128),
  allowedApps: z.array(z.string().trim().min(1).max(128)).optional().default([]),
  account: z.string().trim().min(1).max(256),
  subscriptionSeq: z.number().int().nonnegative(),
  grantKind: StoreEntitlementGrantKindSchema,
  extendedFromSubscriptionSeq: z.number().int().nonnegative().nullable().optional().default(null),
  previousPeriodEnd: z.string().trim().min(1).nullable().optional().default(null),
  offerId: z.string().trim().min(1).max(128),
  revision: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(256),
  planKind: PlanKindSchema,
  resetPolicy: PoolResetPolicySchema,
  poolPointsTotal: z.number().int().nonnegative(),
  workerPoolCapPoints: z.number().int().nonnegative().nullable().optional().default(null),
  windowSeconds: z.number().int().positive().nullable().optional().default(null),
  windowCapPoints: z.number().int().nonnegative().nullable().optional().default(null),
  cycleDays: z.number().int().positive(),
  periodStart: z.string().trim().min(1),
  periodEnd: z.string().trim().min(1),
  nextResetAt: z.string().trim().min(1).nullable().optional().default(null),
  resetSchedule: EntitlementResetScheduleSchema.optional(),
  entitlements: z.record(z.string(), z.unknown()).optional().default({}),
  laneQuotaPolicy: z.record(z.string(), z.unknown()).nullable().optional().default(null),
  issuedAt: z.string().trim().min(1),
})
export type StoreEntitlementGrantPayload = z.infer<typeof StoreEntitlementGrantPayloadSchema>

export interface StoreEntitlementWebhookConfig {
  webhookSecret: string | null
  maxSkewSeconds: number
  appId: string
  enforceAppId: boolean
}

export function resolveStoreEntitlementWebhookConfig(
  env: Record<string, string | undefined> = process.env,
  fallbackAppId = 'default',
): StoreEntitlementWebhookConfig {
  const webhookSecret = env.STORE_ENTITLEMENT_WEBHOOK_SECRET?.trim() || null
  const rawSkew = env.STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS?.trim()
  let maxSkewSeconds: number = DEFAULT_STORE_ENTITLEMENT_MAX_SKEW_SECONDS
  if (rawSkew) {
    const parsed = Number(rawSkew)
    if (Number.isInteger(parsed) && parsed >= 10 && parsed <= 86_400) {
      maxSkewSeconds = parsed
    }
  }
  const explicitAppId = env.STORE_BILLING_APP_ID?.trim() || ''
  return {
    webhookSecret,
    maxSkewSeconds,
    appId: explicitAppId || fallbackAppId.trim() || 'default',
    enforceAppId: Boolean(explicitAppId),
  }
}

// ---- Exact Store #397 HMAC-SHA256 Signing & Replay-Safe Verification -----------------------------------

export function buildStoreEntitlementSigningString(
  timestamp: string,
  idempotencyKey: string,
  rawBody: string,
): string {
  return `${timestamp}.${idempotencyKey}.${rawBody}`
}

export function signStoreEntitlementWebhook(input: {
  rawBody: string
  timestamp: number | string
  idempotencyKey: string
  secret: string
}): { timestamp: string; signature: string } {
  const ts = String(
    typeof input.timestamp === 'number' ? Math.floor(input.timestamp) : input.timestamp.trim(),
  )
  const canonical = buildStoreEntitlementSigningString(ts, input.idempotencyKey, input.rawBody)
  const digest = createHmac('sha256', input.secret).update(canonical, 'utf8').digest('hex')
  return { timestamp: ts, signature: `sha256=${digest}` }
}

export type StoreEntitlementVerifyResult =
  | { ok: true; timestampSec: number }
  | {
      ok: false
      reason:
        | 'missing_headers'
        | 'invalid_timestamp'
        | 'timestamp_out_of_range'
        | 'invalid_signature_format'
        | 'signature_mismatch'
    }

export function verifyStoreEntitlementWebhookSignature(input: {
  rawBody: string
  timestamp: string | undefined | null
  idempotencyKey: string | undefined | null
  signature: string | undefined | null
  secret: string
  now?: Date
  maxSkewSeconds?: number
}): StoreEntitlementVerifyResult {
  const tsRaw = (input.timestamp ?? '').trim()
  const key = (input.idempotencyKey ?? '').trim()
  const sig = (input.signature ?? '').trim()
  if (!tsRaw || !key || !sig || !input.secret) {
    return { ok: false, reason: 'missing_headers' }
  }
  if (!/^\d{9,12}$/.test(tsRaw)) {
    return { ok: false, reason: 'invalid_timestamp' }
  }
  const timestampSec = Number(tsRaw)
  const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000)
  const maxSkew = Math.max(
    0,
    Math.floor(input.maxSkewSeconds ?? DEFAULT_STORE_ENTITLEMENT_MAX_SKEW_SECONDS),
  )
  if (Math.abs(nowSec - timestampSec) > maxSkew) {
    return { ok: false, reason: 'timestamp_out_of_range' }
  }
  if (!/^sha256=[0-9a-f]{64}$/i.test(sig)) {
    return { ok: false, reason: 'invalid_signature_format' }
  }
  const expected = signStoreEntitlementWebhook({
    rawBody: input.rawBody,
    timestamp: tsRaw,
    idempotencyKey: key,
    secret: input.secret,
  }).signature

  const actualBuf = Buffer.from(sig.slice(7).toLowerCase(), 'hex')
  const expectedBuf = Buffer.from(expected.slice(7), 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'signature_mismatch' }
  }
  return { ok: true, timestampSec }
}

// ---- Result Types --------------------------------------------------------------------------------------

export interface StoreEntitlementProcessResult {
  ok: true
  idempotentReplay: boolean
  source: 'webhook' | 'reconcile'
  deliveryId: string
  storeDeliveryId: string | null
  orderId: string
  idempotencyKey: string
  appId: string
  account: string
  billingAccountId: string
  grantKind: StoreEntitlementGrantKind
  subscriptionId: string
  periodStart: string
  periodEnd: string
  nextResetAt: string | null
  poolPointsTotal: number
  reconciledProjectIds: string[]
}

export interface StoreEntitlementReconcileResult extends StoreEntitlementProcessResult {
  storeDeliveryStatus: StoreEntitlementDeliveryResponse['status']
}

// ---- Helpers: Parsing, Account Resolution & Immutable PlanSnapshot Builder -----------------------------

function parseStrictIsoDate(raw: string, fieldName: string): Date {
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

function buildPlanSnapshotFromPayload(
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

function resolveInitialNextResetAtForGrant(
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

async function resolveOrCreateBillingAccountForStoreTx(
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

function buildReplayResultFromDeliveryRow(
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

async function insertNewSubscriptionTx(
  client: PoolClient,
  input: {
    billingAccount: BillingAccountRow
    payload: StoreEntitlementGrantPayload
    catalogEntry: PlanCatalogEntry | null
    periodStart: Date
    periodEnd: Date
    now: Date
  },
): Promise<{
  subscriptionId: string
  periodStart: string
  periodEnd: string
  nextResetAt: string | null
  poolPointsTotal: number
}> {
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
  const legacyTokensTotal = Math.max(
    1,
    catalogEntry?.monthlyTokens && catalogEntry.monthlyTokens > 0
      ? catalogEntry.monthlyTokens
      : payload.poolPointsTotal > 0
        ? payload.poolPointsTotal * 100
        : 100_000,
  )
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

async function applySubscriptionExtendTx(
  client: PoolClient,
  input: {
    billingAccount: BillingAccountRow
    payload: StoreEntitlementGrantPayload
    catalogEntry: PlanCatalogEntry | null
    periodStart: Date
    periodEnd: Date
    now: Date
  },
): Promise<{
  subscriptionId: string
  periodStart: string
  periodEnd: string
  nextResetAt: string | null
  poolPointsTotal: number
}> {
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

// ---- Core Atomic Idempotent Processor ------------------------------------------------------------------

export interface ApplyStoreEntitlementGrantInput {
  pool: Pool
  payload: StoreEntitlementGrantPayload
  storeDeliveryId?: string | null
  source: 'webhook' | 'reconcile'
  catalogEntries?: readonly PlanCatalogEntry[]
  now?: Date
  invalidateStoreAccountCache?: (account: string) => void
  reconcileBillingAccount?: (
    billingAccountId: string,
  ) => Promise<Array<{ projectId: string; unblocked: boolean }>>
  emitBusinessMutation?: () => void
}

export async function applyStoreEntitlementGrant(
  input: ApplyStoreEntitlementGrantInput,
): Promise<StoreEntitlementProcessResult> {
  const { pool, payload, source } = input
  const now = input.now ?? new Date()
  const periodStart = parseStrictIsoDate(payload.periodStart, 'periodStart')
  const periodEnd = parseStrictIsoDate(payload.periodEnd, 'periodEnd')
  if (periodEnd.getTime() <= periodStart.getTime()) {
    throw new HttpError(400, 'invalid_period', 'periodEnd must be strictly after periodStart')
  }

  await ensureUnifiedPlanSchema(pool)

  const catalogEntry =
    input.catalogEntries?.find((c) => c.planId === payload.offerId) ?? null
  const storeDeliveryId = input.storeDeliveryId?.trim() || null

  let txOutcome: StoreEntitlementProcessResult
  try {
    txOutcome = await withTransaction(pool, async (client) => {
      // Fast-path replay check before taking account write locks
      const existingFast = await client.query(
        `SELECT * FROM store_entitlement_deliveries WHERE idempotency_key = $1 LIMIT 1`,
        [payload.idempotencyKey],
      )
      if (existingFast.rows[0]) {
        return buildReplayResultFromDeliveryRow(existingFast.rows[0], source)
      }

      // Resolve & lock target billing account (serializes concurrent deliveries for this account)
      const billingAccount = await resolveOrCreateBillingAccountForStoreTx(client, payload.account)

      // Claim durable idempotency key atomically inside the SAME transaction as the entitlement mutation
      const deliveryId = `sed_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const claimRes = await client.query(
        `INSERT INTO store_entitlement_deliveries (
           id, idempotency_key, order_id, app_id, store_delivery_id,
           account, billing_account_id, grant_kind, offer_id, revision,
           subscription_seq, source, payload_json, result_json, processed_at, created_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13::jsonb, '{}'::jsonb, NOW(), NOW()
         )
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [
          deliveryId,
          payload.idempotencyKey,
          payload.orderId,
          payload.appId,
          storeDeliveryId,
          payload.account,
          billingAccount.id,
          payload.grantKind,
          payload.offerId,
          payload.revision,
          payload.subscriptionSeq,
          source,
          JSON.stringify(payload),
        ],
      )

      if (claimRes.rows.length === 0) {
        const winner = await client.query(
          `SELECT * FROM store_entitlement_deliveries WHERE idempotency_key = $1 LIMIT 1`,
          [payload.idempotencyKey],
        )
        if (winner.rows[0]) {
          return buildReplayResultFromDeliveryRow(winner.rows[0], source)
        }
        throw new HttpError(
          409,
          'idempotency_conflict',
          `Concurrent entitlement delivery conflict for ${payload.idempotencyKey}`,
        )
      }

      // Paid Store funding clears any frozen unpaid trial restrictions
      await clearFrozenUnpaidTrialsOnPaidFundingTx(
        client,
        billingAccount.ownerSubject,
        billingAccount.id,
      )

      let applied: {
        subscriptionId: string
        periodStart: string
        periodEnd: string
        nextResetAt: string | null
        poolPointsTotal: number
      }

      if (payload.grantKind === 'subscription_grant') {
        // Cancel prior active recurring/trial subscriptions while preserving any coexisting 90d `project_pack` pools
        await client.query(
          `UPDATE billing_subscriptions
           SET status = 'cancelled', updated_at = NOW()
           WHERE billing_account_id = $1
             AND status = 'active'
             AND COALESCE(plan_kind, 'monthly_pool') <> 'project_pack'`,
          [billingAccount.id],
        )
        applied = await insertNewSubscriptionTx(client, {
          billingAccount,
          payload,
          catalogEntry,
          periodStart,
          periodEnd,
          now,
        })
      } else if (payload.grantKind === 'subscription_extend') {
        applied = await applySubscriptionExtendTx(client, {
          billingAccount,
          payload,
          catalogEntry,
          periodStart,
          periodEnd,
          now,
        })
      } else {
        // `topup_pack`: additive 90d non-resetting `project_pack` coexisting with active weekly/monthly pool
        applied = await insertNewSubscriptionTx(client, {
          billingAccount,
          payload,
          catalogEntry,
          periodStart,
          periodEnd,
          now,
        })
      }

      const resultSnapshot = {
        subscriptionId: applied.subscriptionId,
        periodStart: applied.periodStart,
        periodEnd: applied.periodEnd,
        nextResetAt: applied.nextResetAt,
        poolPointsTotal: applied.poolPointsTotal,
      }
      await client.query(
        `UPDATE store_entitlement_deliveries
         SET subscription_id = $2,
             result_json = $3::jsonb
         WHERE id = $1`,
        [deliveryId, applied.subscriptionId, JSON.stringify(resultSnapshot)],
      )

      return {
        ok: true as const,
        idempotentReplay: false,
        source,
        deliveryId,
        storeDeliveryId,
        orderId: payload.orderId,
        idempotencyKey: payload.idempotencyKey,
        appId: payload.appId,
        account: payload.account,
        billingAccountId: billingAccount.id,
        grantKind: payload.grantKind,
        subscriptionId: applied.subscriptionId,
        periodStart: applied.periodStart,
        periodEnd: applied.periodEnd,
        nextResetAt: applied.nextResetAt,
        poolPointsTotal: applied.poolPointsTotal,
        reconciledProjectIds: [],
      }
    })
  } catch (err) {
    // Belt-and-suspenders recovery for concurrent unique-key races across pooled connections
    if ((err as { code?: string })?.code === '23505') {
      const existing = await pool.query(
        `SELECT * FROM store_entitlement_deliveries WHERE idempotency_key = $1 LIMIT 1`,
        [payload.idempotencyKey],
      )
      if (existing.rows[0]) {
        return buildReplayResultFromDeliveryRow(existing.rows[0], source)
      }
    }
    throw err
  }

  if (!txOutcome.idempotentReplay) {
    input.invalidateStoreAccountCache?.(payload.account)
    if (input.reconcileBillingAccount) {
      const reconciled = await input.reconcileBillingAccount(txOutcome.billingAccountId)
      txOutcome.reconciledProjectIds = reconciled.map((item) => item.projectId)
    }
    input.emitBusinessMutation?.()
  }

  return txOutcome
}

// ---- Signed HTTP Webhook Entrypoint --------------------------------------------------------------------

export interface HandleStoreEntitlementWebhookInput {
  rawBody: string
  signatureHeader: string | undefined
  timestampHeader: string | undefined
  idempotencyKeyHeader: string | undefined
  appIdHeader?: string | undefined
  deliveryIdHeader?: string | undefined
  webhookSecret: string | null | undefined
  expectedAppId?: string | null
  enforceAppId?: boolean
  maxSkewSeconds?: number
  now?: Date
  pool: Pool
  catalogEntries?: readonly PlanCatalogEntry[]
  invalidateStoreAccountCache?: (account: string) => void
  reconcileBillingAccount?: (
    billingAccountId: string,
  ) => Promise<Array<{ projectId: string; unblocked: boolean }>>
  emitBusinessMutation?: () => void
}

export async function handleStoreEntitlementWebhook(
  input: HandleStoreEntitlementWebhookInput,
): Promise<StoreEntitlementProcessResult> {
  const secret = input.webhookSecret?.trim()
  if (!secret) {
    throw new HttpError(
      503,
      'store_entitlement_webhook_not_configured',
      'STORE_ENTITLEMENT_WEBHOOK_SECRET is not configured',
    )
  }

  const verify = verifyStoreEntitlementWebhookSignature({
    rawBody: input.rawBody,
    timestamp: input.timestampHeader,
    idempotencyKey: input.idempotencyKeyHeader,
    signature: input.signatureHeader,
    secret,
    now: input.now,
    maxSkewSeconds: input.maxSkewSeconds ?? DEFAULT_STORE_ENTITLEMENT_MAX_SKEW_SECONDS,
  })
  if (!verify.ok) {
    throw new HttpError(
      401,
      `store_webhook_${verify.reason}`,
      `Store entitlement webhook authentication failed (${verify.reason})`,
    )
  }

  let parsedJson: unknown
  try {
    parsedJson = input.rawBody.length > 0 ? JSON.parse(input.rawBody) : {}
  } catch {
    throw new HttpError(400, 'invalid_json', 'Store entitlement webhook body must be valid JSON')
  }

  const parsed = StoreEntitlementGrantPayloadSchema.safeParse(parsedJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    throw new HttpError(
      400,
      'invalid_entitlement_payload',
      `Invalid Store entitlement payload: ${where}${issue?.message ?? 'schema validation failed'}`,
    )
  }
  const payload = parsed.data

  const headerKey = (input.idempotencyKeyHeader ?? '').trim()
  if (payload.idempotencyKey !== headerKey) {
    throw new HttpError(
      400,
      'idempotency_key_mismatch',
      'X-Store-Idempotency-Key header does not match payload.idempotencyKey',
    )
  }

  const headerAppId = (input.appIdHeader ?? '').trim()
  if (headerAppId && headerAppId !== payload.appId) {
    throw new HttpError(
      400,
      'app_id_mismatch',
      'X-Store-App-Id header does not match payload.appId',
    )
  }

  if (input.enforceAppId && input.expectedAppId?.trim() && payload.appId !== input.expectedAppId.trim()) {
    throw new HttpError(
      403,
      'unexpected_app_id',
      `Entitlement payload appId "${payload.appId}" does not match configured appId`,
    )
  }

  return applyStoreEntitlementGrant({
    pool: input.pool,
    payload,
    storeDeliveryId: input.deliveryIdHeader?.trim() || null,
    source: 'webhook',
    catalogEntries: input.catalogEntries,
    now: input.now,
    invalidateStoreAccountCache: input.invalidateStoreAccountCache,
    reconcileBillingAccount: input.reconcileBillingAccount,
    emitBusinessMutation: input.emitBusinessMutation,
  })
}

// ---- Pull Reconciliation Helper (Missed-Webhook Recovery) ----------------------------------------------

export interface ReconcileStoreEntitlementOrderDeps {
  pool: Pool
  storeClient?: PlatformStoreClient | null
  storeBaseUrl?: string | null
  appId?: string | null
  appSecret?: string | null
  fetchImpl?: typeof fetch
  timeoutMs?: number
  requestId?: string
  catalogEntries?: readonly PlanCatalogEntry[]
  now?: Date
  invalidateStoreAccountCache?: (account: string) => void
  reconcileBillingAccount?: (
    billingAccountId: string,
  ) => Promise<Array<{ projectId: string; unblocked: boolean }>>
  emitBusinessMutation?: () => void
}

export async function reconcileStoreEntitlementOrder(
  orderId: string,
  deps: ReconcileStoreEntitlementOrderDeps,
): Promise<StoreEntitlementReconcileResult> {
  const cleanOrderId = orderId.trim()
  if (!cleanOrderId || cleanOrderId.length > 128) {
    throw new HttpError(400, 'invalid_order_id', 'orderId is required')
  }

  let client = deps.storeClient ?? null
  if (!client) {
    const baseUrl = deps.storeBaseUrl?.trim()
    const appId = deps.appId?.trim()
    const appSecret = deps.appSecret?.trim()
    if (!baseUrl || !appId || !appSecret) {
      throw new HttpError(
        503,
        'store_reconcile_not_configured',
        'Store billing client credentials (STORE_BILLING_BASE_URL, STORE_BILLING_APP_ID, STORE_BILLING_APP_SECRET) are not configured',
      )
    }
    client = new PlatformStoreClient({
      baseUrl,
      appId,
      appSecret,
      fetchImpl: deps.fetchImpl,
      snapshotTimeoutMs: deps.timeoutMs,
    })
  }

  const delivery = await client.getEntitlementDelivery(cleanOrderId, {
    timeoutMs: deps.timeoutMs,
    requestId: deps.requestId,
  })
  if (!delivery) {
    throw new HttpError(
      404,
      'store_entitlement_delivery_not_found',
      `Store entitlement delivery not found for orderId: ${cleanOrderId}`,
    )
  }

  const parsed = StoreEntitlementGrantPayloadSchema.safeParse(delivery.payload)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    throw new HttpError(
      502,
      'invalid_store_delivery_payload',
      `Store returned invalid entitlement delivery payload: ${where}${issue?.message ?? 'schema mismatch'}`,
    )
  }

  const applied = await applyStoreEntitlementGrant({
    pool: deps.pool,
    payload: parsed.data,
    storeDeliveryId: delivery.deliveryId,
    source: 'reconcile',
    catalogEntries: deps.catalogEntries,
    now: deps.now,
    invalidateStoreAccountCache: deps.invalidateStoreAccountCache,
    reconcileBillingAccount: deps.reconcileBillingAccount,
    emitBusinessMutation: deps.emitBusinessMutation,
  })

  return {
    ...applied,
    storeDeliveryStatus: delivery.status,
  }
}
