// Core atomic idempotent entitlement grant processor (PostgreSQL TX + delivery ledger).
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { PlanCatalogEntry } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import { clearFrozenUnpaidTrialsOnPaidFundingTx } from '../trial-grants-repo.ts'
import { ensureUnifiedPlanSchema } from '../unified-plan-schemas.ts'
import {
  buildReplayResultFromDeliveryRow,
  parseStrictIsoDate,
  resolveOrCreateBillingAccountForStoreTx,
} from './account-and-snapshot.ts'
import {
  applySubscriptionExtendTx,
  insertNewSubscriptionTx,
} from './subscription-mutations.ts'
import type {
  StoreEntitlementGrantPayload,
  StoreEntitlementProcessResult,
} from './types-and-signing.ts'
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

      // Monotonic subscription_seq fence: out-of-order older subscription grants/extends MUST NOT downgrade newer state
      if (payload.grantKind === 'subscription_grant' || payload.grantKind === 'subscription_extend') {
        const seqRes = await client.query<{ max_seq: string | null }>(
          `SELECT MAX(subscription_seq) AS max_seq
           FROM store_entitlement_deliveries
           WHERE billing_account_id = $1
             AND app_id = $2
             AND grant_kind IN ('subscription_grant', 'subscription_extend')
             AND id <> $3
             AND COALESCE(result_json->>'status', 'applied') <> 'stale_superseded'`,
          [billingAccount.id, payload.appId, deliveryId],
        )
        const rawMaxSeq = seqRes.rows[0]?.max_seq
        if (rawMaxSeq !== null && rawMaxSeq !== undefined && BigInt(Math.trunc(payload.subscriptionSeq)) < BigInt(rawMaxSeq)) {
          const supersededBySeq = Number(rawMaxSeq)
          const activeSubRes = await client.query(
            `SELECT id, period_start, period_end, next_reset_at, pool_points_total
             FROM billing_subscriptions
             WHERE billing_account_id = $1
               AND status = 'active'
               AND COALESCE(plan_kind, 'monthly_pool') <> 'project_pack'
             ORDER BY created_at DESC
             LIMIT 1`,
            [billingAccount.id],
          )
          const currentSub = activeSubRes.rows[0] ?? null
          const staleSnapshot = {
            status: 'stale_superseded',
            staleSuperseded: true,
            supersededBySeq,
            subscriptionId: currentSub ? String(currentSub.id) : '',
            periodStart: currentSub ? new Date(currentSub.period_start).toISOString() : payload.periodStart,
            periodEnd: currentSub ? new Date(currentSub.period_end).toISOString() : payload.periodEnd,
            nextResetAt: currentSub?.next_reset_at
              ? new Date(currentSub.next_reset_at).toISOString()
              : (payload.nextResetAt ?? null),
            poolPointsTotal: currentSub ? Number(currentSub.pool_points_total ?? 0) : 0,
          }
          await client.query(
            `UPDATE store_entitlement_deliveries SET result_json = $2::jsonb WHERE id = $1`,
            [deliveryId, JSON.stringify(staleSnapshot)],
          )
          return {
            ok: true as const,
            idempotentReplay: false,
            staleSuperseded: true,
            supersededBySeq,
            source,
            deliveryId,
            storeDeliveryId,
            orderId: payload.orderId,
            idempotencyKey: payload.idempotencyKey,
            appId: payload.appId,
            account: payload.account,
            billingAccountId: billingAccount.id,
            grantKind: payload.grantKind,
            subscriptionId: staleSnapshot.subscriptionId,
            periodStart: staleSnapshot.periodStart,
            periodEnd: staleSnapshot.periodEnd,
            nextResetAt: staleSnapshot.nextResetAt,
            poolPointsTotal: staleSnapshot.poolPointsTotal,
            reconciledProjectIds: [],
          }
        }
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

  if (!txOutcome.idempotentReplay && !txOutcome.staleSuperseded) {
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
