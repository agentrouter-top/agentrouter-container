// PostgreSQL access, allowlist, and funded-balance/subscription queries
// for the Public AI Access Gate.
import type { Pool, PoolClient } from 'pg'
import type { AiAccessGateConfig } from '../config.ts'
import { hasRedeemedInvite } from './invite-codes.ts'
import { isSimulatedLedgerKey, type AiAccessEvaluation } from './types.ts'

export async function isDailyTokenCapExemptOverride(
  queryable: Pool | PoolClient,
  subject: string,
): Promise<boolean> {
  try {
    const res = await queryable.query(
      `SELECT daily_token_cap_exempt FROM tenant_operator_overrides WHERE subject = $1`,
      [subject],
    )
    return res.rows[0]?.daily_token_cap_exempt === true
  } catch {
    return false
  }
}

export async function hasRealPaidCashBalance(pool: Pool, subject: string): Promise<boolean> {
  const accRes = await pool.query(
    `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
    [subject],
  )
  const balance = Number(accRes.rows[0]?.balance_credits ?? 0)
  if (balance <= 0) return false

  // Check verified real cash orders (epay paid orders)
  const epayRes = await pool.query(
    `SELECT COALESCE(SUM(amount_credits), 0)::bigint AS paid_credits
     FROM topup_orders
     WHERE subject = $1 AND status = 'paid'`,
    [subject],
  )
  const realPaidDeposits = Number(epayRes.rows[0]?.paid_credits ?? 0)

  // Also include non-simulated direct real topups (excluding epay already counted above and simulated/dev topups)
  const ledgerRes = await pool.query(
    `SELECT type, amount_credits, idempotency_key, metadata
     FROM credit_ledger
     WHERE subject = $1
     ORDER BY created_at ASC`,
    [subject],
  )

  let paidLot = 0
  let grantLot = 0
  for (const row of ledgerRes.rows) {
    const type = String(row.type)
    const amt = Math.max(0, Number(row.amount_credits ?? 0))
    const key = String(row.idempotency_key ?? '')
    const meta = (row.metadata && typeof row.metadata === 'object' ? row.metadata : null) as
      | Record<string, unknown>
      | null

    if (type === 'topup') {
      if (isSimulatedLedgerKey(key, meta)) {
        grantLot += amt
      } else {
        paidLot += amt
      }
    } else if (type === 'grant') {
      grantLot += amt
    } else if (type === 'charge' || type === 'subscription' || type === 'hold') {
      let rem = amt
      const fromGrant = Math.min(grantLot, rem)
      grantLot -= fromGrant
      rem -= fromGrant
      const fromPaid = Math.min(paidLot, rem)
      paidLot -= fromPaid
    } else if (type === 'release') {
      paidLot += amt
    }
  }

  if (realPaidDeposits > 0 && paidLot > 0) return true
  return Math.min(balance, paidLot) > 0
}

export async function resolveUsername(
  queryable: Pool | PoolClient,
  subject: string,
): Promise<string | null> {
  const res = await queryable.query(
    `SELECT username FROM customer_accounts WHERE subject = $1`,
    [subject],
  )
  return res.rows[0]?.username ? String(res.rows[0].username) : null
}

export async function isAllowlistedSubject(
  allowlistSet: ReadonlySet<string>,
  subject: string,
  isGuest: boolean,
  queryable: Pool | PoolClient,
): Promise<boolean> {
  if (allowlistSet.size === 0) return false
  const subjLower = subject.trim().toLowerCase()
  if (allowlistSet.has(subjLower)) return true
  if (isGuest) return false
  const username = await resolveUsername(queryable, subject)
  return Boolean(username && allowlistSet.has(username.trim().toLowerCase()))
}

export async function hasFundedBalanceOrActiveSubscription(
  queryable: Pool | PoolClient,
  subject: string,
  projectId: string,
): Promise<{ hasCreditBalance: boolean; hasActiveSubscription: boolean }> {
  // Exclude free-trial starter-grant-only wallets (`starter-grant:%` with no other topup/grant)
  // so auto-granted trial credits satisfy PAYG execution checks without exempting free-trial
  // users from Tier 2 free-trial daily caps or funded-only pilot privileges.
  const nonStarterFundedPredicate = (alias: string) => `
    ${alias}.balance_credits > 0
    AND NOT (
      EXISTS (
        SELECT 1 FROM credit_ledger cl
        WHERE cl.subject = ${alias}.subject
          AND cl.idempotency_key LIKE 'starter-grant:%'
      )
      AND NOT EXISTS (
        SELECT 1 FROM credit_ledger cl
        WHERE cl.subject = ${alias}.subject
          AND cl.type IN ('topup', 'grant')
          AND COALESCE(cl.idempotency_key, '') NOT LIKE 'starter-grant:%'
      )
    )
  `
  const res = await queryable.query(
    `SELECT
       (
         EXISTS (
           SELECT 1 FROM credit_accounts ca
           WHERE ca.subject = $1 AND ${nonStarterFundedPredicate('ca')}
         )
         OR EXISTS (
           SELECT 1
           FROM projects p
           INNER JOIN billing_accounts ba ON ba.id = p.billing_account_id
           INNER JOIN credit_accounts ca ON ca.subject = ba.wallet_subject
           LEFT JOIN billing_account_members m
             ON m.billing_account_id = ba.id AND m.subject = $1
           WHERE p.id = $2
             AND ${nonStarterFundedPredicate('ca')}
             AND (
               (ba.type = 'personal' AND ba.wallet_subject = $1)
               OR (ba.type = 'organization' AND m.status = 'active')
             )
         )
         OR EXISTS (
           SELECT 1
           FROM user_billing_context u
           INNER JOIN billing_accounts ba ON ba.id = u.active_billing_account_id
           INNER JOIN credit_accounts ca ON ca.subject = ba.wallet_subject
           LEFT JOIN billing_account_members m
             ON m.billing_account_id = ba.id AND m.subject = $1
           WHERE u.subject = $1
             AND ${nonStarterFundedPredicate('ca')}
             AND (
               (ba.type = 'personal' AND ba.wallet_subject = $1)
               OR (ba.type = 'organization' AND m.status = 'active')
             )
         )
       ) AS has_credit_balance,
       EXISTS (
         SELECT 1
         FROM billing_subscriptions s
         INNER JOIN billing_accounts ba ON ba.id = s.billing_account_id
         LEFT JOIN billing_account_members m
           ON m.billing_account_id = ba.id AND m.subject = $1
         WHERE s.status = 'active'
           AND s.period_end > NOW()
           AND (
             (ba.type = 'personal' AND ba.wallet_subject = $1)
             OR (ba.type = 'organization' AND m.status = 'active')
           )
           AND (
             ba.type = 'personal'
             OR ba.id = (SELECT billing_account_id FROM projects WHERE id = $2)
             OR ba.id = (SELECT active_billing_account_id FROM user_billing_context WHERE subject = $1)
           )
       ) AS has_active_subscription`,
    [subject, projectId],
  )
  return {
    hasCreditBalance: Boolean(res.rows[0]?.has_credit_balance),
    hasActiveSubscription: Boolean(res.rows[0]?.has_active_subscription),
  }
}

export async function evaluateAiAccess(
  pool: Pool,
  config: AiAccessGateConfig,
  allowlistSet: ReadonlySet<string>,
  params: {
    subject: string | null
    isGuest: boolean
    isOperator: boolean
  },
): Promise<AiAccessEvaluation> {
  const mode = config.mode
  if (mode === 'open') {
    return {
      gateMode: mode,
      allowed: true,
      reason: 'open',
      requiresSignIn: false,
      canRedeemInvite: false,
      allowlisted: false,
      hasInvite: false,
      hasRealPaidBalance: false,
    }
  }

  if (params.isOperator) {
    return {
      gateMode: mode,
      allowed: true,
      reason: 'operator',
      requiresSignIn: false,
      canRedeemInvite: false,
      allowlisted: true,
      hasInvite: false,
      hasRealPaidBalance: false,
    }
  }

  if (!params.subject) {
    return {
      gateMode: mode,
      allowed: false,
      reason: mode === 'authenticated' ? 'requires_signin' : 'requires_invite',
      requiresSignIn: true,
      canRedeemInvite: mode === 'allowlist_or_invite',
      allowlisted: false,
      hasInvite: false,
      hasRealPaidBalance: false,
    }
  }

  const subjLower = params.subject.trim().toLowerCase()
  const username = !params.isGuest ? await resolveUsername(pool, params.subject) : null
  const allowlisted =
    allowlistSet.has(subjLower) ||
    Boolean(username && allowlistSet.has(username.trim().toLowerCase()))

  if (allowlisted) {
    return {
      gateMode: mode,
      allowed: true,
      reason: 'allowlist',
      requiresSignIn: false,
      canRedeemInvite: false,
      allowlisted: true,
      hasInvite: false,
      hasRealPaidBalance: false,
    }
  }

  if (mode === 'authenticated') {
    if (params.isGuest) {
      return {
        gateMode: mode,
        allowed: false,
        reason: 'requires_signin',
        requiresSignIn: true,
        canRedeemInvite: false,
        allowlisted: false,
        hasInvite: false,
        hasRealPaidBalance: false,
      }
    }
    return {
      gateMode: mode,
      allowed: true,
      reason: 'authenticated',
      requiresSignIn: false,
      canRedeemInvite: false,
      allowlisted: false,
      hasInvite: false,
      hasRealPaidBalance: false,
    }
  }

  // allowlist_or_invite mode: check invite redemption OR verified real paid balance
  const hasInvite = await hasRedeemedInvite(pool, params.subject)
  if (hasInvite) {
    return {
      gateMode: mode,
      allowed: true,
      reason: 'invite',
      requiresSignIn: false,
      canRedeemInvite: false,
      allowlisted: false,
      hasInvite: true,
      hasRealPaidBalance: false,
    }
  }

  if (!params.isGuest) {
    const hasRealPaidBalance = await hasRealPaidCashBalance(pool, params.subject)
    if (hasRealPaidBalance) {
      return {
        gateMode: mode,
        allowed: true,
        reason: 'paid_balance',
        requiresSignIn: false,
        canRedeemInvite: false,
        allowlisted: false,
        hasInvite: false,
        hasRealPaidBalance: true,
      }
    }
  }

  return {
    gateMode: mode,
    allowed: false,
    reason: 'requires_invite',
    requiresSignIn: params.isGuest,
    canRedeemInvite: true,
    allowlisted: false,
    hasInvite: false,
    hasRealPaidBalance: false,
  }
}
