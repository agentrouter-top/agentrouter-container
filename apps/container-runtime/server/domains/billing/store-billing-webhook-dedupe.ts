// Transactional Event-ID Deduplication wrapper for Store Billing Domain Webhooks
// (`POST /api/container/v1/billing/store-events`).
// Matches the durable idempotency ledger pattern in `store-entitlement-receiver.ts`:
// - Verifies HMAC signature, replay window, JSON schema, and `event_id` header match BEFORE
//   touching the dedupe table so forged/malformed requests can never poison valid event IDs.
// - Atomically claims `event_id` via `INSERT ... ON CONFLICT (event_id) DO NOTHING RETURNING event_id`
//   inside a DB transaction so concurrent or sequential replays within the replay window NEVER
//   double-invalidate caches or double-reconcile billing accounts.
// - Releases an in-flight `'processing'` claim if downstream reconciliation throws so legitimate
//   Store retries can recover cleanly.
import type { Pool } from 'pg'
import { z } from 'zod'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { verifyWebhookSignature } from '../../signals.ts'
import { handleStoreBillingWebhook } from './billing-debit-outbox.ts'

const STORE_BILLING_WEBHOOK_DEDUPE_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS store_billing_webhook_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    account TEXT,
    dedupe_key TEXT,
    status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'processed')),
    result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_store_billing_webhook_events_processed_at
     ON store_billing_webhook_events (processed_at DESC)`,
]

const ensuredPools = new WeakMap<Pool, Promise<void>>()

export function ensureStoreBillingWebhookDedupeSchema(pool: Pool): Promise<void> {
  let pending = ensuredPools.get(pool)
  if (!pending) {
    pending = (async () => {
      for (const sql of STORE_BILLING_WEBHOOK_DEDUPE_DDL) {
        await pool.query(sql)
      }
    })().catch((err) => {
      ensuredPools.delete(pool)
      throw err
    })
    ensuredPools.set(pool, pending)
  }
  return pending
}

const StoreBillingWebhookEnvelopePrecheckSchema = z.object({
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

export type StoreBillingWebhookOutcome = Awaited<ReturnType<typeof handleStoreBillingWebhook>> & {
  idempotentReplay: boolean
}

export async function handleStoreBillingWebhookWithDedupe(
  input: Parameters<typeof handleStoreBillingWebhook>[0],
): Promise<StoreBillingWebhookOutcome> {
  // 1. Pre-verify secret, HMAC signature, replay window, and envelope BEFORE touching the dedupe ledger
  if (!input.webhookSecret?.trim()) {
    throw new HttpError(
      503,
      'store_webhook_not_configured',
      'STORE_BILLING_WEBHOOK_SECRET is not configured',
    )
  }
  const verified = verifyWebhookSignature({
    rawBody: input.rawBody,
    timestamp: input.timestampHeader,
    eventId: input.eventIdHeader,
    signature: input.signatureHeader,
    secret: input.webhookSecret,
    replayWindowSeconds: input.replayWindowSeconds ?? 300,
    nowSeconds: input.nowSeconds,
  })
  let parsedJson: unknown
  try {
    parsedJson = input.rawBody.length > 0 ? JSON.parse(input.rawBody) : {}
  } catch {
    throw new HttpError(400, 'invalid_json', 'Store webhook body must be valid JSON')
  }
  const envelope = StoreBillingWebhookEnvelopePrecheckSchema.parse(parsedJson)
  if (envelope.event_id !== verified.eventId) {
    throw new HttpError(
      400,
      'event_id_mismatch',
      'X-AgentRouter-Event-Id does not match event_id',
    )
  }
  if (envelope.schema_version !== 'v1') {
    throw new HttpError(
      400,
      'unsupported_schema_version',
      'Only schema_version="v1" is supported',
    )
  }

  const payloadAccount =
    typeof envelope.payload.account === 'string' ? envelope.payload.account.trim() : ''
  const resolvedAccount = /^acc_.+$/.test(payloadAccount)
    ? payloadAccount
    : envelope.subject.trim()

  // 2. Atomically claim `event_id` in a DB transaction (`ON CONFLICT (event_id) DO NOTHING`)
  await ensureStoreBillingWebhookDedupeSchema(input.pool)

  const claim = await withTransaction(input.pool, async (client) => {
    const ins = await client.query(
      `INSERT INTO store_billing_webhook_events (
         event_id, event_type, account, dedupe_key, status, result_json, processed_at, created_at
       ) VALUES ($1, $2, $3, $4, 'processing', '{}'::jsonb, NOW(), NOW())
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [envelope.event_id, envelope.event_type, resolvedAccount, envelope.dedupe_key],
    )
    if (ins.rows.length > 0) {
      return { claimed: true as const, existingAccount: null as string | null }
    }
    const existing = await client.query(
      `SELECT account FROM store_billing_webhook_events WHERE event_id = $1 LIMIT 1`,
      [envelope.event_id],
    )
    return {
      claimed: false as const,
      existingAccount: existing.rows[0]?.account ? String(existing.rows[0].account) : null,
    }
  })

  if (!claim.claimed) {
    return {
      ok: true,
      handled: false,
      idempotentReplay: true,
      eventId: envelope.event_id,
      eventType: envelope.event_type,
      account: claim.existingAccount ?? resolvedAccount,
      cacheInvalidated: false,
      reconciledBillingAccountIds: [],
      reconciledProjectIds: [],
    }
  }

  // 3. Execute handler; release `'processing'` claim on transient failure so Store retries recover
  try {
    const outcome = await handleStoreBillingWebhook(input)
    await input.pool.query(
      `UPDATE store_billing_webhook_events
       SET status = 'processed',
           account = $2,
           result_json = $3::jsonb,
           processed_at = NOW()
       WHERE event_id = $1`,
      [envelope.event_id, outcome.account, JSON.stringify(outcome)],
    )
    return { ...outcome, idempotentReplay: false }
  } catch (err) {
    await input.pool
      .query(
        `DELETE FROM store_billing_webhook_events WHERE event_id = $1 AND status = 'processing'`,
        [envelope.event_id],
      )
      .catch(() => {})
    throw err
  }
}
