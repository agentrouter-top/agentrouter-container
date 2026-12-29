// HTTP webhook handler and pull-reconciliation runner for Store metered-app entitlements.
import type { Pool } from 'pg'
import type { PlanCatalogEntry } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../../errors.ts'
import { PlatformStoreClient } from '../platform-store-client.ts'
import { applyStoreEntitlementGrant } from './apply-grant.ts'
import {
  DEFAULT_STORE_ENTITLEMENT_MAX_SKEW_SECONDS,
  StoreEntitlementGrantPayloadSchema,
  verifyStoreEntitlementWebhookSignature,
  type StoreEntitlementProcessResult,
  type StoreEntitlementReconcileResult,
} from './types-and-signing.ts'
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
