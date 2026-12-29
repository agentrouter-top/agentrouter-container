// Store entitlement webhook schemas, config resolution, and HMAC-SHA256 signing/verification.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { PlanKindSchema, PoolResetPolicySchema } from '@agentrouter-top/container-protocol'
import type { StoreEntitlementDeliveryResponse } from '../platform-store-client.ts'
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
  staleSuperseded?: boolean
  supersededBySeq?: number | null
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
