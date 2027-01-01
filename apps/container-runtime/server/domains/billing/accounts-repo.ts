import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type {
  BillingAccountSummary,
  BillingMemberRole,
  BillingMemberStatus,
  BillingMode,
  BillingSubscription,
  ContainerDefinition,
  CreditAccount,
  CreditLedgerEntry,
  LaneQuotaSummary,
  LaneUsageMetrics,
  MonthlyPlanDefinition,
  UsageQuotaPolicy,
  WorkerQuotaState,
} from '@agentrouter-top/container-protocol'
import { evaluateUsageQuotaState } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { loadLocalActiveLanePoolsTx } from './billing-authority-helpers.ts'
import {
  EMPTY_ACTIVE_LEASE_TOTALS,
  buildAccountBillingLaneQuota,
  buildLocalSubscriptionLanePools,
  clearBlockedStatusIfPoolsHaveRemaining,
  computeWalletTargetReserveCredits,
  isPointsPoolSubscription,
  parseUsageByLane,
} from './lane-quota-engine.ts'
import {
  mapBillingAccountRow,
  mapBillingSubscription,
  mapCreditAccount,
  mapCreditHold,
  mapCreditLedgerEntry,
  toIso,
} from '../shared/mappers.ts'
import {
  currentBillingPeriodKey,
  personalBillingAccountIdFor,
  type BillingAccountRow,
  type CreditStatusResult,
  type ProjectBillingOverlay,
  type ResolvedProjectBillingContext,
  type StoreDomainContext,
} from '../shared/types.ts'

const CreateOrganizationInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  switchContext: z.boolean().default(true),
})

const SwitchBillingContextInputSchema = z.object({
  billingAccountId: z.string().trim().min(1).max(128),
})

const SetWalletOverflowInputSchema = z.object({
  enabled: z.boolean().default(true),
  billingAccountId: z.string().trim().min(1).max(128).optional(),
})

export interface BillingProjectUsageRow {
  projectId: string
  title: string
  status: string
  turnCount: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  billableTokens: number
  chargedCredits: number
  frontdeskBillableTokens: number
  workerBillableTokens: number
  frontdeskCreditsCharged: number
  workerCreditsCharged: number
  workerArrearsCredits: number
  workerQuotaState: WorkerQuotaState
  usageByLane: Record<string, LaneUsageMetrics>
  updatedAt: string
}

export class BillingAccountsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async ensurePersonalBillingAccount(
    subject: string,
    displayName?: string | null,
    options: { grantStarter?: boolean; bypassGuestGateCheck?: boolean } = {},
  ): Promise<BillingAccountRow> {
    return withTransaction(this.ctx.pool, (client) =>
      this.ensurePersonalBillingAccountTx(client, subject, displayName, {
        grantStarter: options.grantStarter ?? true,
        bypassGuestGateCheck: options.bypassGuestGateCheck ?? false,
      }),
    )
  }

  async grantStarterCreditsOnInviteRedemption(
    subject: string,
    displayName?: string | null,
  ): Promise<void> {
    const starterGrant = this.ctx.container.pricingPolicy?.starterGrantCredits ?? 0
    if (!this.ctx.autoGrantStarterCredits || starterGrant <= 0) return
    await this.ensurePersonalBillingAccount(subject, displayName, {
      grantStarter: true,
      bypassGuestGateCheck: true,
    })
    await this.ctx.reconcileBlockedProjectsForSubject(subject)
  }

  async ensurePersonalBillingAccountTx(
    client: PoolClient,
    subject: string,
    displayName?: string | null,
    options: { grantStarter?: boolean; bypassGuestGateCheck?: boolean } = {},
  ): Promise<BillingAccountRow> {
    const personalId = personalBillingAccountIdFor(subject)
    const accountName = displayName?.trim() ? `${displayName.trim()}（个人账户）` : '个人账户'
    await client.query(
      `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, created_at, updated_at)
       VALUES ($1, 'personal', $2, $3, $3, NOW(), NOW())
       ON CONFLICT (wallet_subject) DO NOTHING`,
      [personalId, accountName, subject],
    )
    const { rows } = await client.query(
      `SELECT * FROM billing_accounts WHERE wallet_subject = $1`,
      [subject],
    )
    const account = mapBillingAccountRow(rows[0]!)
    await client.query(
      `INSERT INTO billing_account_members (
         billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
       ) VALUES ($1, $2, $3, 'owner', NULL, 'active', NOW(), NOW())
       ON CONFLICT (billing_account_id, subject) DO NOTHING`,
      [account.id, subject, displayName?.trim() || null],
    )

    await this.ctx.ensureCreditAccountTx(client, subject)
    const skipGuestStarter =
      !options.bypassGuestGateCheck &&
      this.ctx.aiAccessGateMode !== 'open' &&
      subject.startsWith('gst_')
    if (options.grantStarter !== false && this.ctx.autoGrantStarterCredits && !skipGuestStarter) {
      const starterGrant = this.ctx.container.pricingPolicy?.starterGrantCredits ?? 0
      if (starterGrant > 0) {
        await this.ctx.applyCreditDepositTx(
          client,
          subject,
          'grant',
          starterGrant,
          '新用户体验赠金',
          `starter-grant:${subject}`,
          { billingAccountId: account.id, starterGrant: true },
        )
      }
    }

    return account
  }

  async getActiveSubscriptionTx(
    client: PoolClient | Pool,
    billingAccountId: string,
    forUpdate = false,
  ): Promise<BillingSubscription | null> {
    const sql = `SELECT * FROM billing_subscriptions
       WHERE billing_account_id = $1
         AND status = 'active'
         AND period_end > NOW()
       ORDER BY CASE
         WHEN COALESCE(plan_kind, 'monthly_pool') IN ('trial_welcome', 'referral_trial') THEN 2
         WHEN COALESCE(plan_kind, 'monthly_pool') = 'project_pack' THEN 1
         ELSE 0
       END ASC, period_end DESC
       LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`
    const { rows } = await client.query(sql, [billingAccountId])
    return rows[0] ? mapBillingSubscription(rows[0]) : null
  }

  async resolveActiveBillingAccountTx(
    client: PoolClient,
    subject: string,
    displayName?: string | null,
    options: { grantStarter?: boolean } = {},
  ): Promise<{
    account: BillingAccountRow
    memberRole: BillingMemberRole
    memberStatus: BillingMemberStatus
    memberMonthlyTokenLimit: number | null
  }> {
    const personal = await this.ensurePersonalBillingAccountTx(client, subject, displayName, options)
    const ctxRes = await client.query(
      `SELECT active_billing_account_id FROM user_billing_context WHERE subject = $1`,
      [subject],
    )
    const activeId = ctxRes.rows[0]?.active_billing_account_id
      ? String(ctxRes.rows[0].active_billing_account_id)
      : null
    if (activeId && activeId !== personal.id) {
      const accRes = await client.query(
        `SELECT a.*, m.role AS member_role, m.status AS member_status, m.monthly_token_limit
         FROM billing_accounts a
         INNER JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1 AND m.status = 'active'`,
        [activeId, subject],
      )
      if (accRes.rows[0]) {
        const row = accRes.rows[0]
        return {
          account: mapBillingAccountRow(row),
          memberRole: row.member_role as BillingMemberRole,
          memberStatus: row.member_status as BillingMemberStatus,
          memberMonthlyTokenLimit:
            row.monthly_token_limit !== null && row.monthly_token_limit !== undefined
              ? Number(row.monthly_token_limit)
              : null,
        }
      }
    }
    return {
      account: personal,
      memberRole: 'owner',
      memberStatus: 'active',
      memberMonthlyTokenLimit: null,
    }
  }

  /**
   * Resolve a project's billing account, optional locked active subscription, and organization member quota.
   * Strict lock order: callers hold `projects FOR UPDATE` FIRST; this locks `billing_subscriptions` SECOND;
   * callers then lock `credit_accounts` THIRD. Never calls `ensureCreditAccountTx` here!
   */
  async resolveProjectBillingContextTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    options: { lockSubscription?: boolean } = {},
  ): Promise<ResolvedProjectBillingContext> {
    const subject = String(projRow.subject)
    const periodKey = currentBillingPeriodKey()

    let account: BillingAccountRow
    if (projRow.billing_account_id) {
      const accRes = await client.query(`SELECT * FROM billing_accounts WHERE id = $1`, [
        String(projRow.billing_account_id),
      ])
      if (accRes.rows[0]) {
        account = mapBillingAccountRow(accRes.rows[0])
      } else {
        account = await this.ensurePersonalBillingAccountTx(client, subject, null, {
          grantStarter: false,
        })
      }
    } else {
      account = await this.ensurePersonalBillingAccountTx(client, subject, null, {
        grantStarter: false,
      })
    }

    const subscription = await this.getActiveSubscriptionTx(
      client,
      account.id,
      Boolean(options.lockSubscription),
    )
    const matchedPlan = subscription ? this.ctx.findMonthlyPlan(subscription.planId) : null

    let memberRole: BillingMemberRole = 'owner'
    let memberStatus: BillingMemberStatus = 'active'
    let memberMonthlyTokenLimit: number | null = null
    let memberMonthlyTokensUsed = 0

    if (account.type === 'organization') {
      const memRes = await client.query(
        `SELECT role, status, monthly_token_limit
         FROM billing_account_members
         WHERE billing_account_id = $1 AND subject = $2`,
        [account.id, subject],
      )
      if (memRes.rows[0]) {
        memberRole = memRes.rows[0].role as BillingMemberRole
        memberStatus = memRes.rows[0].status as BillingMemberStatus
        memberMonthlyTokenLimit =
          memRes.rows[0].monthly_token_limit !== null &&
          memRes.rows[0].monthly_token_limit !== undefined
            ? Number(memRes.rows[0].monthly_token_limit)
            : null
      }
      const useRes = await client.query(
        `SELECT billable_tokens
         FROM billing_member_period_usage
         WHERE billing_account_id = $1 AND subject = $2 AND period_key = $3`,
        [account.id, subject, periodKey],
      )
      if (useRes.rows[0]) {
        memberMonthlyTokensUsed = Number(useRes.rows[0].billable_tokens ?? 0)
      }
    }

    return {
      account,
      walletSubject: account.walletSubject,
      subscription,
      matchedPlan,
      memberRole,
      memberStatus,
      memberMonthlyTokenLimit,
      memberMonthlyTokensUsed,
      periodKey,
    }
  }

  buildBillingOverlayFromContext(
    ctx: ResolvedProjectBillingContext,
    overrides?: {
      monthlyPassTokensUsed?: number
      memberMonthlyTokensUsed?: number
      availableBalanceCredits?: number
      allowWalletDraw?: boolean
    },
  ): ProjectBillingOverlay {
    const subIsPoints = isPointsPoolSubscription(ctx.subscription)
    const subPools = buildLocalSubscriptionLanePools(ctx.subscription)
    return {
      billingMode: this.ctx.getBillingMode(),
      payerType: ctx.account.type,
      payerAccountId: ctx.account.id,
      payerName: ctx.account.name,
      monthlyPassTokensTotal: ctx.subscription && !subIsPoints ? ctx.subscription.monthlyTokensTotal : null,
      monthlyPassTokensUsed:
        ctx.subscription && !subIsPoints
          ? (overrides?.monthlyPassTokensUsed ?? ctx.subscription.monthlyTokensUsed)
          : 0,
      monthlyPassPlanLabel: ctx.subscription ? ctx.subscription.planLabel : null,
      ...(subPools ? { pools: subPools } : {}),
      ...(ctx.account.type === 'organization'
        ? {
            memberMonthlyTokenLimit: ctx.memberMonthlyTokenLimit,
            memberMonthlyTokensUsed:
              overrides?.memberMonthlyTokensUsed ?? ctx.memberMonthlyTokensUsed,
          }
        : {}),
      ...(overrides?.availableBalanceCredits !== undefined
        ? { availableBalanceCredits: overrides.availableBalanceCredits }
        : {}),
      ...(overrides?.allowWalletDraw !== undefined
        ? { allowWalletDraw: overrides.allowWalletDraw }
        : {}),
    }
  }

  async buildBillingAccountSummary(
    client: Pool | PoolClient,
    account: BillingAccountRow,
    viewerSubject: string,
  ): Promise<BillingAccountSummary> {
    const periodKey = currentBillingPeriodKey()
    const walletRes = await client.query(
      `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1`,
      [account.walletSubject],
    )
    const sub = await this.getActiveSubscriptionTx(client, account.id, false)
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM billing_account_members
       WHERE billing_account_id = $1 AND status = 'active'`,
      [account.id],
    )
    const memRes = await client.query(
      `SELECT role, monthly_token_limit
       FROM billing_account_members
       WHERE billing_account_id = $1 AND subject = $2`,
      [account.id, viewerSubject],
    )
    const useRes = await client.query(
      `SELECT billable_tokens
       FROM billing_member_period_usage
       WHERE billing_account_id = $1 AND subject = $2 AND period_key = $3`,
      [account.id, viewerSubject, periodKey],
    )

    const balanceCredits = walletRes.rows[0] ? Number(walletRes.rows[0].balance_credits ?? 0) : 0
    const { policy: lanePolicy } = this.ctx.resolveLaneQuotaPolicy(account.laneQuotaOverride, {
      activePlanId: sub?.planId ?? null,
      activePlanLaneQuotaPolicy: sub?.planSnapshot?.laneQuotaPolicy ?? null,
    })
    const targetReserve = computeWalletTargetReserveCredits(
      balanceCredits,
      account.type,
      lanePolicy,
    )
    const frontdeskReserveCredits = Math.min(balanceCredits, targetReserve)
    const workerSpendableCredits = Math.max(0, balanceCredits - targetReserve)

    return {
      id: account.id,
      type: account.type,
      name: account.name,
      ownerSubject: account.ownerSubject,
      walletSubject: account.walletSubject,
      role: (memRes.rows[0]?.role as BillingMemberRole | undefined) ?? 'owner',
      balanceCredits,
      heldCredits: walletRes.rows[0] ? Number(walletRes.rows[0].held_credits ?? 0) : 0,
      frontdeskReserveCredits,
      workerSpendableCredits,
      activeSubscription: sub,
      memberCount: Number(countRes.rows[0]?.cnt ?? 1),
      memberMonthlyTokenLimit:
        memRes.rows[0]?.monthly_token_limit !== null &&
        memRes.rows[0]?.monthly_token_limit !== undefined
          ? Number(memRes.rows[0].monthly_token_limit)
          : null,
      memberMonthlyTokensUsed: useRes.rows[0] ? Number(useRes.rows[0].billable_tokens ?? 0) : 0,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  async listProjectUsageForSubject(
    subject: string,
    defaultWorkerQuotaState: WorkerQuotaState = 'available',
  ): Promise<BillingProjectUsageRow[]> {
    const { rows } = await this.ctx.pool.query(
      `SELECT id,
              title,
              status,
              quota_status,
              usage_turn_count,
              usage_input_tokens,
              usage_cache_read_tokens,
              usage_output_tokens,
              usage_billable_tokens,
              overage_credits_charged,
              usage_frontdesk_billable_tokens,
              usage_worker_billable_tokens,
              usage_frontdesk_credits_charged,
              usage_worker_credits_charged,
              usage_by_lane,
              worker_arrears_credits,
              worker_quota_paused_at,
              COALESCE(usage_updated_at, updated_at) AS usage_updated_at
       FROM projects
       WHERE subject = $1
         AND purged_at IS NULL
       ORDER BY COALESCE(usage_updated_at, updated_at) DESC
       LIMIT 100`,
      [subject],
    )

    // Zero-migration historical fallback for legacy projects with billable_tokens > 0 and 0 per-lane cols
    const legacyIds = rows
      .filter(
        (r) =>
          Number(r.usage_billable_tokens ?? 0) > 0 &&
          Number(r.usage_frontdesk_billable_tokens ?? 0) === 0 &&
          Number(r.usage_worker_billable_tokens ?? 0) === 0,
      )
      .map((r) => String(r.id))
    const legacyByProj = new Map<string, Record<string, LaneUsageMetrics>>()
    if (legacyIds.length > 0) {
      const fbRes = await this.ctx.pool.query(
        `SELECT project_id,
                COALESCE(lane, 'frontdesk') AS lane,
                COALESCE(SUM(billable_tokens), 0)::bigint AS billable_tokens,
                COALESCE(SUM(charged_credits), 0)::bigint AS charged_credits
         FROM project_usage_reports
         WHERE project_id = ANY($1::text[])
         GROUP BY project_id, COALESCE(lane, 'frontdesk')`,
        [legacyIds],
      )
      for (const r of fbRes.rows) {
        const pid = String(r.project_id)
        const map = legacyByProj.get(pid) ?? {}
        map[String(r.lane)] = {
          billableTokens: Math.max(0, Number(r.billable_tokens ?? 0)),
          creditsCharged: Math.max(0, Number(r.charged_credits ?? 0)),
          arrearsCredits: 0,
        }
        legacyByProj.set(pid, map)
      }
    }

    return rows.map((row) => {
      const projectId = String(row.id)
      const fallbackLanes = legacyByProj.get(projectId)
      const usageByLane = fallbackLanes
        ? fallbackLanes
        : parseUsageByLane(row.usage_by_lane, row)
      const fdTok = fallbackLanes
        ? (fallbackLanes.frontdesk?.billableTokens ?? 0)
        : Math.max(0, Number(row.usage_frontdesk_billable_tokens ?? 0) || 0)
      const wkTok = fallbackLanes
        ? (fallbackLanes.worker?.billableTokens ?? 0)
        : Math.max(0, Number(row.usage_worker_billable_tokens ?? 0) || 0)
      const fdCr = fallbackLanes
        ? (fallbackLanes.frontdesk?.creditsCharged ?? 0)
        : Math.max(0, Number(row.usage_frontdesk_credits_charged ?? 0) || 0)
      const wkCr = fallbackLanes
        ? (fallbackLanes.worker?.creditsCharged ?? 0)
        : Math.max(0, Number(row.usage_worker_credits_charged ?? 0) || 0)
      const workerArrearsCredits = Math.max(0, Number(row.worker_arrears_credits ?? 0) || 0)
      const qStatus = String(row.quota_status ?? 'normal')
      const projWorkerState: WorkerQuotaState =
        qStatus === 'blocked_insufficient_credits' ||
        qStatus === 'blocked_member_limit' ||
        qStatus === 'blocked_hard_cap'
          ? 'exhausted'
          : row.worker_quota_paused_at || workerArrearsCredits > 0
            ? 'reserve_only'
            : defaultWorkerQuotaState

      return {
        projectId,
        title: String(row.title ?? ''),
        status: String(row.status ?? 'open'),
        turnCount: Math.max(0, Number(row.usage_turn_count ?? 0) || 0),
        inputTokens: Math.max(0, Number(row.usage_input_tokens ?? 0) || 0),
        cacheReadTokens: Math.max(0, Number(row.usage_cache_read_tokens ?? 0) || 0),
        outputTokens: Math.max(0, Number(row.usage_output_tokens ?? 0) || 0),
        billableTokens: Math.max(0, Number(row.usage_billable_tokens ?? 0) || 0),
        chargedCredits: Math.max(0, Number(row.overage_credits_charged ?? 0) || 0),
        frontdeskBillableTokens: fdTok,
        workerBillableTokens: wkTok,
        frontdeskCreditsCharged: fdCr,
        workerCreditsCharged: wkCr,
        workerArrearsCredits,
        workerQuotaState: projWorkerState,
        usageByLane,
        updatedAt: toIso(row.usage_updated_at),
      }
    })
  }

  async getBillingSummary(
    subject: string,
    displayName?: string | null,
  ): Promise<{
    billingMode: BillingMode
    allowWalletDraw: boolean
    monthlyPassOnly: boolean
    allowOrganizationBilling: boolean
    creditsPerYuan: 100
    currency: 'CNY'
    frontdeskReserveCredits: number
    protectedFrontdeskFloor: number
    workerSpendableCredits: number
    workerQuotaState: WorkerQuotaState
    laneQuota: LaneQuotaSummary
    monthlyPlans: MonthlyPlanDefinition[]
    usageQuotaPolicy: UsageQuotaPolicy | null
    outcomeFees: ContainerDefinition['pricingPolicy'] extends infer P
      ? P extends { outcomeFees?: infer O }
        ? O | null
        : null
      : null
    activeAccount: BillingAccountSummary
    accounts: BillingAccountSummary[]
    activeWallet: CreditAccount
    activeLedger: CreditLedgerEntry[]
    projectUsage: BillingProjectUsageRow[]
  }> {
    const activeCtx = await withTransaction(this.ctx.pool, (client) =>
      this.resolveActiveBillingAccountTx(client, subject, displayName, { grantStarter: true }),
    )

    const { rows: acctRows } = await this.ctx.pool.query(
      `SELECT a.*
       FROM billing_accounts a
       INNER JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $1
       WHERE m.status = 'active'
       ORDER BY CASE WHEN a.type = 'personal' THEN 0 ELSE 1 END, a.created_at ASC`,
      [subject],
    )

    const accounts: BillingAccountSummary[] = []
    for (const r of acctRows) {
      accounts.push(
        await this.buildBillingAccountSummary(this.ctx.pool, mapBillingAccountRow(r), subject),
      )
    }
    const activeAccount =
      accounts.find((a) => a.id === activeCtx.account.id) ??
      (await this.buildBillingAccountSummary(this.ctx.pool, activeCtx.account, subject))

    const activeWalletStatus = await this.getCreditStatusForWalletSubject(activeAccount.walletSubject)
    const remoteSnap =
      this.ctx.billingAuthority && this.ctx.billingAuthority.mode !== 'standalone'
        ? await this.ctx.billingAuthority.getBillingSnapshot(subject, { billingAccountId: activeAccount.id })
        : null
    const allowWalletDraw = remoteSnap ? remoteSnap.wallet.allowWalletDraw !== false : (this.ctx.billingAuthority?.isWalletDrawAllowed?.() !== false)
    const effectiveBalanceCredits = !allowWalletDraw ? 0 : remoteSnap ? remoteSnap.wallet.effectiveTotalBalancePoints : activeAccount.balanceCredits
    const usageQuotaPolicy = this.ctx.getUsageQuotaPolicy()
    const { policy: lanePolicy, source: laneSource } = this.ctx.resolveLaneQuotaPolicy(
      activeCtx.account.laneQuotaOverride,
      {
        activePlanId: remoteSnap?.activePlan?.planId ?? activeAccount.activeSubscription?.planId ?? null,
        activePlanLaneQuotaPolicy:
          remoteSnap?.activePlan?.laneQuotaPolicySnapshot ?? activeAccount.activeSubscription?.planSnapshot?.laneQuotaPolicy ?? null,
      },
    )
    const leasesMap = await this.ctx.getActiveLeaseTotalsByWalletTx(this.ctx.pool, [activeAccount.walletSubject])
    const activeLeases = leasesMap.get(activeAccount.walletSubject) ?? EMPTY_ACTIVE_LEASE_TOTALS

    const activeSubIsPoints = isPointsPoolSubscription(activeAccount.activeSubscription)
    const localLanePools =
      !remoteSnap && this.ctx.billingAuthority
        ? await loadLocalActiveLanePoolsTx(this.ctx.pool, activeAccount.id, this.ctx.billingAuthority.appId)
        : undefined
    const effectivePools = remoteSnap?.pools?.length
      ? remoteSnap.pools
      : (localLanePools ?? buildLocalSubscriptionLanePools(activeAccount.activeSubscription))
    const evalSummary = clearBlockedStatusIfPoolsHaveRemaining(
      evaluateUsageQuotaState({
        policy: usageQuotaPolicy, billingMode: this.ctx.getBillingMode(), payerType: activeAccount.type, billableTokens: 0,
        monthlyPassTokensTotal: activeAccount.activeSubscription && !activeSubIsPoints ? activeAccount.activeSubscription.monthlyTokensTotal : null,
        monthlyPassTokensUsed: activeAccount.activeSubscription && !activeSubIsPoints ? activeAccount.activeSubscription.monthlyTokensUsed : 0,
        memberMonthlyTokenLimit: activeAccount.memberMonthlyTokenLimit,
        memberMonthlyTokensUsed: activeAccount.memberMonthlyTokensUsed,
        availableBalanceCredits: effectiveBalanceCredits,
      }),
      effectivePools,
    )
    const baseLaneInput = {
      payerType: activeAccount.type, balanceCredits: effectiveBalanceCredits, allowWalletDraw, usageQuotaPolicy, evalSummary,
      activeSubscription: activeAccount.activeSubscription, memberMonthlyTokenLimit: activeAccount.memberMonthlyTokenLimit,
      memberMonthlyTokensUsed: activeAccount.memberMonthlyTokensUsed, activeLeases, lanePolicy, laneSource,
      ...(effectivePools ? { pools: effectivePools } : {}),
    }
    const initialLaneQuota = buildAccountBillingLaneQuota(baseLaneInput)
    const projectUsage = await this.listProjectUsageForSubject(subject, initialLaneQuota.workerQuotaState)
    const aggPerLane: Record<string, LaneUsageMetrics> = {}
    let totalWorkerArrears = 0
    for (const p of projectUsage) {
      totalWorkerArrears += p.workerArrearsCredits
      for (const [laneKey, metrics] of Object.entries(p.usageByLane)) {
        const cur = aggPerLane[laneKey] ?? { billableTokens: 0, creditsCharged: 0, arrearsCredits: 0 }
        aggPerLane[laneKey] = { billableTokens: cur.billableTokens + metrics.billableTokens, creditsCharged: cur.creditsCharged + metrics.creditsCharged, arrearsCredits: cur.arrearsCredits + metrics.arrearsCredits }
      }
    }
    const laneQuota = buildAccountBillingLaneQuota({ ...baseLaneInput, workerArrearsCredits: totalWorkerArrears, perLaneUsage: aggPerLane })
    if (remoteSnap || !allowWalletDraw) {
      activeAccount.balanceCredits = effectiveBalanceCredits
      activeAccount.frontdeskReserveCredits = laneQuota.protectedFloorCredits
      activeAccount.workerSpendableCredits = laneQuota.workerSpendableCredits
    }

    return {
      billingMode: this.ctx.getBillingMode(),
      allowWalletDraw,
      monthlyPassOnly: !allowWalletDraw,
      allowOrganizationBilling: this.ctx.container.pricingPolicy?.allowOrganizationBilling ?? true,
      creditsPerYuan: 100,
      currency: 'CNY',
      frontdeskReserveCredits: laneQuota.targetReserveCredits,
      protectedFrontdeskFloor: laneQuota.protectedFloorCredits,
      workerSpendableCredits: laneQuota.workerSpendableCredits,
      workerQuotaState: laneQuota.workerQuotaState,
      laneQuota,
      monthlyPlans: this.ctx.getMonthlyPlans(),
      usageQuotaPolicy,
      outcomeFees: this.ctx.container.pricingPolicy?.outcomeFees ?? null,
      activeAccount,
      accounts,
      activeWallet: activeWalletStatus.account,
      activeLedger: activeWalletStatus.ledger,
      projectUsage,
    }
  }

  async getCreditStatusForWalletSubject(walletSubject: string): Promise<CreditStatusResult> {
    await this.ctx.pool.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
       VALUES ($1, 0, 0, 'CNY', 100, NOW())
       ON CONFLICT (subject) DO NOTHING`,
      [walletSubject],
    )
    const accRes = await this.ctx.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
      walletSubject,
    ])
    const holdsRes = await this.ctx.pool.query(
      `SELECT * FROM credit_holds WHERE subject = $1 ORDER BY created_at DESC`,
      [walletSubject],
    )
    const ledgerRes = await this.ctx.pool.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 ORDER BY created_at ASC`,
      [walletSubject],
    )
    return {
      account: mapCreditAccount(accRes.rows[0]!),
      holds: holdsRes.rows.map(mapCreditHold),
      ledger: ledgerRes.rows.map(mapCreditLedgerEntry),
    }
  }

  async resolveTopUpWalletSubject(
    callerSubject: string,
    billingAccountId?: string | null,
  ): Promise<string> {
    if (!billingAccountId) return callerSubject
    const { rows } = await this.ctx.pool.query(
      `SELECT a.wallet_subject, a.type, m.role, m.status
       FROM billing_accounts a
       INNER JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $2
       WHERE a.id = $1`,
      [billingAccountId, callerSubject],
    )
    const row = rows[0]
    if (!row || row.status !== 'active') {
      throw new HttpError(403, 'forbidden', 'Billing account not found or access denied')
    }
    if (row.type === 'organization' && row.role !== 'owner' && row.role !== 'admin') {
      throw new HttpError(
        403,
        'org_admin_required',
        'Only organization owner or admin can top up the unified organization wallet',
      )
    }
    return String(row.wallet_subject)
  }

  async createOrganization(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
  ): Promise<{ organization: BillingAccountSummary; activeAccountId: string }> {
    if (this.ctx.container.pricingPolicy?.allowOrganizationBilling === false) {
      throw new HttpError(
        403,
        'organization_billing_disabled',
        'Organization billing is disabled for this container',
      )
    }
    const body = CreateOrganizationInputSchema.parse(rawBody)

    const orgRow = await withTransaction(this.ctx.pool, async (client) => {
      await this.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true })

      const orgId = `org_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const walletSubject = `org:${orgId}`

      const { rows } = await client.query(
        `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, created_at, updated_at)
         VALUES ($1, 'organization', $2, $3, $4, NOW(), NOW())
         RETURNING *`,
        [orgId, body.name, subject, walletSubject],
      )
      await this.ctx.ensureCreditAccountTx(client, walletSubject)
      await client.query(
        `INSERT INTO billing_account_members (
           billing_account_id, subject, display_name, role, monthly_token_limit, status, created_at, updated_at
         ) VALUES ($1, $2, $3, 'owner', NULL, 'active', NOW(), NOW())`,
        [orgId, subject, displayName?.trim() || null],
      )

      if (body.switchContext) {
        await client.query(
          `INSERT INTO user_billing_context (subject, active_billing_account_id, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (subject) DO UPDATE
           SET active_billing_account_id = EXCLUDED.active_billing_account_id,
               updated_at = NOW()`,
          [subject, orgId],
        )
      }

      return mapBillingAccountRow(rows[0]!)
    })

    const organization = await this.buildBillingAccountSummary(this.ctx.pool, orgRow, subject)
    const activeCtx = await withTransaction(this.ctx.pool, (client) =>
      this.resolveActiveBillingAccountTx(client, subject, displayName, { grantStarter: false }),
    )
    return { organization, activeAccountId: activeCtx.account.id }
  }

  async switchBillingContext(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
  ): Promise<{ activeAccount: BillingAccountSummary }> {
    const body = SwitchBillingContextInputSchema.parse(rawBody)

    const accountRow = await withTransaction(this.ctx.pool, async (client) => {
      await this.ensurePersonalBillingAccountTx(client, subject, displayName, { grantStarter: true })

      const { rows } = await client.query(
        `SELECT a.*, m.status AS member_status
         FROM billing_accounts a
         INNER JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1`,
        [body.billingAccountId, subject],
      )
      if (!rows[0] || rows[0].member_status !== 'active') {
        throw new HttpError(
          403,
          'billing_account_forbidden',
          'Billing account does not exist or you are not an active member',
        )
      }

      await client.query(
        `INSERT INTO user_billing_context (subject, active_billing_account_id, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (subject) DO UPDATE
         SET active_billing_account_id = EXCLUDED.active_billing_account_id,
             updated_at = NOW()`,
        [subject, body.billingAccountId],
      )
      return mapBillingAccountRow(rows[0])
    })

    const activeAccount = await this.buildBillingAccountSummary(this.ctx.pool, accountRow, subject)
    return { activeAccount }
  }

  async setBillingAccountWalletOverflow(
    subject: string,
    displayName: string | null,
    rawBody: unknown,
  ): Promise<{
    billingAccountId: string
    autoPlatformOverflow: boolean
    activeAccount: BillingAccountSummary
  }> {
    const body = SetWalletOverflowInputSchema.parse(rawBody ?? {})
    if (body.enabled && this.ctx.billingAuthority?.isWalletDrawAllowed?.() === false) {
      throw new HttpError(
        403,
        'wallet_draw_disabled',
        'Wallet draw is disabled on this runtime (monthly pass only)',
      )
    }

    const updatedRow = await withTransaction(this.ctx.pool, async (client) => {
      const resolvedActive = await this.resolveActiveBillingAccountTx(client, subject, displayName, {
        grantStarter: false,
      })
      const targetAccountId = body.billingAccountId ?? resolvedActive.account.id
      const { rows } = await client.query(
        `SELECT a.*, m.role AS member_role, m.status AS member_status
         FROM billing_accounts a
         INNER JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1
         FOR UPDATE OF a`,
        [targetAccountId, subject],
      )
      const row = rows[0]
      if (!row || row.member_status !== 'active') {
        throw new HttpError(
          403,
          'billing_account_forbidden',
          'Billing account does not exist or you are not an active member',
        )
      }
      if (row.type === 'organization' && row.member_role !== 'owner' && row.member_role !== 'admin') {
        throw new HttpError(
          403,
          'org_admin_required',
          'Only organization owner or admin can update wallet overflow policy',
        )
      }
      const updateRes = await client.query(
        `UPDATE billing_accounts
         SET auto_platform_overflow = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [targetAccountId, body.enabled],
      )
      return mapBillingAccountRow(updateRes.rows[0]!)
    })

    const activeAccount = await this.buildBillingAccountSummary(this.ctx.pool, updatedRow, subject)
    return {
      billingAccountId: updatedRow.id,
      autoPlatformOverflow: updatedRow.autoPlatformOverflow !== false,
      activeAccount,
    }
  }

}
