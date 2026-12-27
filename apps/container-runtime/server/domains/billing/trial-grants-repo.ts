// Trial Grant Claims & Salted SHA-256 Anti-Farming Guard (`trial_grant_claims`).
// Enforces 1 trial claim per `owner_subject` AND retroactive WeChat `ilinkBotFingerprint`
// alt-account collision detection (freezing the alt trial's worker pool while keeping Frontdesk alive!).
// Strictly stores salted SHA-256 digests only — ZERO raw PII, bot IDs, or tokens persisted.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  DEFAULT_ROLLING_WINDOW_SECONDS,
  type BillingSubscription,
  type PlanCatalogEntry,
  type PlanSnapshot,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapBillingSubscription } from '../shared/mappers.ts'
import { personalBillingAccountIdFor } from '../shared/types.ts'
import {
  buildImmutablePlanSnapshot,
  computeInitialNextResetAt,
  resolveTrialWelcomePlanEntry,
} from './plan-catalog-repo.ts'
import { ensureUnifiedPlanSchema } from './unified-plan-schemas.ts'

export const WORKER_FROZEN_REASON_ALT_FINGERPRINT = 'alt_account_fingerprint_collision' as const

export type TrialClaimKind = 'trial_welcome' | 'referral_trial'

export interface ClaimTrialGrantInput {
  appId: string
  ownerSubject: string
  displayName?: string | null
  /** Verified guest status (`!hasCustomerAccount`). Converted `gst_*` accounts with `isGuest: false` are eligible. */
  isGuest?: boolean
  claimKind?: TrialClaimKind
  /** Optional pre-computed or raw WeChat iLink bot fingerprint if already bound at claim time. */
  ilinkBotFingerprint?: string | null
  /** Optional secondary WeChat iLink user fingerprint (`ilink_user_id`) checked alongside bot ID. */
  ilinkUserFingerprint?: string | null
  /** Optional extra WeChat fingerprints to check/record atomically. */
  additionalIlinkFingerprints?: readonly string[]
  /** Optional custom trial plan entry override (defaults to declarative env/catalog `trial_welcome`). */
  planEntry?: PlanCatalogEntry | null
  /** Optional salt override for salted SHA-256 anti-farming digests. */
  fingerprintSalt?: string
  /** Optional explicit poolPoints / workerPoolCapPoints / 5h window overrides (declarative test/config support). */
  poolPoints?: number
  workerPoolCapPoints?: number | null
  windowSeconds?: number | null
  windowCapPoints?: number | null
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

class TrialCollisionAbortError extends Error {
  readonly existingOwnerSubject: string
  constructor(existingOwnerSubject: string) {
    super(`Trial fingerprint collision with ${existingOwnerSubject}`)
    this.existingOwnerSubject = existingOwnerSubject
  }
}

function collectNormalizedFingerprints(
  ...sources: Array<string | null | undefined | readonly (string | null | undefined)[]>
): string[] {
  const out = new Set<string>()
  for (const src of sources) {
    if (Array.isArray(src)) {
      for (const item of src) {
        const c = typeof item === 'string' ? item.trim().toLowerCase() : ''
        if (c) out.add(c)
      }
    } else {
      const c = typeof src === 'string' ? src.trim().toLowerCase() : ''
      if (c) out.add(c)
    }
  }
  return [...out]
}

async function freezeAltAccountTrialTx(
  client: PoolClient,
  appId: string,
  ownerSubject: string,
): Promise<string[]> {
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
  return freezeSubRes.rows.map((r) => String(r.id))
}

/**
 * Cancel any active frozen unpaid trial subscriptions on real paid top-up or paid plan purchase
 * so paid customers cleanly draw from their paid wallet/plan instead of leaking frozen trial tokens
 * (while keeping `trial_grant_claims.status = 'flagged_duplicate'` so they cannot re-claim a trial).
 */
export async function clearFrozenUnpaidTrialsOnPaidFundingTx(
  client: PoolClient,
  ownerSubject: string,
  billingAccountId?: string | null,
): Promise<string[]> {
  try {
    const cancelRes = billingAccountId
      ? await client.query(
          `UPDATE billing_subscriptions
           SET status = 'cancelled', worker_frozen_reason = NULL, abuse_flag = NULL, updated_at = NOW()
           WHERE billing_account_id = $1
             AND plan_kind IN ('trial_welcome', 'referral_trial')
             AND status = 'active'
             AND (worker_frozen_reason IS NOT NULL OR abuse_flag IS NOT NULL)
           RETURNING id`,
          [billingAccountId],
        )
      : await client.query(
          `UPDATE billing_subscriptions bs
           SET status = 'cancelled', worker_frozen_reason = NULL, abuse_flag = NULL, updated_at = NOW()
           FROM billing_accounts ba
           WHERE bs.billing_account_id = ba.id
             AND ba.wallet_subject = $1
             AND bs.plan_kind IN ('trial_welcome', 'referral_trial')
             AND bs.status = 'active'
             AND (bs.worker_frozen_reason IS NOT NULL OR bs.abuse_flag IS NOT NULL)
           RETURNING bs.id`,
          [ownerSubject],
        )
    if (cancelRes.rows.length > 0) {
      await client.query(
        `UPDATE trial_grant_claims
         SET worker_frozen_reason = NULL, updated_at = NOW()
         WHERE owner_subject = $1 AND worker_frozen_reason IS NOT NULL`,
        [ownerSubject],
      )
    }
    return cancelRes.rows.map((r) => String(r.id))
  } catch {
    return []
  }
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
  let effectiveIsGuest = input.isGuest === true
  if (input.isGuest === undefined && ownerSubject.startsWith('gst_')) {
    try {
      const caRes = await pool.query(
        `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
        [ownerSubject],
      )
      effectiveIsGuest = caRes.rows.length === 0
    } catch {
      effectiveIsGuest = true
    }
  }
  if (effectiveIsGuest) {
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

  const effectiveWinCap =
    input.windowCapPoints !== undefined
      ? input.windowCapPoints !== null && input.windowCapPoints > 0
        ? Math.floor(input.windowCapPoints)
        : null
      : basePlan.windowCapPoints !== null &&
          basePlan.windowCapPoints !== undefined &&
          basePlan.windowCapPoints > 0
        ? basePlan.windowCapPoints
        : null
  const effectiveWinSecs =
    effectiveWinCap !== null
      ? input.windowSeconds !== undefined && input.windowSeconds !== null && input.windowSeconds > 0
        ? Math.floor(input.windowSeconds)
        : (basePlan.windowSeconds ?? DEFAULT_ROLLING_WINDOW_SECONDS)
      : null

  const effectiveEntry: PlanCatalogEntry = {
    ...basePlan,
    planKind: claimKind,
    poolPoints: effectivePoolPoints,
    workerPoolCapPoints: effectiveWorkerCap,
    windowSeconds: effectiveWinSecs,
    windowCapPoints: effectiveWinCap,
    billingCycleDays: effectiveDurationDays,
  }
  const snapshot = buildImmutablePlanSnapshot(effectiveEntry)
  const initialNextResetAt = computeInitialNextResetAt(effectiveEntry.resetPolicy)

  const ownerFpHash = computeSaltedTrialFingerprint(salt, 'owner_subject', ownerSubject)

  try {
    return await withTransaction(pool, async (client) => {
      const billingAccountId = await ensurePersonalAccountForTrialTx(
        client,
        ownerSubject,
        input.displayName,
      )
      // Lock account row to serialize concurrent trial claims for the same subject
      await client.query(`SELECT id FROM billing_accounts WHERE id = $1 FOR UPDATE`, [
        billingAccountId,
      ])

      // 1. Enforce strict 1-trial cap across ALL trial kinds (`trial_welcome` & `referral_trial`)
      const existingOwnerRes = await client.query(
        `SELECT id, subscription_id, worker_frozen_reason
         FROM trial_grant_claims
         WHERE app_id = $1
           AND claim_kind IN ('trial_welcome', 'referral_trial')
           AND fingerprint_type = 'owner_subject'
           AND fingerprint_hash = $2
         ORDER BY created_at ASC
         LIMIT 1`,
        [appId, ownerFpHash],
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

      // 2. Discover ALL already-bound WeChat bot + user fingerprints for this subject (never trust caller alone)
      const discoveredFps: string[] = []
      try {
        const epRes = await client.query(
          `SELECT config_json->>'ilinkBotFingerprint' AS bot_fp,
                  config_json->>'ilinkUserFingerprint' AS user_fp
           FROM external_endpoints
           WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status <> 'revoked'
           ORDER BY updated_at DESC`,
          [ownerSubject],
        )
        for (const r of epRes.rows) {
          if (r.bot_fp) discoveredFps.push(String(r.bot_fp))
          if (r.user_fp) discoveredFps.push(String(r.user_fp))
        }
      } catch {
        // external_endpoints table may not exist in isolated billing-only unit tests
      }
      const rawIlinkFps = collectNormalizedFingerprints(
        discoveredFps,
        input.ilinkBotFingerprint,
        input.ilinkUserFingerprint,
        input.additionalIlinkFingerprints,
      )
      const ilinkFpHashes = rawIlinkFps.map((fp) =>
        computeSaltedTrialFingerprint(salt, 'ilink_bot', fp),
      )

      if (ilinkFpHashes.length > 0) {
        const collisionRes = await client.query(
          `SELECT id, owner_subject
           FROM trial_grant_claims
           WHERE app_id = $1 AND claim_kind IN ('trial_welcome', 'referral_trial')
             AND fingerprint_type = 'ilink_bot' AND fingerprint_hash = ANY($2::text[])
             AND status <> 'revoked'
           ORDER BY created_at ASC
           LIMIT 1`,
          [appId, ilinkFpHashes],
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
           worker_frozen_reason, next_reset_at,
           window_seconds, window_cap_points, window_used_points,
           window_started_at, window_reset_at,
           plan_snapshot,
           period_start, period_end, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, 'active',
           $5, 0, 0,
           $6, $7, $8, $9,
           $10, 0,
           $11, 0,
           NULL, $12::timestamptz,
           $13, $14, 0,
           NULL, NULL,
           $15::jsonb,
           NOW(), NOW() + ($16::int * INTERVAL '1 day'), NOW(), NOW()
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
          initialNextResetAt ? initialNextResetAt.toISOString() : null,
          effectiveWinSecs,
          effectiveWinCap,
          JSON.stringify(snapshot),
          effectiveDurationDays,
        ],
      )

      // 4. Insert atomic `owner_subject` claim + all WeChat fingerprints (race-safe re-check on 0-row conflict!)
      await client.query(
        `INSERT INTO trial_grant_claims (
           id, app_id, claim_kind, fingerprint_type, fingerprint_hash,
           owner_subject, billing_account_id, subscription_id, status, created_at, updated_at
         ) VALUES ($1, $2, $3, 'owner_subject', $4, $5, $6, $7, 'active', NOW(), NOW())`,
        [claimId, appId, claimKind, ownerFpHash, ownerSubject, billingAccountId, subId],
      )

      for (const ilinkFpHash of ilinkFpHashes) {
        const ilinkClaimId = `tgc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        const ins = await client.query(
          `INSERT INTO trial_grant_claims (
             id, app_id, claim_kind, fingerprint_type, fingerprint_hash,
             owner_subject, billing_account_id, subscription_id, status, created_at, updated_at
           ) VALUES ($1, $2, $3, 'ilink_bot', $4, $5, $6, $7, 'active', NOW(), NOW())
           ON CONFLICT (app_id, claim_kind, fingerprint_type, fingerprint_hash) DO NOTHING
           RETURNING id`,
          [ilinkClaimId, appId, claimKind, ilinkFpHash, ownerSubject, billingAccountId, subId],
        )
        if (ins.rows.length === 0) {
          const raceRes = await client.query(
            `SELECT owner_subject FROM trial_grant_claims
             WHERE app_id = $1 AND fingerprint_type = 'ilink_bot' AND fingerprint_hash = $2
               AND status <> 'revoked'
             ORDER BY created_at ASC LIMIT 1`,
            [appId, ilinkFpHash],
          )
          if (raceRes.rows[0] && String(raceRes.rows[0].owner_subject) !== ownerSubject) {
            throw new TrialCollisionAbortError(String(raceRes.rows[0].owner_subject))
          }
        }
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
  } catch (err) {
    if (err instanceof TrialCollisionAbortError) {
      return {
        granted: false,
        reason: 'alt_account_fingerprint_collision',
        claimId: null,
        subscription: null,
        planSnapshot: null,
        workerFrozenReason: WORKER_FROZEN_REASON_ALT_FINGERPRINT,
      }
    }
    throw err
  }
}

export async function recordAndCheckIlinkBotFingerprintCollision(
  pool: Pool,
  input: {
    appId: string
    ownerSubject: string
    ilinkBotFingerprint: string | null | undefined
    ilinkUserFingerprint?: string | null
    additionalFingerprints?: readonly string[]
    fingerprintSalt?: string
  },
  env: Record<string, string | undefined> = process.env,
): Promise<WechatFingerprintCollisionResult> {
  const ownerSubject = input.ownerSubject.trim()
  const rawFps = collectNormalizedFingerprints(
    input.ilinkBotFingerprint,
    input.ilinkUserFingerprint,
    input.additionalFingerprints,
  )
  if (rawFps.length === 0 || !ownerSubject) {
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
  const ilinkFpHashes = rawFps.map((fp) => computeSaltedTrialFingerprint(salt, 'ilink_bot', fp))

  return withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT id, owner_subject, claim_kind, status
       FROM trial_grant_claims
       WHERE app_id = $1
         AND fingerprint_type = 'ilink_bot'
         AND fingerprint_hash = ANY($2::text[])
         AND status <> 'revoked'
       ORDER BY created_at ASC
       LIMIT 1`,
      [appId, ilinkFpHashes],
    )

    const existing = existingRes.rows[0]
    if (existing && String(existing.owner_subject) !== ownerSubject) {
      const existingOwnerSubject = String(existing.owner_subject)
      const frozenSubscriptionIds = await freezeAltAccountTrialTx(client, appId, ownerSubject)
      return {
        collisionDetected: true,
        existingOwnerSubject,
        frozenSubscriptionIds,
        workerFrozenReason: WORKER_FROZEN_REASON_ALT_FINGERPRINT,
        recordedForSubject: false,
      }
    }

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
    let recordedAny = false
    for (const ilinkFpHash of ilinkFpHashes) {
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
      if (insRes.rows.length > 0) {
        recordedAny = true
      } else {
        // Race-safe re-check: if a concurrent alt-account claim just inserted this fingerprint, freeze now!
        const raceRes = await client.query(
          `SELECT owner_subject FROM trial_grant_claims
           WHERE app_id = $1 AND fingerprint_type = 'ilink_bot' AND fingerprint_hash = $2
             AND status <> 'revoked'
           ORDER BY created_at ASC LIMIT 1`,
          [appId, ilinkFpHash],
        )
        if (raceRes.rows[0] && String(raceRes.rows[0].owner_subject) !== ownerSubject) {
          const existingOwnerSubject = String(raceRes.rows[0].owner_subject)
          const frozenSubscriptionIds = await freezeAltAccountTrialTx(client, appId, ownerSubject)
          return {
            collisionDetected: true,
            existingOwnerSubject,
            frozenSubscriptionIds,
            workerFrozenReason: WORKER_FROZEN_REASON_ALT_FINGERPRINT,
            recordedForSubject: false,
          }
        }
      }
    }

    return {
      collisionDetected: false,
      existingOwnerSubject: null,
      frozenSubscriptionIds: [],
      workerFrozenReason: null,
      recordedForSubject: recordedAny,
    }
  })
}
