// Trial Grant Claims & Salted SHA-256 Anti-Farming Guard (`trial_grant_claims`).
// Enforces 1 trial claim per `owner_subject` AND retroactive WeChat `ilinkBotFingerprint`
// alt-account collision detection (freezing the alt trial's worker pool while keeping Frontdesk alive!).
// Strictly stores salted SHA-256 digests only — ZERO raw PII, bot IDs, or tokens persisted.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type {
  BillingSubscription,
  PlanCatalogEntry,
  PlanSnapshot,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapBillingSubscription } from '../shared/mappers.ts'
import { personalBillingAccountIdFor } from '../shared/types.ts'
import {
  buildImmutablePlanSnapshot,
  resolveTrialWelcomePlanEntry,
} from './plan-catalog-repo.ts'
import { ensureUnifiedPlanSchema } from './unified-plan-schemas.ts'

export const WORKER_FROZEN_REASON_ALT_FINGERPRINT = 'alt_account_fingerprint_collision' as const

export type TrialClaimKind = 'trial_welcome' | 'referral_trial'

export interface ClaimTrialGrantInput {
  appId: string
  ownerSubject: string
  displayName?: string | null
  claimKind?: TrialClaimKind
  /** Optional pre-computed or raw WeChat iLink bot fingerprint if already bound at claim time. */
  ilinkBotFingerprint?: string | null
  /** Optional custom trial plan entry override (defaults to declarative env/catalog `trial_welcome`). */
  planEntry?: PlanCatalogEntry | null
  /** Optional salt override for salted SHA-256 anti-farming digests. */
  fingerprintSalt?: string
  /** Optional explicit poolPoints / workerPoolCapPoints overrides (declarative test/config support). */
  poolPoints?: number
  workerPoolCapPoints?: number | null
  durationDays?: number
}

export interface ClaimTrialGrantResult {
  granted: boolean
  reason:
    | 'granted'
    | 'already_claimed_owner_subject'
    | 'alt_account_fingerprint_collision'
    | 'guest_ineligible'
  claimId: string | null
  subscription: BillingSubscription | null
  planSnapshot: PlanSnapshot | null
  workerFrozenReason: string | null
}

export interface WechatFingerprintCollisionResult {
  collisionDetected: boolean
  existingOwnerSubject: string | null
  frozenSubscriptionIds: string[]
  workerFrozenReason: string | null
  recordedForSubject: boolean
}

export function resolveTrialFingerprintSalt(
  env: Record<string, string | undefined> = process.env,
  fallbackSecret?: string,
): string {
  return (
    env.TRIAL_FINGERPRINT_SALT?.trim() ||
    fallbackSecret?.trim() ||
    env.SESSION_SECRET?.trim() ||
    'ar-trial-fp-default-v1'
  )
}

export function computeSaltedTrialFingerprint(
  salt: string,
  domain: 'owner_subject' | 'identity' | 'ilink_bot' | 'phone_hash',
  rawValue: string,
): string {
  const clean = rawValue.trim().toLowerCase()
  const digest = createHash('sha256')
    .update(salt)
    .update('\0')
    .update(domain)
    .update('\0')
    .update(clean)
    .digest('hex')
  return `${domain}:${digest}`
}

async function ensurePersonalAccountForTrialTx(
  client: PoolClient,
  ownerSubject: string,
  displayName?: string | null,
): Promise<string> {
  const personalId = personalBillingAccountIdFor(ownerSubject)
  const accountName = displayName?.trim() ? `${displayName.trim()}（个人账户）` : '个人账户'
  await client.query(
    `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, created_at, updated_at)
     VALUES ($1, 'personal', $2, $3, $3, NOW(), NOW())
     ON CONFLICT (wallet_subject) DO NOTHING`,
    [personalId, accountName, ownerSubject],
  )
  const { rows } = await client.query(
    `SELECT id FROM billing_accounts WHERE wallet_subject = $1 LIMIT 1`,
    [ownerSubject],
  )
  const accountId = String(rows[0]!.id)
  await client.query(
    `INSERT INTO billing_account_members (
       billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
     ) VALUES ($1, $2, $3, 'owner', NULL, 'active', NOW(), NOW())
     ON CONFLICT (billing_account_id, subject) DO NOTHING`,
    [accountId, ownerSubject, displayName?.trim() || null],
  )
  await client.query(
    `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
     VALUES ($1, 0, 0, 'CNY', 100, NOW())
     ON CONFLICT (subject) DO NOTHING`,
    [ownerSubject],
  )
  return accountId
}

/**
 * Atomically claim a 1-time `trial_welcome` (or `referral_trial`) grant for `ownerSubject`.
 * Enforces:
 * - Guest accounts (`gst_*`) are strictly ineligible.
 * - `UNIQUE (app_id, claim_kind, 'owner_subject', saltedHash)` guarantees at most 1 trial per subject.
 * - If an `ilinkBotFingerprint` is present (or already bound on `external_endpoints` for this subject)
 *   and already exists in `trial_grant_claims` for a DIFFERENT `owner_subject`, blocks farming cleanly.
 * - Persists buy-time immutable `plan_snapshot` JSONB on `billing_subscriptions`.
 */
export async function claimTrialGrant(
  pool: Pool,
  input: ClaimTrialGrantInput,
  options: {
    env?: Record<string, string | undefined>
    catalogEntries?: readonly PlanCatalogEntry[]
  } = {},
): Promise<ClaimTrialGrantResult> {
  const ownerSubject = input.ownerSubject.trim()
  if (!ownerSubject) {
    throw new HttpError(400, 'invalid_subject', 'ownerSubject is required')
  }
  if (ownerSubject.startsWith('gst_')) {
    return {
      granted: false,
      reason: 'guest_ineligible',
      claimId: null,
      subscription: null,
      planSnapshot: null,
      workerFrozenReason: null,
    }
  }

  await ensureUnifiedPlanSchema(pool)

  const appId = input.appId.trim() || 'default'
  const claimKind: TrialClaimKind = input.claimKind ?? 'trial_welcome'
  const salt = input.fingerprintSalt || resolveTrialFingerprintSalt(options.env)
  const basePlan =
    input.planEntry ?? resolveTrialWelcomePlanEntry(options.env, options.catalogEntries)
  const effectivePoolPoints =
    input.poolPoints !== undefined ? Math.max(0, Math.floor(input.poolPoints)) : basePlan.poolPoints
  const effectiveWorkerCap =
    input.workerPoolCapPoints !== undefined
      ? input.workerPoolCapPoints === null
        ? null
        : Math.max(0, Math.floor(input.workerPoolCapPoints))
      : basePlan.workerPoolCapPoints
  const effectiveDurationDays =
    input.durationDays !== undefined
      ? Math.max(1, Math.floor(input.durationDays))
      : (basePlan.billingCycleDays ?? 14)

  const effectiveEntry: PlanCatalogEntry = {
    ...basePlan,
    planKind: claimKind,
    poolPoints: effectivePoolPoints,
    workerPoolCapPoints: effectiveWorkerCap,
    billingCycleDays: effectiveDurationDays,
  }
  const snapshot = buildImmutablePlanSnapshot(effectiveEntry)

  const ownerFpHash = computeSaltedTrialFingerprint(salt, 'owner_subject', ownerSubject)

  return withTransaction(pool, async (client) => {
    const billingAccountId = await ensurePersonalAccountForTrialTx(
      client,
      ownerSubject,
      input.displayName,
    )
    // Lock account row to serialize concurrent trial claims for the same subject
    await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
      billingAccountId,
    ])

    // 1. Check existing owner_subject claim
    const existingOwnerRes = await client.query(
      `SELECT id, subscription_id, worker_frozen_reason
       FROM trial_grant_claims
       WHERE app_id = $1 AND claim_kind = $2 AND fingerprint_type = 'owner_subject' AND fingerprint_hash = $3
       LIMIT 1`,
      [appId, claimKind, ownerFpHash],
    )
    if (existingOwnerRes.rows[0]) {
      const existingSubId = existingOwnerRes.rows[0].subscription_id
        ? String(existingOwnerRes.rows[0].subscription_id)
        : null
      let existingSub: BillingSubscription | null = null
      if (existingSubId) {
        const sRes = await client.query(`SELECT * FROM billing_subscriptions WHERE id = $1`, [
          existingSubId,
        ])
        if (sRes.rows[0]) existingSub = mapBillingSubscription(sRes.rows[0])
      }
      return {
        granted: false,
        reason: 'already_claimed_owner_subject',
        claimId: String(existingOwnerRes.rows[0].id),
        subscription: existingSub,
        planSnapshot: existingSub?.planSnapshot ?? null,
        workerFrozenReason: existingOwnerRes.rows[0].worker_frozen_reason
          ? String(existingOwnerRes.rows[0].worker_frozen_reason)
          : null,
      }
    }

    // 2. Discover any already-bound WeChat ilinkBotFingerprint for this subject (if not explicitly supplied)
    let rawIlinkFp = input.ilinkBotFingerprint?.trim() || null
    if (!rawIlinkFp) {
      try {
        const epRes = await client.query(
          `SELECT config_json->>'ilinkBotFingerprint' AS fp
           FROM external_endpoints
           WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status <> 'revoked'
             AND (config_json->>'ilinkBotFingerprint') IS NOT NULL
           ORDER BY updated_at DESC
           LIMIT 1`,
          [ownerSubject],
        )
        if (epRes.rows[0]?.fp) {
          rawIlinkFp = String(epRes.rows[0].fp).trim() || null
        }
      } catch {
        // external_endpoints table may not exist in isolated billing-only unit tests
      }
    }

    let ilinkFpHash: string | null = null
    if (rawIlinkFp) {
      ilinkFpHash = computeSaltedTrialFingerprint(salt, 'ilink_bot', rawIlinkFp)
      const collisionRes = await client.query(
        `SELECT id, owner_subject
         FROM trial_grant_claims
         WHERE app_id = $1 AND claim_kind IN ('trial_welcome', 'referral_trial')
           AND fingerprint_type = 'ilink_bot' AND fingerprint_hash = $2
         LIMIT 1`,
        [appId, ilinkFpHash],
      )
      if (collisionRes.rows[0] && String(collisionRes.rows[0].owner_subject) !== ownerSubject) {
        return {
          granted: false,
          reason: 'alt_account_fingerprint_collision',
          claimId: null,
          subscription: null,
          planSnapshot: null,
          workerFrozenReason: WORKER_FROZEN_REASON_ALT_FINGERPRINT,
        }
      }
    }

    // 3. Create trial subscription row with buy-time immutable `plan_snapshot`
    const subId = `sub_trial_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const claimId = `tgc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const legacyTokensTotal = Math.max(
      1,
      effectiveEntry.monthlyTokens && effectiveEntry.monthlyTokens > 0
        ? effectiveEntry.monthlyTokens
        : effectivePoolPoints > 0
          ? effectivePoolPoints * 100
          : 100_000,
    )
    const poolUnit: 'points' | 'billable_tokens' =
      effectivePoolPoints > 0 ? 'points' : 'billable_tokens'

    const { rows: subRows } = await client.query(
      `INSERT INTO billing_subscriptions (
         id, billing_account_id, plan_id, plan_label, status,
         monthly_tokens_total, monthly_tokens_used, price_credits,
         scope, plan_kind, reset_policy, pool_unit,
         pool_points_total, pool_points_used,
         worker_pool_cap_points, worker_pool_used_points,
         worker_frozen_reason, plan_snapshot,
         period_start, period_end, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'active',
         $5, 0, 0,
         $6, $7, $8, $9,
         $10, 0,
         $11, 0,
         NULL, $12::jsonb,
         NOW(), NOW() + ($13::int * INTERVAL '1 day'), NOW(), NOW()
       )
       RETURNING *`,
      [
        subId,
        billingAccountId,
        effectiveEntry.planId,
        effectiveEntry.label,
        legacyTokensTotal,
        effectiveEntry.scope,
        claimKind,
        effectiveEntry.resetPolicy,
        poolUnit,
        effectivePoolPoints,
        effectiveWorkerCap,
        JSON.stringify(snapshot),
        effectiveDurationDays,
      ],
    )

    // 4. Insert atomic `owner_subject` claim (and optional `ilink_bot` claim)
    await client.query(
      `INSERT INTO trial_grant_claims (
         id, app_id, claim_kind, fingerprint_type, fingerprint_hash,
         owner_subject, billing_account_id, subscription_id, status, created_at, updated_at
       ) VALUES ($1, $2, $3, 'owner_subject', $4, $5, $6, $7, 'active', NOW(), NOW())`,
      [claimId, appId, claimKind, ownerFpHash, ownerSubject, billingAccountId, subId],
    )

    if (ilinkFpHash) {
      const ilinkClaimId = `tgc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      await client.query(
        `INSERT INTO trial_grant_claims (
           id, app_id, claim_kind, fingerprint_type, fingerprint_hash,
           owner_subject, billing_account_id, subscription_id, status, created_at, updated_at
         ) VALUES ($1, $2, $3, 'ilink_bot', $4, $5, $6, $7, 'active', NOW(), NOW())
         ON CONFLICT (app_id, claim_kind, fingerprint_type, fingerprint_hash) DO NOTHING`,
        [ilinkClaimId, appId, claimKind, ilinkFpHash, ownerSubject, billingAccountId, subId],
      )
    }

    return {
      granted: true,
      reason: 'granted',
      claimId,
      subscription: mapBillingSubscription(subRows[0]!),
      planSnapshot: snapshot,
      workerFrozenReason: null,
    }
  })
}

/**
 * Retroactive WeChat iLink bind anti-farming collision hook (`upsertWechatIlinkEndpoint` PR #102/#105):
 * - Computes salted SHA-256 digest of `ilinkBotFingerprint` (ZERO raw IDs persisted).
 * - If ANOTHER `owner_subject` already has an active trial claim with this fingerprint:
 *   - Retroactively freezes THIS alt account's active trial `worker` pool
 *     (`worker_pool_cap_points = worker_pool_used_points`, `worker_frozen_reason = 'alt_account_fingerprint_collision'`)
 *   - Leaves the alt account's Frontdesk read-only Q&A & remaining reserve pool 100% ALIVE!
 * - Otherwise, if THIS `owner_subject` holds an active trial claim, records its `ilink_bot` fingerprint
 *   in `trial_grant_claims` so future alt accounts binding the same WeChat are detected automatically!
 */
export async function recordAndCheckIlinkBotFingerprintCollision(
  pool: Pool,
  input: {
    appId: string
    ownerSubject: string
    ilinkBotFingerprint: string | null | undefined
    fingerprintSalt?: string
  },
  env: Record<string, string | undefined> = process.env,
): Promise<WechatFingerprintCollisionResult> {
  const cleanFp = input.ilinkBotFingerprint?.trim()
  const ownerSubject = input.ownerSubject.trim()
  if (!cleanFp || !ownerSubject) {
    return {
      collisionDetected: false,
      existingOwnerSubject: null,
      frozenSubscriptionIds: [],
      workerFrozenReason: null,
      recordedForSubject: false,
    }
  }

  await ensureUnifiedPlanSchema(pool)
  const appId = input.appId.trim() || 'default'
  const salt = input.fingerprintSalt || resolveTrialFingerprintSalt(env)
  const ilinkFpHash = computeSaltedTrialFingerprint(salt, 'ilink_bot', cleanFp)

  return withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT id, owner_subject, claim_kind, status
       FROM trial_grant_claims
       WHERE app_id = $1
         AND fingerprint_type = 'ilink_bot'
         AND fingerprint_hash = $2
         AND status <> 'revoked'
       ORDER BY created_at ASC
       LIMIT 1`,
      [appId, ilinkFpHash],
    )

    const existing = existingRes.rows[0]
    if (existing && String(existing.owner_subject) !== ownerSubject) {
      const existingOwnerSubject = String(existing.owner_subject)
      // Retroactively freeze THIS alt account's unpaid trial worker pool while keeping Frontdesk alive!
      const freezeSubRes = await client.query(
        `UPDATE billing_subscriptions bs
         SET worker_pool_cap_points = bs.worker_pool_used_points,
             worker_frozen_reason = $2,
             abuse_flag = $2,
             updated_at = NOW()
         FROM billing_accounts ba
         WHERE bs.billing_account_id = ba.id
           AND ba.owner_subject = $1
           AND ba.type = 'personal'
           AND bs.plan_kind IN ('trial_welcome', 'referral_trial')
           AND bs.status = 'active'
           AND bs.period_end > NOW()
         RETURNING bs.id`,
        [ownerSubject, WORKER_FROZEN_REASON_ALT_FINGERPRINT],
      )
      const frozenSubscriptionIds = freezeSubRes.rows.map((r) => String(r.id))

      // Also mark the alt account's owner_subject trial claim row as flagged_duplicate
      await client.query(
        `UPDATE trial_grant_claims
         SET status = 'flagged_duplicate',
             worker_frozen_reason = $3,
             updated_at = NOW()
         WHERE app_id = $1
           AND owner_subject = $2
           AND fingerprint_type = 'owner_subject'
           AND status = 'active'`,
        [appId, ownerSubject, WORKER_FROZEN_REASON_ALT_FINGERPRINT],
      )

      return {
        collisionDetected: true,
        existingOwnerSubject,
        frozenSubscriptionIds,
        workerFrozenReason: WORKER_FROZEN_REASON_ALT_FINGERPRINT,
        recordedForSubject: false,
      }
    }

    // No collision: if this subject has an active trial claim, attach its ilink_bot fingerprint now!
    const myTrialRes = await client.query(
      `SELECT claim_kind, billing_account_id, subscription_id
       FROM trial_grant_claims
       WHERE app_id = $1
         AND owner_subject = $2
         AND fingerprint_type = 'owner_subject'
         AND status = 'active'
       ORDER BY created_at DESC
       LIMIT 1`,
      [appId, ownerSubject],
    )
    if (!myTrialRes.rows[0]) {
      return {
        collisionDetected: false,
        existingOwnerSubject: null,
        frozenSubscriptionIds: [],
        workerFrozenReason: null,
        recordedForSubject: false,
      }
    }

    const myTrial = myTrialRes.rows[0]
    const claimId = `tgc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const insRes = await client.query(
      `INSERT INTO trial_grant_claims (
         id, app_id, claim_kind, fingerprint_type, fingerprint_hash,
         owner_subject, billing_account_id, subscription_id, status, created_at, updated_at
       ) VALUES ($1, $2, $3, 'ilink_bot', $4, $5, $6, $7, 'active', NOW(), NOW())
       ON CONFLICT (app_id, claim_kind, fingerprint_type, fingerprint_hash) DO NOTHING
       RETURNING id`,
      [
        claimId,
        appId,
        String(myTrial.claim_kind),
        ilinkFpHash,
        ownerSubject,
        String(myTrial.billing_account_id),
        myTrial.subscription_id ? String(myTrial.subscription_id) : null,
      ],
    )

    return {
      collisionDetected: false,
      existingOwnerSubject: null,
      frozenSubscriptionIds: [],
      workerFrozenReason: null,
      recordedForSubject: insRes.rows.length > 0,
    }
  })
}
