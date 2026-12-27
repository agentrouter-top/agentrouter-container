// Atomic In-Flight Gated-Lane Soft-Leases (`worker_dispatch_leases`).
// Serializes concurrent worker launches under canonical Lock Order `#1 -> #2 -> #3 -> #4`
// (`projects -> billing_subscriptions -> credit_accounts -> worker_dispatch_leases`) with zero
// pre-deduction and zero synthetic credit_ledger rows.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  AcquireWorkerLeaseRequestSchema,
  ReleaseWorkerLeaseRequestSchema,
  computeTotalPoolWorkerAllowance,
  evaluateUsageQuotaState,
  type AcquireWorkerLeaseResponse,
  type LaneQuotaAccountSnapshot,
  type ProjectQuotaStatus,
  type ReleaseWorkerLeaseResponse,
  type WorkerLeasePoolSource,
} from '@agentrouter-top/container-protocol'
import { resolveProjectEffectiveReleaseMode } from '../../config.ts'
import { mergeAutoReleaseSubjectsFromOverrides } from '../operator/operator-overrides-query.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import {
  EMPTY_ACTIVE_LEASE_TOTALS,
  buildLaneQuotaSummary,
  classifyLane,
  evaluateLaneQuota,
  parseUsageByLane,
  resolveLaneQuotaMessages,
  type WalletActiveLeaseTotals,
} from './lane-quota-engine.ts'

export interface DailyCapForLaneInfo {
  effectiveCap: number
  used: number
  isFunded: boolean
  isPrivileged: boolean
}

export type DailyCapForLaneEvaluator = (
  subject: string,
  projectId: string,
  queryable?: Pool | PoolClient,
) => Promise<DailyCapForLaneInfo>

function utcDayStartIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
}

export class DualPoolLeasesDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async getActiveLeaseTotalsByWalletTx(
    queryable: Pool | PoolClient,
    walletSubjects: readonly string[],
  ): Promise<Map<string, WalletActiveLeaseTotals>> {
    const result = new Map<string, WalletActiveLeaseTotals>()
    if (walletSubjects.length === 0) return result
    const { rows } = await queryable.query(
      `SELECT wallet_subject,
              COUNT(*)::int AS active_worker_leases,
              COUNT(*) FILTER (WHERE pool_source = 'wallet')::int AS active_wallet_leases,
              COUNT(*) FILTER (WHERE pool_source = 'monthly_pass')::int AS active_pass_leases,
              COUNT(*) FILTER (WHERE pool_source = 'project_included')::int AS active_included_leases,
              COALESCE(SUM(reserved_credits), 0)::bigint AS active_leased_credits,
              COALESCE(SUM(reserved_tokens) FILTER (WHERE pool_source = 'monthly_pass'), 0)::bigint AS active_leased_pass_tokens,
              COALESCE(SUM(reserved_tokens) FILTER (WHERE pool_source = 'project_included'), 0)::bigint AS active_leased_included_tokens
       FROM worker_dispatch_leases
       WHERE wallet_subject = ANY($1::text[])
         AND status = 'active'
         AND expires_at > NOW()
       GROUP BY wallet_subject`,
      [[...walletSubjects]],
    )
    for (const row of rows) {
      result.set(String(row.wallet_subject), {
        activeWorkerLeases: Number(row.active_worker_leases ?? 0),
        activeWalletLeases: Number(row.active_wallet_leases ?? 0),
        activePassLeases: Number(row.active_pass_leases ?? 0),
        activeIncludedLeases: Number(row.active_included_leases ?? 0),
        activeLeasedCredits: Number(row.active_leased_credits ?? 0),
        activeLeasedPassTokens: Number(row.active_leased_pass_tokens ?? 0),
        activeLeasedIncludedTokens: Number(row.active_leased_included_tokens ?? 0),
      })
    }
    return result
  }

  async settleWorkerDispatchLeaseTx(
    client: PoolClient,
    projectId: string,
    dispatchId: string,
  ): Promise<boolean> {
    const cleanId = dispatchId.trim()
    if (!cleanId) return false
    const res = await client.query(
      `UPDATE worker_dispatch_leases
       SET status = 'settled', updated_at = NOW()
       WHERE project_id = $1 AND dispatch_id = $2 AND status = 'active'
       RETURNING id`,
      [projectId, cleanId],
    )
    return res.rows.length > 0
  }

  async releaseWorkerDispatchLease(
    projectId: string,
    dispatchId: string,
    rawBody?: unknown,
  ): Promise<ReleaseWorkerLeaseResponse> {
    if (rawBody !== undefined && rawBody !== null && typeof rawBody === 'object') {
      ReleaseWorkerLeaseRequestSchema.parse(rawBody)
    }
    const cleanId = dispatchId.trim()
    if (!cleanId) {
      throw new HttpError(400, 'invalid_dispatch_id', 'dispatchId is required')
    }
    // Single-statement atomic update strictly scoped to (project_id, dispatch_id) — zero other locks
    const res = await this.ctx.pool.query(
      `UPDATE worker_dispatch_leases
       SET status = 'released', updated_at = NOW()
       WHERE project_id = $1 AND dispatch_id = $2 AND status = 'active'
       RETURNING id`,
      [projectId, cleanId],
    )
    return {
      released: res.rows.length > 0,
      projectId,
      dispatchId: cleanId,
    }
  }

  private async queryPerLaneDailyTokensTx(
    client: PoolClient,
    subject: string,
    billingAccountId: string,
    lanes: readonly string[],
    defaultProtectedLane: string,
  ): Promise<Record<string, number>> {
    if (lanes.length === 0) return {}
    const dayStart = utcDayStartIso()
    const { rows } = await client.query(
      `SELECT COALESCE(lane, $5) AS lane,
              COALESCE(SUM(billable_tokens), 0)::bigint AS used
       FROM project_usage_reports
       WHERE (billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
         AND created_at >= $3::timestamptz
         AND COALESCE(lane, $5) = ANY($4::text[])
       GROUP BY COALESCE(lane, $5)`,
      [billingAccountId, subject, dayStart, [...lanes], defaultProtectedLane],
    )
    const map: Record<string, number> = {}
    for (const r of rows) {
      map[String(r.lane)] = Math.max(0, Number(r.used ?? 0))
    }
    return map
  }

  async acquireWorkerDispatchLease(
    projectId: string,
    rawBody: unknown,
    opts?: { dailyCapEvaluator?: DailyCapForLaneEvaluator },
  ): Promise<AcquireWorkerLeaseResponse> {
    const body = AcquireWorkerLeaseRequestSchema.parse(rawBody)
    const usageQuotaPolicy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()

    // Pre-fetch Store BillingSnapshot outside DB transaction so remote RTT/outage NEVER holds PG row locks!
    const billingAuth = this.ctx.billingAuthority
    let remoteAuthMeta: Awaited<ReturnType<NonNullable<typeof billingAuth>['getSnapshotWithFreshness']>> | null = null
    if (billingAuth && billingAuth.mode !== 'standalone') {
      const preRes = await this.ctx.pool.query(
        `SELECT subject, billing_account_id FROM projects WHERE id = $1 LIMIT 1`,
        [projectId],
      )
      if (preRes.rows[0]) {
        remoteAuthMeta = await billingAuth.getSnapshotWithFreshness(String(preRes.rows[0].subject), {
          billingAccountId: preRes.rows[0].billing_account_id ? String(preRes.rows[0].billing_account_id) : null,
        })
      }
    }

    return withTransaction(this.ctx.pool, async (client) => {
      // Lock Order #1: projects FOR UPDATE
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      const projRow = projRes.rows[0]
      if (!projRow) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRow.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }
      if (projRow.status === 'cancelled' || projRow.status === 'completed') {
        throw new HttpError(409, 'project_closed', `Project ${projectId} is ${projRow.status}`)
      }

      const subject = String(projRow.subject)
      const lane = body.lane || 'worker'

      // Lock Order #2: billing_subscriptions FOR UPDATE
      const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRow, {
        lockSubscription: true,
      })

      const { policy: lanePolicy, source: laneSource } = this.ctx.resolveLaneQuotaPolicy(
        billingCtx.account.laneQuotaOverride,
        {
          activePlanId: remoteAuthMeta?.snapshot.activePlan?.planId ?? billingCtx.subscription?.planId ?? null,
          activePlanLaneQuotaPolicy:
            remoteAuthMeta?.snapshot.activePlan?.laneQuotaPolicySnapshot ??
            billingCtx.subscription?.planSnapshot?.laneQuotaPolicy ?? null,
        },
      )
      const messages = resolveLaneQuotaMessages(lanePolicy)

      // Lock Order #3: credit_accounts FOR UPDATE (serializes cross-project parallel workers on same wallet!)
      const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)

      // Lock Order #4: expire stale leases on this wallet
      await client.query(
        `UPDATE worker_dispatch_leases
         SET status = 'expired', updated_at = NOW()
         WHERE wallet_subject = $1 AND status = 'active' AND expires_at <= NOW()`,
        [billingCtx.walletSubject],
      )

      // Manual release guard (honoring hot tenant_operator_overrides.auto_release via open tx client)
      const effectiveAutoReleaseSubjects = await mergeAutoReleaseSubjectsFromOverrides(
        client,
        [subject],
        this.ctx.autoReleaseSubjects,
      )
      if (
        resolveProjectEffectiveReleaseMode(
          projRow.delivery_release_mode as string | null | undefined,
          subject,
          effectiveAutoReleaseSubjects,
        ) === 'manual_release'
      ) {
        return {
          admitted: false,
          leaseId: null,
          lane,
          poolSource: null,
          reservedCredits: 0,
          reservedTokens: 0,
          expiresAt: null,
          workerQuotaState: 'available',
          reason: 'manual_release_mode',
        }
      }

      const ttlSeconds = body.leaseTtlSeconds ?? lanePolicy.workerLeaseTtlSeconds
      const expiresAtIso = new Date(Date.now() + ttlSeconds * 1000).toISOString()

      // Idempotent refresh when (project_id, dispatch_id) already holds an active lease
      const existingLeaseRes = await client.query(
        `SELECT * FROM worker_dispatch_leases
         WHERE project_id = $1 AND dispatch_id = $2`,
        [projectId, body.dispatchId],
      )
      const existingLease = existingLeaseRes.rows[0]
      const totalsMap = await this.getActiveLeaseTotalsByWalletTx(client, [billingCtx.walletSubject])
      const leaseTotals = totalsMap.get(billingCtx.walletSubject) ?? EMPTY_ACTIVE_LEASE_TOTALS

      const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
      const bonusTokens = Number(projRow.bonus_tokens ?? 0)
      const monthlyTokensCharged = Number(projRow.usage_monthly_pass_tokens ?? 0)
      const workerArrearsCredits = Number(projRow.worker_arrears_credits ?? 0)

      const effectiveBalanceCredits = remoteAuthMeta
        ? remoteAuthMeta.snapshot.wallet.effectiveTotalBalancePoints
        : acc.balanceCredits
      const evaluated = evaluateUsageQuotaState({
        policy: usageQuotaPolicy,
        billingMode,
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: Number(projRow.usage_input_tokens ?? 0),
        cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
        outputTokens: Number(projRow.usage_output_tokens ?? 0),
        billableTokens,
        turnCount: Number(projRow.usage_turn_count ?? 0),
        bonusTokens,
        monthlyTokensCharged,
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        ...(billingCtx.account.type === 'organization'
          ? {
              memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
              memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
            }
          : {}),
        overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
        overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
        workerArrearsCredits,
        availableBalanceCredits: effectiveBalanceCredits,
        persistedQuotaStatus: (projRow.quota_status || 'normal') as ProjectQuotaStatus,
        warnedAt: toIsoOrNull(projRow.usage_warned_at),
        overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
        blockedAt: toIsoOrNull(projRow.usage_blocked_at),
        updatedAt: toIsoOrNull(projRow.usage_updated_at),
        subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
      })
      if (
        remoteAuthMeta?.snapshot.pools.some((p) => p.remainingAmount > 0) &&
        evaluated.blocked &&
        evaluated.quotaStatus === 'blocked_insufficient_credits'
      ) {
        evaluated.blocked = false
        evaluated.quotaStatus = 'normal'
      }

      const dailyCapLanes = Object.keys(lanePolicy.perLaneFairUseDailyCaps ?? {})
      const defaultProtectedLane = lanePolicy.protectedLanes[0] ?? 'frontdesk'
      const perLaneDailyTokensUsed =
        dailyCapLanes.length > 0
          ? await this.queryPerLaneDailyTokensTx(
              client,
              subject,
              billingCtx.account.id,
              dailyCapLanes,
              defaultProtectedLane,
            )
          : undefined

      let dailyAccountTokenCap: number | undefined
      let dailyAccountTokensUsed: number | undefined
      if (opts?.dailyCapEvaluator) {
        const capInfo = await opts.dailyCapEvaluator(subject, projectId, client)
        if (!capInfo.isPrivileged && capInfo.effectiveCap > 0) {
          dailyAccountTokenCap = capInfo.effectiveCap
          dailyAccountTokensUsed = capInfo.used
        }
      }

      const minCreditsToContinue =
        usageQuotaPolicy?.minCreditsToContinue ??
        (usageQuotaPolicy?.overageMode === 'metered_overage'
          ? usageQuotaPolicy.overageCreditsPerUnit
          : 0)
      const perLaneUsage = parseUsageByLane(projRow.usage_by_lane, projRow)

      const activeSub = billingCtx.subscription
      const activeSubPools: LaneQuotaAccountSnapshot['pools'] =
        activeSub &&
        (activeSub.workerFrozenReason ||
          activeSub.workerPoolCapPoints !== undefined ||
          (activeSub.poolUnit === 'points' && (activeSub.poolPointsTotal ?? 0) > 0))
          ? [
              {
                poolId: activeSub.id,
                planKind: activeSub.planKind ?? 'monthly_pool',
                unit:
                  activeSub.poolUnit === 'points' && (activeSub.poolPointsTotal ?? 0) > 0
                    ? 'points'
                    : 'billable_tokens',
                totalAmount:
                  activeSub.poolUnit === 'points' && (activeSub.poolPointsTotal ?? 0) > 0
                    ? (activeSub.poolPointsTotal ?? 0)
                    : activeSub.monthlyTokensTotal,
                usedAmount:
                  activeSub.poolUnit === 'points' && (activeSub.poolPointsTotal ?? 0) > 0
                    ? (activeSub.poolPointsUsed ?? 0)
                    : activeSub.monthlyTokensUsed,
                remainingAmount: Math.max(
                  0,
                  activeSub.poolUnit === 'points' && (activeSub.poolPointsTotal ?? 0) > 0
                    ? (activeSub.poolPointsTotal ?? 0) - (activeSub.poolPointsUsed ?? 0)
                    : activeSub.monthlyTokensTotal - activeSub.monthlyTokensUsed,
                ),
                workerPoolCapAmount: activeSub.workerPoolCapPoints ?? null,
                workerPoolUsedAmount: activeSub.workerPoolUsedPoints ?? 0,
                workerFrozenReason: activeSub.workerFrozenReason ?? null,
              },
            ]
          : undefined

      const effectivePools: LaneQuotaAccountSnapshot['pools'] =
        remoteAuthMeta && remoteAuthMeta.snapshot.pools.length > 0
          ? remoteAuthMeta.snapshot.pools
          : activeSubPools

      const activeSubIsPoints =
        activeSub?.poolUnit === 'points' || (activeSub?.poolPointsTotal ?? 0) > 0
      const buildSnap = (totals: WalletActiveLeaseTotals): LaneQuotaAccountSnapshot => ({
        payerType: billingCtx.account.type,
        totalBalanceCredits: effectiveBalanceCredits,
        overageMode: evaluated.overageMode,
        minCreditsToContinue,
        projectQuotaBlocked: evaluated.blocked,
        projectQuotaStatus: evaluated.quotaStatus,
        monthlyPassTokensTotal: activeSubIsPoints ? null : evaluated.monthlyPassTokensTotal,
        monthlyPassTokensUsed: activeSubIsPoints ? 0 : evaluated.monthlyPassTokensUsed,
        effectiveIncludedTokens: evaluated.effectiveIncludedTokens,
        nonPassBillableTokens: Math.max(0, billableTokens - monthlyTokensCharged),
        hardCapTokens: evaluated.hardCapTokens,
        billableTokens,
        memberMonthlyTokenLimit: evaluated.memberMonthlyTokenLimit,
        memberMonthlyTokensUsed: evaluated.memberMonthlyTokensUsed,
        ...(dailyAccountTokenCap !== undefined
          ? { dailyAccountTokenCap, dailyAccountTokensUsed: dailyAccountTokensUsed ?? 0 }
          : {}),
        activeLeasedCredits: totals.activeLeasedCredits,
        activeLeasedPassTokens: totals.activeLeasedPassTokens,
        activeLeasedIncludedTokens: totals.activeLeasedIncludedTokens,
        activeWorkerLeases: totals.activeWorkerLeases,
        workerArrearsCredits,
        ...(effectivePools ? { pools: effectivePools } : {}),
        ...(perLaneDailyTokensUsed ? { perLaneDailyTokensUsed } : {}),
        perLaneUsage,
      })

      if (existingLease && existingLease.status === 'active') {
        const refreshedRes = await client.query(
          `UPDATE worker_dispatch_leases
           SET expires_at = $2::timestamptz, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [existingLease.id, expiresAtIso],
        )
        const refreshed = refreshedRes.rows[0]!
        const snap = buildSnap(leaseTotals)
        const decision = evaluateLaneQuota(snap, lane, lanePolicy, laneSource)
        const summary = buildLaneQuotaSummary(snap, lanePolicy, laneSource)
        return {
          admitted: true,
          leaseId: String(refreshed.id),
          lane,
          poolSource: refreshed.pool_source as WorkerLeasePoolSource,
          reservedCredits: Number(refreshed.reserved_credits ?? 0),
          reservedTokens: Number(refreshed.reserved_tokens ?? 0),
          expiresAt: toIso(refreshed.expires_at),
          workerQuotaState: summary.workerQuotaState,
          reason: 'already_leased',
          decision,
          laneQuota: summary,
        }
      }

      const snap = buildSnap(leaseTotals)
      const decision = evaluateLaneQuota(snap, lane, lanePolicy, laneSource)
      const summary = buildLaneQuotaSummary(snap, lanePolicy, laneSource)

      const denyWith = async (reason: string, customerMessage?: string): Promise<AcquireWorkerLeaseResponse> => {
        if (classifyLane(lane, lanePolicy) === 'gated' && lanePolicy.enabled) {
          await client.query(
            `UPDATE projects
             SET worker_quota_paused_at = COALESCE(worker_quota_paused_at, NOW()),
                 updated_at = NOW()
             WHERE id = $1`,
            [projectId],
          )
        }
        return {
          admitted: false,
          leaseId: null,
          lane,
          poolSource: null,
          reservedCredits: 0,
          reservedTokens: 0,
          expiresAt: null,
          workerQuotaState: summary.workerQuotaState === 'available' ? 'reserve_only' : summary.workerQuotaState,
          reason,
          decision: { ...decision, allowed: false, reason },
          laneQuota: summary,
          recommendedCustomerMessage:
            customerMessage ?? decision.customerMessage ?? messages.workerReserveProtected,
        }
      }

      if (billingAuth && billingAuth.mode !== 'standalone' && remoteAuthMeta) {
        const resDec = billingAuth.evaluateResilienceForLane({
          snapshot: remoteAuthMeta.snapshot,
          freshness: remoteAuthMeta.freshness,
          lane,
          lanePolicy,
          activeLeasedCredits: leaseTotals.activeLeasedCredits,
        })
        if (!resDec.allowed) {
          return {
            ...(await denyWith(resDec.reason, messages.workerReserveProtected)),
            workerQuotaState: resDec.workerQuotaState,
          }
        }
      }

      if (!decision.allowed) {
        return denyWith(decision.reason, decision.customerMessage)
      }

      // Select funding pool source & enforce concurrent soft-lease capacity (stops parallel worker stampedes!)
      const estCredits = body.estimatedCredits ?? lanePolicy.workerLeaseCredits
      const estTokens = body.estimatedTokens ?? lanePolicy.workerLeaseTokens
      const isGatedEnabled = lanePolicy.enabled && classifyLane(lane, lanePolicy) === 'gated'

      let poolSource: WorkerLeasePoolSource = 'free_pilot'
      let reservedCredits = 0
      let reservedTokens = 0

      if (isGatedEnabled) {
        // True waterfall: Layer 0/1 (Quota Pool / Monthly Pass) -> Layer 2 (Project Included) -> Layer 3 (Wallet) -> Unmetered Pilot
        const minTokenCap = Math.max(1, estTokens)
        const poolAllowance =
          Array.isArray(snap.pools) && snap.pools.length > 0
            ? computeTotalPoolWorkerAllowance(snap.pools, lanePolicy)
            : null
        const availPoolPoints = poolAllowance
          ? Math.max(0, poolAllowance.totalPoolWorkerPoints - leaseTotals.activeLeasedCredits)
          : 0
        const availPoolTokens = poolAllowance
          ? Math.max(0, poolAllowance.totalPoolWorkerTokens - leaseTotals.activeLeasedPassTokens)
          : 0
        const canTakeQuotaPoolPoints =
          decision.reason === 'allowed_quota_pool' &&
          availPoolPoints > 0 &&
          (leaseTotals.activeWorkerLeases === 0 || availPoolPoints >= Math.max(1, estCredits))
        const canTakeQuotaPoolTokens =
          decision.reason === 'allowed_quota_pool' &&
          availPoolTokens > 0 &&
          (leaseTotals.activePassLeases === 0 || availPoolTokens >= minTokenCap)
        const canTakePass =
          decision.laneAvailablePassTokens > 0 &&
          (leaseTotals.activePassLeases === 0 || decision.laneAvailablePassTokens >= minTokenCap)
        const canTakeIncluded =
          decision.laneAvailableIncludedTokens > 0 &&
          (leaseTotals.activeIncludedLeases === 0 ||
            decision.laneAvailableIncludedTokens >= minTokenCap)
        const availCredits = decision.laneAvailableCredits
        const canTakeWallet =
          evaluated.overageMode === 'metered_overage' &&
          availCredits >= minCreditsToContinue &&
          (leaseTotals.activeWalletLeases === 0
            ? minCreditsToContinue > 0 || availCredits > 0
            : availCredits >= Math.max(minCreditsToContinue, estCredits))

        if (canTakeQuotaPoolPoints) {
          poolSource = 'monthly_pass'
          reservedCredits = estCredits
        } else if (canTakeQuotaPoolTokens) {
          poolSource = 'monthly_pass'
          reservedTokens = Math.min(availPoolTokens, estTokens)
        } else if (canTakePass) {
          poolSource = 'monthly_pass'
          reservedTokens = Math.min(decision.laneAvailablePassTokens, estTokens)
        } else if (canTakeIncluded) {
          poolSource = 'project_included'
          reservedTokens = Math.min(decision.laneAvailableIncludedTokens, estTokens)
        } else if (canTakeWallet) {
          poolSource = 'wallet'
          reservedCredits =
            leaseTotals.activeWalletLeases === 0
              ? Math.min(availCredits, estCredits)
              : estCredits
        } else if (evaluated.overageMode === 'warn_only' || evaluated.overageMode === null) {
          poolSource = 'free_pilot'
        } else {
          // hard_stop or metered_overage with every funding pool saturated by active leases
          return denyWith('frontdesk_reserve_protected', messages.workerReserveProtected)
        }
      }

      const leaseId = existingLease ? String(existingLease.id) : `wls_${randomUUID().slice(0, 12)}`
      await client.query(
        `INSERT INTO worker_dispatch_leases (
           id, wallet_subject, billing_account_id, project_id, dispatch_id,
           lane, wave_id, specialist_role, pool_source, reserved_credits, reserved_tokens,
           status, expires_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11,
           'active', $12::timestamptz, NOW(), NOW()
         )
         ON CONFLICT (project_id, dispatch_id) DO UPDATE SET
           wallet_subject = EXCLUDED.wallet_subject,
           billing_account_id = EXCLUDED.billing_account_id,
           lane = EXCLUDED.lane,
           wave_id = EXCLUDED.wave_id,
           specialist_role = EXCLUDED.specialist_role,
           pool_source = EXCLUDED.pool_source,
           reserved_credits = EXCLUDED.reserved_credits,
           reserved_tokens = EXCLUDED.reserved_tokens,
           status = 'active',
           expires_at = EXCLUDED.expires_at,
           updated_at = NOW()`,
        [
          leaseId,
          billingCtx.walletSubject,
          billingCtx.account.id,
          projectId,
          body.dispatchId,
          lane,
          body.waveId ?? null,
          body.specialistRole ?? null,
          poolSource,
          reservedCredits,
          reservedTokens,
          expiresAtIso,
        ],
      )

      if (projRow.worker_quota_paused_at) {
        await client.query(
          `UPDATE projects SET worker_quota_paused_at = NULL, updated_at = NOW() WHERE id = $1`,
          [projectId],
        )
      }

      const nextTotals: WalletActiveLeaseTotals = {
        activeWorkerLeases: leaseTotals.activeWorkerLeases + 1,
        activeWalletLeases: leaseTotals.activeWalletLeases + (poolSource === 'wallet' ? 1 : 0),
        activePassLeases: leaseTotals.activePassLeases + (poolSource === 'monthly_pass' ? 1 : 0),
        activeIncludedLeases:
          leaseTotals.activeIncludedLeases + (poolSource === 'project_included' ? 1 : 0),
        activeLeasedCredits: leaseTotals.activeLeasedCredits + reservedCredits,
        activeLeasedPassTokens:
          leaseTotals.activeLeasedPassTokens + (poolSource === 'monthly_pass' ? reservedTokens : 0),
        activeLeasedIncludedTokens:
          leaseTotals.activeLeasedIncludedTokens +
          (poolSource === 'project_included' ? reservedTokens : 0),
      }
      const postSummary = buildLaneQuotaSummary(buildSnap(nextTotals), lanePolicy, laneSource)

      return {
        admitted: true,
        leaseId,
        lane,
        poolSource,
        reservedCredits,
        reservedTokens,
        expiresAt: expiresAtIso,
        workerQuotaState: postSummary.workerQuotaState,
        reason: decision.reason,
        decision,
        laneQuota: postSummary,
      }
    })
  }
}
