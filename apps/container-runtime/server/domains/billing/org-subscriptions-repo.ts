import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  DEFAULT_ROLLING_WINDOW_SECONDS,
  PlanCatalogEntrySchema,
  resolveDefaultBillingCycleDays,
  type BillingAccountMember,
  type BillingMemberRole,
  type BillingSubscription,
  type CreditAccount,
  type CreditLedgerEntry,
  type OrganizationUsageBreakdown,
  type PlanCatalogEntry,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  buildImmutablePlanSnapshot,
  computeInitialNextResetAt,
} from './plan-catalog-repo.ts'
import { clearFrozenUnpaidTrialsOnPaidFundingTx } from './trial-grants-repo.ts'
import {
  mapBillingAccountMember,
  mapBillingAccountRow,
  mapBillingSubscription,
  mapCreditAccount,
  mapCreditLedgerEntry,
} from '../shared/mappers.ts'
import {
  currentBillingPeriodKey,
  type BillingAccountRow,
  type StoreDomainContext,
} from '../shared/types.ts'

const AddOrganizationMemberInputSchema = z.object({
  subject: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128).optional(),
  role: z.enum(['admin', 'member']).default('member'),
  monthlyTokenLimit: z.number().int().nonnegative().nullable().optional(),
})

const UpdateOrganizationMemberInputSchema = z.object({
  displayName: z.string().trim().min(1).max(128).nullable().optional(),
  role: z.enum(['admin', 'member']).optional(),
  monthlyTokenLimit: z.number().int().nonnegative().nullable().optional(),
  status: z.enum(['active', 'disabled']).optional(),
})

const SubscribeMonthlyPlanInputSchema = z.object({
  planId: z.string().trim().min(1).max(64),
  billingAccountId: z.string().trim().min(1).max(128).optional(),
  simulated: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

const TopUpOrganizationInputSchema = z.object({
  amountCredits: z.number().int().positive(),
  reason: z.string().trim().min(1).max(400).optional(),
  simulated: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export class OrgSubscriptionsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async requireOrgMembershipTx(
    client: Pool | PoolClient,
    orgId: string,
    callerSubject: string,
    requireAdmin: boolean,
  ): Promise<{ org: BillingAccountRow; callerRole: BillingMemberRole }> {
    const { rows } = await client.query(
      `SELECT a.*, m.role AS caller_role, m.status AS caller_status
       FROM billing_accounts a
       LEFT JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $2
       WHERE a.id = $1 AND a.type = 'organization'`,
      [orgId, callerSubject],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'organization_not_found', `Organization not found: ${orgId}`)
    }
    if (!row.caller_role || row.caller_status !== 'active') {
      throw new HttpError(403, 'forbidden', 'You are not an active member of this organization')
    }
    const callerRole = row.caller_role as BillingMemberRole
    if (requireAdmin && callerRole !== 'owner' && callerRole !== 'admin') {
      throw new HttpError(
        403,
        'org_admin_required',
        'Only organization owner or admin can manage members and billing settings',
      )
    }
    return { org: mapBillingAccountRow(row), callerRole }
  }

  async listOrganizationMembers(
    callerSubject: string,
    orgId: string,
    periodKey = currentBillingPeriodKey(),
  ): Promise<{ organizationId: string; periodKey: string; members: BillingAccountMember[] }> {
    await this.requireOrgMembershipTx(this.ctx.pool, orgId, callerSubject, false)
    const { rows } = await this.ctx.pool.query(
      `SELECT m.*,
              COALESCE(u.billable_tokens, 0) AS period_billable_tokens,
              COALESCE(u.overage_credits_charged, 0) AS period_overage_credits_charged
       FROM billing_account_members m
       LEFT JOIN billing_member_period_usage u
         ON u.billing_account_id = m.billing_account_id
        AND u.subject = m.subject
        AND u.period_key = $2
       WHERE m.billing_account_id = $1
       ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC`,
      [orgId, periodKey],
    )
    return {
      organizationId: orgId,
      periodKey,
      members: rows.map(mapBillingAccountMember),
    }
  }

  async addOrganizationMember(
    callerSubject: string,
    orgId: string,
    rawBody: unknown,
  ): Promise<{ member: BillingAccountMember }> {
    const body = AddOrganizationMemberInputSchema.parse(rawBody)
    const periodKey = currentBillingPeriodKey()

    const member = await withTransaction(this.ctx.pool, async (client) => {
      await this.requireOrgMembershipTx(client, orgId, callerSubject, true)

      // Allow referencing either exact subject or a local_account username
      let targetSubject = body.subject
      let inferredDisplayName = body.displayName ?? null
      const acctMatch = await client.query(
        `SELECT subject, display_name FROM customer_accounts WHERE username = $1 OR subject = $1 LIMIT 1`,
        [body.subject],
      )
      if (acctMatch.rows[0]) {
        targetSubject = String(acctMatch.rows[0].subject)
        if (!inferredDisplayName && acctMatch.rows[0].display_name) {
          inferredDisplayName = String(acctMatch.rows[0].display_name)
        }
      }

      const existing = await client.query(
        `SELECT role FROM billing_account_members WHERE billing_account_id = $1 AND subject = $2`,
        [orgId, targetSubject],
      )
      if (existing.rows[0]?.role === 'owner') {
        throw new HttpError(409, 'cannot_modify_owner', 'Organization owner already belongs to this account')
      }

      const limitVal = body.monthlyTokenLimit !== undefined ? body.monthlyTokenLimit : null
      await client.query(
        `INSERT INTO billing_account_members (
           billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())
         ON CONFLICT (billing_account_id, subject) DO UPDATE
         SET display_name = COALESCE(EXCLUDED.display_name, billing_account_members.display_name),
             role = EXCLUDED.role,
             monthly_token_limit = EXCLUDED.monthly_token_limit,
             status = 'active',
             updated_at = NOW()`,
        [orgId, targetSubject, inferredDisplayName, body.role, limitVal],
      )

      const { rows } = await client.query(
        `SELECT m.*,
                COALESCE(u.billable_tokens, 0) AS period_billable_tokens,
                COALESCE(u.overage_credits_charged, 0) AS period_overage_credits_charged
         FROM billing_account_members m
         LEFT JOIN billing_member_period_usage u
           ON u.billing_account_id = m.billing_account_id
          AND u.subject = m.subject
          AND u.period_key = $3
         WHERE m.billing_account_id = $1 AND m.subject = $2`,
        [orgId, targetSubject, periodKey],
      )
      return mapBillingAccountMember(rows[0]!)
    })

    return { member }
  }

  async updateOrganizationMember(
    callerSubject: string,
    orgId: string,
    memberSubject: string,
    rawBody: unknown,
  ): Promise<{
    member: BillingAccountMember
    unblockedProjects: Array<{ projectId: string; usageSummary: ProjectUsageSummary }>
  }> {
    const body = UpdateOrganizationMemberInputSchema.parse(rawBody)
    const periodKey = currentBillingPeriodKey()

    const member = await withTransaction(this.ctx.pool, async (client) => {
      await this.requireOrgMembershipTx(client, orgId, callerSubject, true)

      const existingRes = await client.query(
        `SELECT * FROM billing_account_members
         WHERE billing_account_id = $1 AND subject = $2
         FOR UPDATE`,
        [orgId, memberSubject],
      )
      if (!existingRes.rows[0]) {
        throw new HttpError(404, 'member_not_found', `Organization member not found: ${memberSubject}`)
      }
      const existing = existingRes.rows[0]
      if (existing.role === 'owner') {
        if (body.role !== undefined || body.status === 'disabled') {
          throw new HttpError(409, 'cannot_demote_owner', 'Cannot change role or disable organization owner')
        }
      }

      const nextRole = body.role ?? String(existing.role)
      const nextStatus = body.status ?? String(existing.status)
      const nextDisplayName =
        body.displayName !== undefined
          ? body.displayName
          : existing.display_name !== null
            ? String(existing.display_name)
            : null
      const nextLimit =
        body.monthlyTokenLimit !== undefined
          ? body.monthlyTokenLimit
          : existing.monthly_token_limit !== null && existing.monthly_token_limit !== undefined
            ? Number(existing.monthly_token_limit)
            : null

      await client.query(
        `UPDATE billing_account_members
         SET role = $3,
             status = $4,
             display_name = $5,
             monthly_token_limit = $6,
             updated_at = NOW()
         WHERE billing_account_id = $1 AND subject = $2`,
        [orgId, memberSubject, nextRole, nextStatus, nextDisplayName, nextLimit],
      )

      const { rows } = await client.query(
        `SELECT m.*,
                COALESCE(u.billable_tokens, 0) AS period_billable_tokens,
                COALESCE(u.overage_credits_charged, 0) AS period_overage_credits_charged
         FROM billing_account_members m
         LEFT JOIN billing_member_period_usage u
           ON u.billing_account_id = m.billing_account_id
          AND u.subject = m.subject
          AND u.period_key = $3
         WHERE m.billing_account_id = $1 AND m.subject = $2`,
        [orgId, memberSubject, periodKey],
      )
      return mapBillingAccountMember(rows[0]!)
    })

    const unblockedProjects = await this.ctx.reconcileBlockedProjectsForMember(orgId, memberSubject)
    return { member, unblockedProjects }
  }

  async getOrganizationUsage(
    callerSubject: string,
    orgId: string,
    periodKey = currentBillingPeriodKey(),
  ): Promise<OrganizationUsageBreakdown> {
    if (!/^\d{4}-\d{2}$/.test(periodKey)) {
      throw new HttpError(400, 'invalid_period', 'period must be in YYYY-MM format')
    }
    const { org } = await this.requireOrgMembershipTx(this.ctx.pool, orgId, callerSubject, false)
    const walletRes = await this.ctx.pool.query(
      `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1`,
      [org.walletSubject],
    )
    const sub = await this.ctx.getActiveSubscriptionTx(this.ctx.pool, org.id, false)
    const membersRes = await this.listOrganizationMembers(callerSubject, orgId, periodKey)

    let totalBillableTokens = 0
    let totalOverageCreditsCharged = 0
    for (const m of membersRes.members) {
      totalBillableTokens += m.monthlyTokensUsed
      totalOverageCreditsCharged += m.monthlyOverageCreditsCharged
    }

    return {
      organizationId: org.id,
      organizationName: org.name,
      periodKey,
      totalBillableTokens,
      totalOverageCreditsCharged,
      balanceCredits: walletRes.rows[0] ? Number(walletRes.rows[0].balance_credits ?? 0) : 0,
      heldCredits: walletRes.rows[0] ? Number(walletRes.rows[0].held_credits ?? 0) : 0,
      activeSubscription: sub,
      members: membersRes.members,
    }
  }

  async topUpOrganization(
    orgId: string,
    input: {
      callerSubject?: string | null
      isAdminOrBridge: boolean
      allowSimulated: boolean
      rawBody: unknown
    },
  ): Promise<{
    account: CreditAccount
    entry: CreditLedgerEntry
    unblockedProjects: Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  }> {
    const body = TopUpOrganizationInputSchema.parse(input.rawBody)

    const orgRes = await this.ctx.pool.query(
      `SELECT * FROM billing_accounts WHERE id = $1 AND type = 'organization'`,
      [orgId],
    )
    if (!orgRes.rows[0]) {
      throw new HttpError(404, 'organization_not_found', `Organization not found: ${orgId}`)
    }
    const org = mapBillingAccountRow(orgRes.rows[0])

    if (!input.isAdminOrBridge) {
      if (!input.callerSubject) {
        throw new HttpError(401, 'unauthorized', 'Authentication required')
      }
      await this.requireOrgMembershipTx(this.ctx.pool, orgId, input.callerSubject, true)
      if (!input.allowSimulated) {
        throw new HttpError(
          403,
          'dev_simulated_payment_disabled',
          'Direct organization self top-up is disabled on this runtime',
        )
      }
    }

    const depositType: 'grant' | 'topup' = input.isAdminOrBridge ? 'grant' : 'topup'
    const reason =
      body.reason?.trim() ||
      (input.isAdminOrBridge
        ? `企业统一账户赠金（${org.name}）`
        : `企业统一账户模拟充值（${org.name}）`)
    const idemKey = body.idempotencyKey?.trim() || `org_topup_${randomUUID()}`

    const deposited = await withTransaction(this.ctx.pool, (client) =>
      this.ctx.applyCreditDepositTx(client, org.walletSubject, depositType, body.amountCredits, reason, idemKey, {
        billingAccountId: org.id,
        actorSubject: input.callerSubject ?? 'admin',
      }),
    )

    const unblockedProjects = await this.ctx.reconcileBlockedProjectsForBillingAccount(org.id)
    if (unblockedProjects.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.ctx.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        org.walletSubject,
      ])
      if (accRes.rows[0]) {
        return {
          account: mapCreditAccount(accRes.rows[0]),
          entry: deposited.entry,
          unblockedProjects,
        }
      }
    }
    return {
      account: deposited.account,
      entry: deposited.entry,
      unblockedProjects,
    }
  }

  async subscribeToMonthlyPlan(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
    options: { allowSimulated: boolean },
  ): Promise<{
    subscription: BillingSubscription
    account: CreditAccount
    ledgerEntry: CreditLedgerEntry | null
    unblockedProjects: Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  }> {
    const body = SubscribeMonthlyPlanInputSchema.parse(rawBody)
    const plan = this.ctx.findMonthlyPlan(body.planId)
    if (!plan) {
      throw new HttpError(404, 'plan_not_found', `Monthly plan not found: ${body.planId}`)
    }

    const txRes = await withTransaction(this.ctx.pool, async (client) => {
      let targetAccount: BillingAccountRow
      if (body.billingAccountId) {
        await this.ctx.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true })
        const accRes = await client.query(
          `SELECT a.*, m.role AS member_role, m.status AS member_status
           FROM billing_accounts a
           INNER JOIN billing_account_members m
             ON m.billing_account_id = a.id AND m.subject = $2
           WHERE a.id = $1 AND m.status = 'active'`,
          [body.billingAccountId, subject],
        )
        if (!accRes.rows[0]) {
          throw new HttpError(403, 'forbidden', 'Target billing account not found or access denied')
        }
        targetAccount = mapBillingAccountRow(accRes.rows[0])
        if (
          targetAccount.type === 'organization' &&
          accRes.rows[0].member_role !== 'owner' &&
          accRes.rows[0].member_role !== 'admin'
        ) {
          throw new HttpError(
            403,
            'org_admin_required',
            'Only organization owner or admin can purchase or renew a monthly plan',
          )
        }
      } else {
        const active = await this.ctx.resolveActiveBillingAccountTx(client, subject, displayName, {
          grantStarter: true,
        })
        targetAccount = active.account
        if (
          targetAccount.type === 'organization' &&
          active.memberRole !== 'owner' &&
          active.memberRole !== 'admin'
        ) {
          throw new HttpError(
            403,
            'org_admin_required',
            'Only organization owner or admin can purchase or renew a monthly plan',
          )
        }
      }

      const walletSubject = targetAccount.walletSubject
      const idemKey = body.idempotencyKey ? `sub:${body.idempotencyKey}` : `sub:${randomUUID()}`

      // Lock Order: billing_subscriptions BEFORE credit_accounts
      const existingSub = await this.ctx.getActiveSubscriptionTx(client, targetAccount.id, true)
      const acc = await this.ctx.ensureCreditAccountTx(client, walletSubject)

      if (body.idempotencyKey) {
        const dupLedger = await client.query(
          `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
          [walletSubject, idemKey],
        )
        if (dupLedger.rows[0] && existingSub) {
          return {
            billingAccountId: targetAccount.id,
            subscription: existingSub,
            account: acc,
            ledgerEntry: mapCreditLedgerEntry(dupLedger.rows[0]),
            deduplicated: true,
          }
        }
      }

      let updatedAccount = acc
      let ledgerEntry: CreditLedgerEntry | null = null

      if (plan.priceCredits > 0) {
        if (body.simulated) {
          if (!options.allowSimulated) {
            throw new HttpError(
              403,
              'dev_simulated_payment_disabled',
              'Simulated monthly plan payment is disabled on this runtime',
            )
          }
          const shortfall = Math.max(0, plan.priceCredits - updatedAccount.balanceCredits)
          if (shortfall > 0) {
            const topped = await this.ctx.applyCreditDepositTx(
              client,
              walletSubject,
              'topup',
              shortfall,
              `模拟支付充值（开通 ${plan.label}）`,
              `simtopup:${idemKey}`,
              { billingAccountId: targetAccount.id, planId: plan.id, actorSubject: subject },
            )
            updatedAccount = topped.account
          }
        }

        const charged = await this.ctx.chargeCreditsTx(client, {
          subject: walletSubject,
          amountCredits: plan.priceCredits,
          ledgerType: 'subscription',
          reason: `开通/续费月卡：${plan.label}`,
          idempotencyKey: idemKey,
          metadata: {
            planId: plan.id,
            planLabel: plan.label,
            monthlyTokens: plan.monthlyTokens,
            billingAccountId: targetAccount.id,
            actorSubject: subject,
          },
        })
        updatedAccount = charged.account
        ledgerEntry = charged.entry
        await clearFrozenUnpaidTrialsOnPaidFundingTx(client, subject, targetAccount.id)
      }

      // Freeze buy-time immutable PlanSnapshot so future catalog/price edits never corrupt running subscriptions
      const catalogEntry: PlanCatalogEntry =
        this.ctx.findPlanCatalogEntry?.(plan.id) ??
        PlanCatalogEntrySchema.parse({
          planId: plan.id,
          label: plan.label,
          summary: plan.summary,
          scope: 'app_scoped',
          planKind: 'monthly_pool',
          priceFen: plan.priceCredits,
          priceCredits: plan.priceCredits,
          billingCycleDays: 30,
          resetPolicy: 'monthly_cycle',
          poolPoints: 0,
          monthlyTokens: plan.monthlyTokens,
          waiveOutcomeFee: plan.waiveOutcomeFee,
          allowImmediateUpload: plan.allowImmediateUpload,
          entitlements:
            plan.maxActiveProjects !== undefined
              ? { maxActiveProjects: plan.maxActiveProjects }
              : {},
        })

      // Additive 90-day top-up packs (`project_pack`) coexist alongside active weekly/monthly plans!
      // Conversely, activating a new recurring plan never cancels an existing 90-day `project_pack`.
      const isAdditivePack = catalogEntry.planKind === 'project_pack'
      let carryRemaining = 0
      if (existingSub && !isAdditivePack && existingSub.planKind !== 'project_pack') {
        const existingIsTrial =
          existingSub.planKind === 'trial_welcome' || existingSub.planKind === 'referral_trial'
        carryRemaining = existingIsTrial
          ? 0
          : Math.max(0, existingSub.monthlyTokensTotal - existingSub.monthlyTokensUsed)
        await client.query(
          `UPDATE billing_subscriptions SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
          [existingSub.id],
        )
      }

      const planSnapshot = buildImmutablePlanSnapshot(catalogEntry)
      const cycleDays =
        catalogEntry.billingCycleDays ??
        resolveDefaultBillingCycleDays(catalogEntry.planKind, catalogEntry.resetPolicy)
      const poolUnit: 'points' | 'billable_tokens' =
        catalogEntry.poolPoints > 0 ? 'points' : 'billable_tokens'
      // Anchor period_start, period_end, and initialNextResetAt to the exact same wall-clock ms so
      // 28-day weekly-rolling plans execute exact 4 × 7d windows (resets on days 7, 14, 21; expire day 28).
      const activatedAt = new Date()
      const periodEnd = new Date(activatedAt.getTime() + cycleDays * 86_400_000)
      const initialNextResetAt = computeInitialNextResetAt(
        catalogEntry.resetPolicy,
        activatedAt,
        periodEnd,
      )
      const windowCapPoints =
        catalogEntry.windowCapPoints !== null &&
        catalogEntry.windowCapPoints !== undefined &&
        catalogEntry.windowCapPoints > 0
          ? catalogEntry.windowCapPoints
          : null
      const windowSeconds =
        windowCapPoints !== null
          ? (catalogEntry.windowSeconds ?? DEFAULT_ROLLING_WINDOW_SECONDS)
          : null

      const subId = `sub_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const totalTokens = plan.monthlyTokens + carryRemaining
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
           $5, 0, $6,
           $7, $8, $9, $10,
           $11, 0,
           $12, 0,
           NULL, $13::timestamptz,
           $14, $15, 0,
           NULL, NULL,
           $16::jsonb,
           $17::timestamptz, $18::timestamptz, NOW(), NOW()
         )
         RETURNING *`,
        [
          subId,
          targetAccount.id,
          plan.id,
          plan.label,
          totalTokens,
          plan.priceCredits,
          catalogEntry.scope,
          catalogEntry.planKind,
          catalogEntry.resetPolicy,
          poolUnit,
          catalogEntry.poolPoints,
          catalogEntry.workerPoolCapPoints,
          initialNextResetAt ? initialNextResetAt.toISOString() : null,
          windowSeconds,
          windowCapPoints,
          JSON.stringify(planSnapshot),
          activatedAt.toISOString(),
          periodEnd.toISOString(),
        ],
      )

      // Unlock open consult projects for this billing account if plan allows immediate upload
      if (plan.allowImmediateUpload) {
        if (targetAccount.type === 'personal') {
          await client.query(
            `UPDATE projects
             SET upload_unlocked = TRUE,
                 payment_status = CASE WHEN payment_status = 'unpaid' AND $3 THEN 'waived' ELSE payment_status END,
                 updated_at = NOW()
             WHERE (billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
               AND purged_at IS NULL
               AND status NOT IN ('cancelled', 'completed')
               AND upload_unlocked = FALSE`,
            [targetAccount.id, targetAccount.ownerSubject, plan.waiveOutcomeFee],
          )
        } else {
          await client.query(
            `UPDATE projects
             SET upload_unlocked = TRUE,
                 payment_status = CASE WHEN payment_status = 'unpaid' AND $2 THEN 'waived' ELSE payment_status END,
                 updated_at = NOW()
             WHERE billing_account_id = $1
               AND purged_at IS NULL
               AND status NOT IN ('cancelled', 'completed')
               AND upload_unlocked = FALSE`,
            [targetAccount.id, plan.waiveOutcomeFee],
          )
        }
      }

      return {
        billingAccountId: targetAccount.id,
        subscription: mapBillingSubscription(subRows[0]!),
        account: updatedAccount,
        ledgerEntry,
        deduplicated: false,
      }
    })

    const unblockedProjects = txRes.deduplicated
      ? []
      : await this.ctx.reconcileBlockedProjectsForBillingAccount(txRes.billingAccountId)

    return {
      subscription: txRes.subscription,
      account: txRes.account,
      ledgerEntry: txRes.ledgerEntry,
      unblockedProjects,
    }
  }

}
