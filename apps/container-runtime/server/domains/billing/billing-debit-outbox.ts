// Durable Idempotent Billing Debit Outbox (`billing_debit_outbox`) + Background Retry Worker
// + Signed Store Domain Events Webhook Handler (`order.paid.v1`, `wallet.credited.v1`, etc.).
// Guarantees ZERO lost debits on Store hiccup, ZERO double charges on replay, and instant
// cache invalidation + blocked-project reconciliation on Store payment/credit events.
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { verifyWebhookSignature } from '../../signals.ts'
import { applyLaneUsageDeltas, parseUsageByLane } from './lane-quota-engine.ts'
import {
  PlatformStoreClient,
  PlatformStoreClientError,
  redactStoreSecret,
  type StoreUsageDebitRequest,
  type StoreUsageDebitResponse,
} from './platform-store-client.ts'
import { ensureUnifiedPlanSchema } from './unified-plan-schemas.ts'

export const MAX_DEBIT_OUTBOX_ATTEMPTS = 50
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 2_000
export const DEFAULT_OUTBOX_CLAIM_LEASE_MS = 30_000
export const BILLING_OUTBOX_ABANDONED_EVENT = 'billing.outbox_abandoned.v1'

export const STORE_CACHE_INVALIDATING_EVENTS = new Set<string>([
  'order.paid.v1',
  'order.fulfilled.v1',
  'wallet.credited.v1',
  'operator.wallet_adjusted.v1',
  'operator.subscription_changed.v1',
  'operator.subscription_quota_reset.v1',
])

export function computeDebitOutboxBackoffMs(attemptCount: number): number {
  const exp = Math.min(6, Math.max(0, Math.floor(attemptCount) - 1))
  return Math.min(60_000, 2_000 * Math.pow(2, exp))
}

export interface EnqueueBillingDebitInput {
  idempotencyKey: string
  appId: string
  subject: string
  storeAccountId: string
  billingAccountId: string
  projectId: string
  lane: string
  payload: StoreUsageDebitRequest
}

export async function enqueueBillingDebitTx(
  client: PoolClient,
  input: EnqueueBillingDebitInput,
): Promise<{ id: string; inserted: boolean }> {
  const outboxId = `bdo_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const res = await client.query(
    `INSERT INTO billing_debit_outbox (id, idempotency_key, app_id, subject, store_account_id, billing_account_id, project_id, lane, payload, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'pending', 0, NOW(), NOW(), NOW())
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
    [outboxId, input.idempotencyKey, input.appId, input.subject, input.storeAccountId, input.billingAccountId, input.projectId, input.lane, JSON.stringify(input.payload)],
  )
  if (res.rows[0]?.id) return { id: String(res.rows[0].id), inserted: true }
  const existing = await client.query(`SELECT id FROM billing_debit_outbox WHERE idempotency_key = $1 LIMIT 1`, [input.idempotencyKey])
  return { id: String(existing.rows[0]?.id ?? outboxId), inserted: false }
}

export interface BillingOutboxDeliveryResult {
  id: string
  outcome: 'sent' | 'retry_scheduled' | 'abandoned' | 'skipped'
  attempts: number
  receipt?: StoreUsageDebitResponse
  nextAttemptAt?: string
  error?: string
}

export interface BillingOutboxAbandonedAlert {
  eventType: typeof BILLING_OUTBOX_ABANDONED_EVENT
  outboxId: string
  idempotencyKey: string
  appId: string
  storeAccountId: string
  projectId: string
  lane: string
  attempts: number
  lastError: string
  abandonedAt: string
}

export interface BillingDebitOutboxServiceOptions {
  pool: Pool
  storeClient: PlatformStoreClient | null
  enabled: boolean
  pollIntervalMs?: number
  claimLeaseMs?: number
  maxAttempts?: number
  eventsBus?: EventEmitter
  nowMs?: () => number
  onAbandoned?: (alert: BillingOutboxAbandonedAlert) => void
  onReceiptSettled?: (input: { outboxId: string; projectId: string; storeAccountId: string; receipt: StoreUsageDebitResponse }) => void
}

export class BillingDebitOutboxService {
  private readonly pool: Pool
  private readonly storeClient: PlatformStoreClient | null
  private readonly enabled: boolean
  private readonly pollIntervalMs: number
  private readonly claimLeaseMs: number
  private readonly maxAttempts: number
  private readonly eventsBus?: EventEmitter
  private readonly nowMs: () => number
  private readonly onAbandoned?: (alert: BillingOutboxAbandonedAlert) => void
  private readonly onReceiptSettled?: BillingDebitOutboxServiceOptions['onReceiptSettled']
  private readonly inFlightIds = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false
  private activeFlushPromise: Promise<void> | null = null

  constructor(options: BillingDebitOutboxServiceOptions) {
    this.pool = options.pool
    this.storeClient = options.storeClient
    this.enabled = options.enabled && Boolean(options.storeClient)
    this.pollIntervalMs = Math.max(0, Math.floor(options.pollIntervalMs ?? DEFAULT_OUTBOX_POLL_INTERVAL_MS))
    this.claimLeaseMs = Math.max(1_000, Math.min(300_000, Math.floor(options.claimLeaseMs ?? DEFAULT_OUTBOX_CLAIM_LEASE_MS)))
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? MAX_DEBIT_OUTBOX_ATTEMPTS))
    this.eventsBus = options.eventsBus
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onAbandoned = options.onAbandoned
    this.onReceiptSettled = options.onReceiptSettled
  }

  isEnabled(): boolean { return this.enabled }

  start(): void {
    if (!this.enabled || this.timer || this.pollIntervalMs <= 0) return
    this.stopped = false
    this.timer = setInterval(() => this.nudge(), this.pollIntervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.activeFlushPromise) await this.activeFlushPromise.catch(() => {})
  }

  nudge(): void {
    if (!this.enabled || this.stopped || this.activeFlushPromise) return
    this.activeFlushPromise = this.flushPending().then(() => {}).catch(() => {}).finally(() => { this.activeFlushPromise = null })
  }

  /**
   * Atomically claims up to `batchSize` due outbox rows using `FOR UPDATE SKIP LOCKED`
   * and advances `next_attempt_at` by `claimLeaseMs` so concurrent replicas never double-pick
   * the same row while HTTP delivery is in-flight, and crashed replicas self-heal on lease expiry.
   */
  private async claimDueBatch(batchSize: number, nowIso: string): Promise<Array<Record<string, unknown>>> {
    const parsedNow = Date.parse(nowIso)
    const baseMs = Number.isFinite(parsedNow) ? parsedNow : this.nowMs()
    const leaseUntilIso = new Date(baseMs + this.claimLeaseMs).toISOString()
    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `WITH due AS (
           SELECT id
           FROM billing_debit_outbox
           WHERE status = 'pending'
             AND next_attempt_at <= $1::timestamptz
           ORDER BY next_attempt_at ASC, created_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         UPDATE billing_debit_outbox o
         SET next_attempt_at = $3::timestamptz,
             updated_at = NOW()
         FROM due
         WHERE o.id = due.id
         RETURNING o.*`,
        [nowIso, batchSize, leaseUntilIso],
      )
      return rows
    })
  }

  /**
   * Atomically claims a specific pending outbox row via `FOR UPDATE SKIP LOCKED` and bumps its
   * lease timestamp so a concurrent `flushPending` on another replica skips it.
   */
  private async claimSingleById(outboxId: string): Promise<Record<string, unknown> | null> {
    const leaseUntilIso = new Date(this.nowMs() + this.claimLeaseMs).toISOString()
    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(
        `WITH target AS (
           SELECT id
           FROM billing_debit_outbox
           WHERE id = $1 AND status = 'pending'
           FOR UPDATE SKIP LOCKED
         )
         UPDATE billing_debit_outbox o
         SET next_attempt_at = GREATEST(o.next_attempt_at, $2::timestamptz),
             updated_at = NOW()
         FROM target
         WHERE o.id = target.id
         RETURNING o.*`,
        [outboxId, leaseUntilIso],
      )
      return rows[0] ?? null
    })
  }

  private async deliverClaimedRow(
    row: Record<string, unknown>,
    options: { timeoutMs?: number } = {},
  ): Promise<BillingOutboxDeliveryResult> {
    const outboxId = String(row.id)
    if (!this.enabled || !this.storeClient || this.inFlightIds.has(outboxId)) {
      return { id: outboxId, outcome: 'skipped', attempts: Number(row.attempts ?? 0) }
    }
    this.inFlightIds.add(outboxId)
    try {
      if (row.status !== 'pending') {
        return { id: outboxId, outcome: 'skipped', attempts: Number(row.attempts ?? 0) }
      }
      const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as StoreUsageDebitRequest
      const prevAttempts = Number(row.attempts ?? 0)
      const projectId = String(row.project_id)
      const lane = String(row.lane || payload.lane || 'worker')
      const storeAccountId = String(row.store_account_id)

      try {
        const receipt = await this.storeClient.debitUsage(payload, { timeoutMs: options.timeoutMs })
        const transitioned = await withTransaction(this.pool, async (client) => {
          const upd = await client.query(
            `UPDATE billing_debit_outbox SET status = 'sent', attempts = attempts + 1, store_receipt_id = $2,
               response_json = $3::jsonb, last_error = NULL, sent_at = NOW(), updated_at = NOW()
             WHERE id = $1 AND status = 'pending' RETURNING attempts`,
            [outboxId, receipt.receiptId, JSON.stringify(receipt)],
          )
          if (!upd.rows[0]) return null
          const prefix = `usage:${projectId}:`
          const rawReportKey = payload.idempotencyKey.startsWith(prefix) ? payload.idempotencyKey.slice(prefix.length) : payload.idempotencyKey
          const reportIdemKey = rawReportKey.replace(/:(?:protected|gated)$/, '')
          await client.query(`UPDATE project_usage_reports SET store_debit_receipt_id = $3 WHERE project_id = $1 AND idempotency_key = $2`, [projectId, reportIdemKey, receipt.receiptId])
          const arrearsInt = Math.max(0, Math.ceil(Number(receipt.unsettledWorkerArrearsPoints ?? 0)))
          if (arrearsInt > 0) {
            const pRes = await client.query(`SELECT usage_by_lane FROM projects WHERE id = $1 FOR UPDATE`, [projectId])
            if (pRes.rows[0]) {
              const nextByLane = applyLaneUsageDeltas(parseUsageByLane(pRes.rows[0].usage_by_lane), { [lane]: { arrearsDelta: arrearsInt } })
              await client.query(
                `UPDATE projects SET worker_arrears_credits = worker_arrears_credits + $2,
                   overage_credits_charged = GREATEST(0, overage_credits_charged - $2),
                   worker_quota_paused_at = COALESCE(worker_quota_paused_at, NOW()), usage_by_lane = $3::jsonb, updated_at = NOW()
                 WHERE id = $1`,
                [projectId, arrearsInt, JSON.stringify(nextByLane)],
              )
            }
          }
          return Number(upd.rows[0].attempts)
        })
        if (!receipt.snapshot) this.storeClient.invalidateAccount(storeAccountId)
        if (transitioned !== null) {
          this.onReceiptSettled?.({ outboxId, projectId, storeAccountId, receipt })
          return { id: outboxId, outcome: 'sent', attempts: transitioned, receipt }
        }
        return { id: outboxId, outcome: 'skipped', attempts: prevAttempts, receipt }
      } catch (err) {
        const safeErr = redactStoreSecret(err instanceof Error ? err.message : String(err), null)
        const nextAttempts = prevAttempts + 1
        const isTerminal = err instanceof PlatformStoreClientError && !err.retryable && (err.status === 400 || err.status === 409)
        if (isTerminal || nextAttempts >= this.maxAttempts) {
          const abandonedAt = new Date(this.nowMs()).toISOString()
          await this.pool.query(
            `UPDATE billing_debit_outbox SET status = 'abandoned', attempts = $2, last_error = $3, updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
            [outboxId, nextAttempts, safeErr],
          )
          const alert: BillingOutboxAbandonedAlert = {
            eventType: BILLING_OUTBOX_ABANDONED_EVENT, outboxId, idempotencyKey: String(row.idempotency_key),
            appId: String(row.app_id), storeAccountId, projectId, lane, attempts: nextAttempts, lastError: safeErr, abandonedAt,
          }
          this.eventsBus?.emit(BILLING_OUTBOX_ABANDONED_EVENT, alert)
          this.onAbandoned?.(alert)
          process.stderr.write(`[billing-debit-outbox] OPS_ALERT ${BILLING_OUTBOX_ABANDONED_EVENT} outboxId=${outboxId} projectId=${projectId} attempts=${nextAttempts} err=${safeErr}\n`)
          return { id: outboxId, outcome: 'abandoned', attempts: nextAttempts, error: safeErr }
        }
        const nextAttemptAt = new Date(this.nowMs() + computeDebitOutboxBackoffMs(nextAttempts)).toISOString()
        await this.pool.query(
          `UPDATE billing_debit_outbox SET attempts = $2, next_attempt_at = $3::timestamptz, last_error = $4, updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
          [outboxId, nextAttempts, nextAttemptAt, safeErr],
        )
        return { id: outboxId, outcome: 'retry_scheduled', attempts: nextAttempts, nextAttemptAt, error: safeErr }
      }
    } finally {
      this.inFlightIds.delete(outboxId)
    }
  }

  async deliverById(outboxId: string, options: { timeoutMs?: number } = {}): Promise<BillingOutboxDeliveryResult> {
    if (!this.enabled || !this.storeClient || this.inFlightIds.has(outboxId)) {
      return { id: outboxId, outcome: 'skipped', attempts: 0 }
    }
    await ensureUnifiedPlanSchema(this.pool)
    const claimed = await this.claimSingleById(outboxId)
    if (!claimed) {
      return { id: outboxId, outcome: 'skipped', attempts: 0 }
    }
    return this.deliverClaimedRow(claimed, options)
  }

  async flushPending(options: { batchSize?: number; nowIso?: string } = {}): Promise<{ processed: number; sent: number; retried: number; abandoned: number }> {
    if (!this.enabled || !this.storeClient) return { processed: 0, sent: 0, retried: 0, abandoned: 0 }
    await ensureUnifiedPlanSchema(this.pool)
    const batchSize = Math.max(1, Math.min(50, Math.floor(options.batchSize ?? 20)))
    const nowIso = options.nowIso ?? new Date(this.nowMs()).toISOString()
    const claimedRows = await this.claimDueBatch(batchSize, nowIso)
    let sent = 0, retried = 0, abandoned = 0
    for (const row of claimedRows) {
      const res = await this.deliverClaimedRow(row)
      if (res.outcome === 'sent') sent += 1
      else if (res.outcome === 'retry_scheduled') retried += 1
      else if (res.outcome === 'abandoned') abandoned += 1
    }
    return { processed: claimedRows.length, sent, retried, abandoned }
  }
}

const StoreBillingWebhookEnvelopeSchema = z.object({
  event_id: z.string().trim().min(1).max(128),
  event_type: z.string().trim().min(1).max(128),
  schema_version: z.string().trim().min(1),
  occurred_at: z.string().trim().min(1),
  source: z.string().trim().min(1).max(128),
  severity: z.string().trim().min(1).max(32),
  subject: z.string().trim().min(1).max(256),
  dedupe_key: z.string().trim().min(1).max(512),
  trace_id: z.string().trim().min(1).max(256),
  payload: z.record(z.string(), z.unknown()).default({}),
})

export async function handleStoreBillingWebhook(input: {
  rawBody: string
  eventIdHeader: string | undefined
  timestampHeader: string | undefined
  signatureHeader: string | undefined
  webhookSecret: string | null | undefined
  replayWindowSeconds?: number
  nowSeconds?: number
  pool: Pool
  invalidateStoreAccountCache: (account: string) => void
  reconcileBillingAccount: (billingAccountId: string) => Promise<Array<{ projectId: string; unblocked: boolean }>>
  reconcileSubjectFallback?: (subject: string) => Promise<Array<{ projectId: string; unblocked: boolean }>>
}): Promise<{ ok: true; handled: boolean; eventId: string; eventType: string; account: string | null; cacheInvalidated: boolean; reconciledBillingAccountIds: string[]; reconciledProjectIds: string[] }> {
  if (!input.webhookSecret?.trim()) {
    throw new HttpError(503, 'store_webhook_not_configured', 'STORE_BILLING_WEBHOOK_SECRET is not configured')
  }
  const verified = verifyWebhookSignature({
    rawBody: input.rawBody, timestamp: input.timestampHeader, eventId: input.eventIdHeader,
    signature: input.signatureHeader, secret: input.webhookSecret,
    replayWindowSeconds: input.replayWindowSeconds ?? 300, nowSeconds: input.nowSeconds,
  })
  let parsedJson: unknown
  try { parsedJson = input.rawBody.length > 0 ? JSON.parse(input.rawBody) : {} } catch {
    throw new HttpError(400, 'invalid_json', 'Store webhook body must be valid JSON')
  }
  const envelope = StoreBillingWebhookEnvelopeSchema.parse(parsedJson)
  if (envelope.event_id !== verified.eventId) throw new HttpError(400, 'event_id_mismatch', 'X-AgentRouter-Event-Id does not match event_id')
  if (envelope.schema_version !== 'v1') throw new HttpError(400, 'unsupported_schema_version', 'Only schema_version="v1" is supported')
  if (!STORE_CACHE_INVALIDATING_EVENTS.has(envelope.event_type)) {
    return { ok: true, handled: false, eventId: envelope.event_id, eventType: envelope.event_type, account: null, cacheInvalidated: false, reconciledBillingAccountIds: [], reconciledProjectIds: [] }
  }

  const payloadAccount = typeof envelope.payload.account === 'string' ? envelope.payload.account.trim() : ''
  const account = /^acc_.+$/.test(payloadAccount) ? payloadAccount : envelope.subject.trim()
  input.invalidateStoreAccountCache(account)

  const bareSubject = account.startsWith('acc_') ? account.slice(4) : account
  const matched = await input.pool.query(
    `SELECT id FROM billing_accounts WHERE store_account_id = $1 OR owner_subject = $2 OR wallet_subject = $2`,
    [account, bareSubject],
  )
  const accountIds = [...new Set(matched.rows.map((r) => String(r.id)))]
  const reconciledProjectIds: string[] = []
  for (const billingAccountId of accountIds) {
    const res = await input.reconcileBillingAccount(billingAccountId)
    for (const item of res) reconciledProjectIds.push(item.projectId)
  }
  if (accountIds.length === 0 && input.reconcileSubjectFallback) {
    const res = await input.reconcileSubjectFallback(bareSubject)
    for (const item of res) reconciledProjectIds.push(item.projectId)
  }
  return { ok: true, handled: true, eventId: envelope.event_id, eventType: envelope.event_type, account, cacheInvalidated: true, reconciledBillingAccountIds: accountIds, reconciledProjectIds }
}
