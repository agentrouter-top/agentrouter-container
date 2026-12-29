import type { PoolClient } from 'pg'
import {
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { resolveProjectEffectiveReleaseMode } from '../../config.ts'
import { mergeAutoReleaseSubjectsFromOverrides } from '../operator/operator-overrides-query.ts'
import { HttpError } from '../../errors.ts'
import { toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import {
  applyLaneUsageDeltas,
  buildLocalSubscriptionLanePools,
  clearBlockedStatusIfPoolsHaveRemaining,
  computeWalletTargetReserveCredits,
  isPointsPoolSubscription,
  parseUsageByLane,
  settleArrearsAcrossLanes,
} from './lane-quota-engine.ts'

export class UsageGuardsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async markProjectBlockedInsufficientCredits(projectId: string): Promise<void> {
    const policy = this.ctx.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') return

    const updated = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      const row = projRes.rows[0]
      if (!row) return null
      const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, row, {
        lockSubscription: true,
      })
      const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
      const subIsPoints = isPointsPoolSubscription(billingCtx.subscription)
      const localPools = buildLocalSubscriptionLanePools(billingCtx.subscription)
      const nowIso = new Date().toISOString()
      const evaluated = clearBlockedStatusIfPoolsHaveRemaining(
        evaluateUsageQuotaState({
          policy,
          billingMode: this.ctx.getBillingMode(),
          payerType: billingCtx.account.type,
          payerAccountId: billingCtx.account.id,
          payerName: billingCtx.account.name,
          inputTokens: Number(row.usage_input_tokens ?? 0),
          cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
          outputTokens: Number(row.usage_output_tokens ?? 0),
          billableTokens: Number(row.usage_billable_tokens ?? 0),
          turnCount: Number(row.usage_turn_count ?? 0),
          bonusTokens: Number(row.bonus_tokens ?? 0),
          monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
          monthlyPassTokensTotal: !subIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensTotal : null,
          monthlyPassTokensUsed: !subIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensUsed : 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          ...(billingCtx.account.type === 'organization'
            ? {
                memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
              }
            : {}),
          overageUnitsBilled: Number(row.overage_units_billed ?? 0),
          overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
          workerArrearsCredits: Number(row.worker_arrears_credits ?? 0),
          availableBalanceCredits: acc.balanceCredits,
          persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
          warnedAt: toIsoOrNull(row.usage_warned_at),
          overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
          blockedAt: toIsoOrNull(row.usage_blocked_at),
          updatedAt: nowIso,
          subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
        }),
        localPools,
      )
      if (evaluated.quotaStatus !== 'blocked_insufficient_credits') return null

      const prevBlocked = isProjectQuotaBlocked((row.quota_status || 'normal') as ProjectQuotaStatus)
      await client.query(
        `UPDATE projects
         SET quota_status = 'blocked_insufficient_credits',
             usage_blocked_at = COALESCE(usage_blocked_at, $2),
             usage_updated_at = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nowIso],
      )

      let evt: ProjectEvent | null = null
      if (!prevBlocked) {
        const emitted = await this.ctx.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.blocked_insufficient_credits',
            label: '余额不足已暂停自动处理',
            status: 'blocked',
            summary: evaluated.blockReason ?? '账户余额不足以继续按量计费，充值或开通月卡后将自动恢复。',
            lane: 'system',
          },
        )
        evt = emitted.event
      }

      const finalRow = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
        availableBalanceCredits: acc.balanceCredits,
      })
      const finalProject = this.ctx.mapProjectRow(finalRow.rows[0]!, acc.balanceCredits, overlay)
      return { usageSummary: finalProject.usageSummary!, event: evt }
    })

    if (updated) {
      if (updated.event) this.ctx.notifyProject(projectId, updated.event)
      this.ctx.notifyUsageStatus(projectId, updated.usageSummary)
    }
  }

  async markProjectBlockedMemberLimit(projectId: string): Promise<void> {
    const policy = this.ctx.getUsageQuotaPolicy()

    const updated = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      const row = projRes.rows[0]
      if (!row) return null
      const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, row, {
        lockSubscription: false,
      })
      if (
        billingCtx.account.type !== 'organization' ||
        billingCtx.memberMonthlyTokenLimit === null ||
        billingCtx.memberMonthlyTokensUsed < billingCtx.memberMonthlyTokenLimit
      ) {
        return null
      }

      const nowIso = new Date().toISOString()
      const prevBlocked = isProjectQuotaBlocked((row.quota_status || 'normal') as ProjectQuotaStatus)
      await client.query(
        `UPDATE projects
         SET quota_status = 'blocked_member_limit',
             usage_blocked_at = COALESCE(usage_blocked_at, $2),
             usage_updated_at = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nowIso],
      )

      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode: this.ctx.getBillingMode(),
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: Number(row.usage_input_tokens ?? 0),
        cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
        outputTokens: Number(row.usage_output_tokens ?? 0),
        billableTokens: Number(row.usage_billable_tokens ?? 0),
        turnCount: Number(row.usage_turn_count ?? 0),
        bonusTokens: Number(row.bonus_tokens ?? 0),
        monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
        memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
        overageUnitsBilled: Number(row.overage_units_billed ?? 0),
        overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
        persistedQuotaStatus: 'blocked_member_limit',
        warnedAt: toIsoOrNull(row.usage_warned_at),
        overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
        blockedAt: toIsoOrNull(row.usage_blocked_at) ?? nowIso,
        updatedAt: nowIso,
        subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
      })

      let evt: ProjectEvent | null = null
      if (!prevBlocked) {
        const emitted = await this.ctx.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.blocked_member_limit',
            label: '个人月度限额已达上限',
            status: 'blocked',
            summary: evaluated.blockReason ?? '个人月度额度已达企业管理员设置的上限，已暂停自动处理。',
            lane: 'system',
          },
        )
        evt = emitted.event
      }

      return { usageSummary: evaluated, event: evt }
    })

    if (updated) {
      if (updated.event) this.ctx.notifyProject(projectId, updated.event)
      this.ctx.notifyUsageStatus(projectId, updated.usageSummary)
    }
  }

  async assertProjectQuotaAllowsExecutionTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    subject: string,
  ): Promise<{
    flatRevisionFeeWaived: boolean
    unblockedEvents: ProjectEvent[]
    updatedUsageSummary: ProjectUsageSummary | null
  }> {
    // In manual_release concierge mode, zero automatic AI turns fire on customer uploads/messages,
    // so 0-credit invited pilot customers must never be blocked by PAYG/metered execution quota gates.
    const ownerSubject = String(projRow.subject ?? subject)
    const effectiveAutoReleaseSubjects = await mergeAutoReleaseSubjectsFromOverrides(
      client,
      [ownerSubject],
      this.ctx.autoReleaseSubjects,
    )
    if (
      resolveProjectEffectiveReleaseMode(
        projRow.delivery_release_mode as string | null | undefined,
        ownerSubject,
        effectiveAutoReleaseSubjects,
      ) === 'manual_release'
    ) {
      return {
        flatRevisionFeeWaived: false,
        unblockedEvents: [],
        updatedUsageSummary: null,
      }
    }
    const policy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()
    const projectId = String(projRow.id)
    const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
    const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
    const bonusTokens = Number(projRow.bonus_tokens ?? 0)
    const monthlyTokensCharged = Number(projRow.usage_monthly_pass_tokens ?? 0)
    const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
    const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)

    // Strict lock order: caller holds `projects FOR UPDATE` FIRST -> lock `billing_subscriptions` SECOND -> `credit_accounts` THIRD
    const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRow, {
      lockSubscription: true,
    })

    // Non-standalone Store resilience & remote snapshot lookup — strictly ZERO HTTP inside `FOR UPDATE` TX (P1-8)!
    // Callers going through `store.ts` pre-fetch the live/stale Store snapshot into AsyncLocalStorage BEFORE `withTransaction()`.
    const billingAuth = this.ctx.billingAuthority
    let remoteMeta: ReturnType<NonNullable<typeof billingAuth>['getCachedSnapshotForTx']> = null
    let remoteDegradedFrontdeskOpen = false
    if (billingAuth && billingAuth.mode !== 'standalone') {
      remoteMeta = billingAuth.getCachedSnapshotForTx(ownerSubject, billingCtx.account)
      const { policy: lanePol } = this.ctx.resolveLaneQuotaPolicy(billingCtx.account.laneQuotaOverride, {
        activePlanId: remoteMeta?.snapshot.activePlan?.planId ?? billingCtx.subscription?.planId ?? null,
        activePlanLaneQuotaPolicy:
          remoteMeta?.snapshot.activePlan?.laneQuotaPolicySnapshot ??
          billingCtx.subscription?.planSnapshot?.laneQuotaPolicy ??
          null,
      })
      if (remoteMeta) {
        const protLane = lanePol.protectedLanes[0] ?? 'frontdesk'
        const resDec = billingAuth.evaluateResilienceForLane({
          snapshot: remoteMeta.snapshot,
          freshness: remoteMeta.freshness,
          lane: protLane,
          lanePolicy: lanePol,
        })
        if (!resDec.allowed) {
          throw new HttpError(
            503,
            'billing_authority_unavailable',
            '计费服务暂时不可用，新对话已临时暂停；您仍可正常查看历史记录与下载现有文件。',
            { reason: 'billing_authority_unavailable', window: resDec.window, degraded: true },
          )
        }
        remoteDegradedFrontdeskOpen = resDec.degraded
      }
    }

    const activeSubIsPoints =
      billingCtx.subscription?.poolUnit === 'points' || (billingCtx.subscription?.poolPointsTotal ?? 0) > 0
    const localPointsPoolRemaining =
      billingCtx.subscription && activeSubIsPoints
        ? Math.max(
            0,
            (billingCtx.subscription.poolPointsTotal ?? 0) -
              (billingCtx.subscription.poolPointsUsed ?? 0),
          )
        : 0
    const monthlyPassRemaining =
      billingCtx.subscription && !activeSubIsPoints
        ? Math.max(
            0,
            billingCtx.subscription.monthlyTokensTotal - billingCtx.subscription.monthlyTokensUsed,
          )
        : 0

    // 1. Hard Cap check (highest precedence)
    if (policy) {
      const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
      const hardCapTokens =
        policy.overageMode === 'hard_stop'
          ? effectiveIncluded
          : policy.hardCapTokensPerProject !== undefined
            ? policy.hardCapTokensPerProject + bonusTokens
            : null

      if (
        prevQuotaStatus === 'blocked_hard_cap' ||
        (hardCapTokens !== null && billableTokens >= hardCapTokens)
      ) {
        const evaluated = evaluateUsageQuotaState({
          policy,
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
          overageUnitsBilled: prevUnitsBilled,
          overageCreditsCharged: prevCreditsCharged,
          persistedQuotaStatus: 'blocked_hard_cap',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: toIsoOrNull(projRow.usage_blocked_at),
          updatedAt: toIsoOrNull(projRow.usage_updated_at),
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })
        throw new HttpError(
          403,
          'project_quota_hard_cap',
          evaluated.blockReason ?? '本项目已达到用量上限，已暂停自动处理。',
          {
            quotaStatus: 'blocked_hard_cap',
            billableTokens,
            hardCapTokens: evaluated.hardCapTokens,
            effectiveIncludedTokens: evaluated.effectiveIncludedTokens,
          },
        )
      }
    }

    // 2. Organization Member Cap check (blocks ONLY this member, never colleagues)
    if (billingCtx.account.type === 'organization') {
      if (billingCtx.memberStatus === 'disabled') {
        throw new HttpError(
          403,
          'member_disabled',
          '您在当前企业统一账户中的成员权限已被停用，请联系企业管理员。',
          { billingAccountId: billingCtx.account.id },
        )
      }
      if (
        billingCtx.memberMonthlyTokenLimit !== null &&
        billingCtx.memberMonthlyTokensUsed >= billingCtx.memberMonthlyTokenLimit
      ) {
        throw new HttpError(
          403,
          'member_monthly_limit_reached',
          '您本月的个人可用额度已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。历史与成稿下载不受影响。',
          {
            quotaStatus: 'blocked_member_limit',
            billingAccountId: billingCtx.account.id,
            memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
            memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
            syncMemberBlocked: prevQuotaStatus !== 'blocked_member_limit',
          },
        )
      }
    }

    const unblockedEvents: ProjectEvent[] = []
    let updatedUsageSummary: ProjectUsageSummary | null = null

    // If previously blocked by member limit and limit is now lifted/reset, clear block inline
    if (prevQuotaStatus === 'blocked_member_limit') {
      const nowIso = new Date().toISOString()
      const nextStatus: ProjectQuotaStatus = monthlyPassRemaining > 0 ? 'normal' : 'normal'
      await client.query(
        `UPDATE projects
         SET quota_status = $2, usage_blocked_at = NULL, usage_updated_at = $3, updated_at = NOW()
         WHERE id = $1`,
        [projectId, nextStatus, nowIso],
      )
      const { event } = await this.ctx.appendEventTx(
        client,
        projectId,
        { role: 'system', id: 'usage-quota' },
        {
          kind: 'milestone',
          stageId: 'quota.unblocked',
          label: '个人月度限额已恢复',
          status: 'completed',
          summary: '成员月度额度已充足，项目自动处理已恢复。',
          lane: 'system',
        },
      )
      unblockedEvents.push(event)
    }

    if (!policy) {
      return {
        flatRevisionFeeWaived: Boolean(billingMode === 'payg' || monthlyPassRemaining > 0),
        unblockedEvents,
        updatedUsageSummary,
      }
    }

    // 3. Layer 1 Active Monthly Pass / Remote Store Quota Pool / Degraded Cached Floor -> waives wallet check!
    const hasRemoteActivePool = Boolean(
      remoteMeta && remoteMeta.snapshot.pools.some((p) => p.remainingAmount > 0),
    )
    const allowWalletDraw = remoteMeta
      ? remoteMeta.snapshot.wallet.allowWalletDraw !== false
      : (billingAuth?.isWalletDrawAllowed?.() !== false)
    const remoteHasCachedFloor = Boolean(
      remoteDegradedFrontdeskOpen &&
        remoteMeta &&
        (hasRemoteActivePool || (allowWalletDraw && remoteMeta.snapshot.wallet.effectiveTotalBalancePoints > 0)),
    )
    if (monthlyPassRemaining > 0 || localPointsPoolRemaining > 0 || hasRemoteActivePool || remoteHasCachedFloor) {
      if (prevQuotaStatus === 'blocked_insufficient_credits') {
        const nowIso = new Date().toISOString()
        await client.query(
          `UPDATE projects
           SET quota_status = 'normal', usage_blocked_at = NULL, usage_updated_at = $2, updated_at = NOW()
           WHERE id = $1`,
          [projectId, nowIso],
        )
        const { event } = await this.ctx.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.unblocked',
            label: '月卡额度生效，项目自动处理已恢复',
            status: 'completed',
            summary: '账户月卡额度已激活，工作室将继续为您处理。',
            lane: 'system',
          },
        )
        unblockedEvents.push(event)
        updatedUsageSummary = evaluateUsageQuotaState({
          policy,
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
          overageUnitsBilled: prevUnitsBilled,
          overageCreditsCharged: prevCreditsCharged,
          persistedQuotaStatus: 'normal',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: null,
          updatedAt: nowIso,
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })
      }
      return {
        flatRevisionFeeWaived: true,
        unblockedEvents,
        updatedUsageSummary,
      }
    }

    // 4. Layer 2 & Layer 3 Metered Overage / Pure PAYG check against unified payer wallet
    const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
    const nonPassBillable = Math.max(0, billableTokens - monthlyTokensCharged)

    if (
      policy.overageMode === 'metered_overage' &&
      (prevQuotaStatus === 'blocked_insufficient_credits' ||
        prevQuotaStatus === 'metered_overage' ||
        nonPassBillable >= effectiveIncluded)
    ) {
      // Lock Order #3: credit_accounts FOR UPDATE (strictly AFTER projects & billing_subscriptions)
      const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
      const effectiveAvailableCredits = !allowWalletDraw
        ? 0
        : remoteMeta
          ? remoteMeta.snapshot.wallet.effectiveTotalBalancePoints
          : acc.balanceCredits
      const { policy: lanePolicy } = this.ctx.resolveLaneQuotaPolicy(
        billingCtx.account.laneQuotaOverride,
      )
      const prevWorkerArrears = Number(projRow.worker_arrears_credits ?? 0)
      const overageTokens = Math.max(0, nonPassBillable - effectiveIncluded)
      const targetUnits =
        overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
      const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
      // Protected-lane unpaid excludes worker_arrears_credits so Frontdesk stays 100% open across the floor!
      const protectedUnpaid =
        billingAuth && billingAuth.mode === 'platform_shared'
          ? 0
          : Math.max(0, totalDueCredits - prevCreditsCharged - prevWorkerArrears)
      const minCredits = policy.minCreditsToContinue ?? policy.overageCreditsPerUnit

      if (prevQuotaStatus === 'blocked_insufficient_credits') {
        if (allowWalletDraw && effectiveAvailableCredits >= protectedUnpaid + minCredits) {
          let nextCreditsCharged = prevCreditsCharged
          let nextUnitsBilled = prevUnitsBilled
          let nextWorkerArrears = prevWorkerArrears
          let remainingBalance = acc.balanceCredits
          let nextFdCredits = Number(projRow.usage_frontdesk_credits_charged ?? 0)
          let nextWkCredits = Number(projRow.usage_worker_credits_charged ?? 0)
          let nextUsageByLane = parseUsageByLane(projRow.usage_by_lane, projRow)

          // 1. Settle protected unpaid first from full local balance when locally funded
          const protChargeNow = Math.min(remainingBalance, protectedUnpaid)
          if (protChargeNow > 0) {
            const charged = await this.ctx.chargeCreditsTx(client, {
              subject: billingCtx.walletSubject,
              projectId,
              amountCredits: protChargeNow,
              reason: `Inline settle overage arrears (${projectId})`,
              idempotencyKey: `inline-settle:${projectId}:${prevCreditsCharged + protChargeNow}`,
              metadata: {
                overageTokens,
                targetUnits,
                totalDueCredits,
                billingAccountId: billingCtx.account.id,
                actorSubject: subject,
              },
            })
            remainingBalance = charged.account.balanceCredits
            nextCreditsCharged += protChargeNow
            nextFdCredits += protChargeNow
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
            const primaryProtLane = lanePolicy.protectedLanes[0] ?? 'frontdesk'
            nextUsageByLane = applyLaneUsageDeltas(nextUsageByLane, {
              [primaryProtLane]: { creditsCharged: protChargeNow },
            })
          }

          // 2. Settle worker arrears strictly above targetReserveCredits (never from protected floor!)
          const targetReserve = computeWalletTargetReserveCredits(
            remainingBalance,
            billingCtx.account.type,
            lanePolicy,
          )
          const workerSpendable = lanePolicy.enabled
            ? Math.max(0, remainingBalance - targetReserve)
            : remainingBalance
          const workerArrearsCharge = Math.min(workerSpendable, nextWorkerArrears)
          if (workerArrearsCharge > 0) {
            const charged = await this.ctx.chargeCreditsTx(client, {
              subject: billingCtx.walletSubject,
              projectId,
              amountCredits: workerArrearsCharge,
              reason: `Inline settle worker arrears (${projectId})`,
              idempotencyKey: `inline-wk-settle:${projectId}:${nextCreditsCharged + workerArrearsCharge}`,
              metadata: {
                workerArrearsCharge,
                billingAccountId: billingCtx.account.id,
                actorSubject: subject,
              },
            })
            remainingBalance = charged.account.balanceCredits
            nextCreditsCharged += workerArrearsCharge
            nextWkCredits += workerArrearsCharge
            nextWorkerArrears -= workerArrearsCharge
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
            nextUsageByLane = settleArrearsAcrossLanes(
              nextUsageByLane,
              workerArrearsCharge,
              lanePolicy.gatedLanes[0] ?? 'worker',
            )
          }

          const totalInlineCharged = protChargeNow + workerArrearsCharge
          if (totalInlineCharged > 0 && billingCtx.account.type === 'organization') {
            await client.query(
              `INSERT INTO billing_member_period_usage (
                 billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
               ) VALUES ($1, $2, $3, 0, $4, NOW())
               ON CONFLICT (billing_account_id, subject, period_key)
               DO UPDATE SET
                 overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged,
                 updated_at = NOW()`,
              [billingCtx.account.id, subject, billingCtx.periodKey, totalInlineCharged],
            )
          }

          const nowIso = new Date().toISOString()
          const nextStatus: ProjectQuotaStatus = billableTokens > 0 ? 'metered_overage' : 'normal'
          await client.query(
            `UPDATE projects
             SET quota_status = $2,
                 overage_credits_charged = $3,
                 overage_units_billed = $4,
                 usage_frontdesk_credits_charged = $6,
                 usage_worker_credits_charged = $7,
                 usage_by_lane = $8::jsonb,
                 worker_arrears_credits = $9,
                 usage_overage_started_at = COALESCE(usage_overage_started_at, $5),
                 usage_blocked_at = NULL,
                 usage_updated_at = $5,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              projectId,
              nextStatus,
              nextCreditsCharged,
              nextUnitsBilled,
              nowIso,
              nextFdCredits,
              nextWkCredits,
              JSON.stringify(nextUsageByLane),
              nextWorkerArrears,
            ],
          )

          const { event } = await this.ctx.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '已恢复按量处理',
              status: 'completed',
              summary:
                totalInlineCharged > 0
                  ? `已结清待结算超额费用（${totalInlineCharged} 积分），项目自动处理已恢复。`
                  : '账户余额已满足续费条件，项目自动处理已恢复。',
              lane: 'system',
            },
          )
          unblockedEvents.push(event)

          updatedUsageSummary = evaluateUsageQuotaState({
            policy,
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
            overageUnitsBilled: nextUnitsBilled,
            overageCreditsCharged: nextCreditsCharged,
            workerArrearsCredits: nextWorkerArrears,
            availableBalanceCredits: remainingBalance,
            persistedQuotaStatus: nextStatus,
            warnedAt: toIsoOrNull(projRow.usage_warned_at),
            overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at) ?? nowIso,
            blockedAt: null,
            updatedAt: nowIso,
            subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
            trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
            trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
          })
          return {
            flatRevisionFeeWaived: updatedUsageSummary.flatRevisionFeeWaived,
            unblockedEvents,
            updatedUsageSummary,
          }
        }

        throw new HttpError(
          402,
          'insufficient_credits_for_overage',
          allowWalletDraw
            ? '当前账户余额不足，已暂停自动处理。请充值或开通月卡后继续。'
            : '体验额度或今日月卡额度已用完，开通或升级月卡继续使用 · 绝不扣除按量钱包',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: protectedUnpaid + minCredits,
            unpaidOverageCredits: protectedUnpaid,
            minCreditsToContinue: minCredits,
            availableCredits: allowWalletDraw ? acc.balanceCredits : 0,
            allowWalletDraw,
            monthlyPassOnly: !allowWalletDraw,
            billingAccountId: billingCtx.account.id,
          },
        )
      }

      // Cross-project wallet drain or zero-balance PAYG check (Frontdesk stays open across protected floor!)
      if (!allowWalletDraw || protectedUnpaid > 0 || effectiveAvailableCredits < minCredits) {
        throw new HttpError(
          402,
          'insufficient_credits_for_overage',
          allowWalletDraw
            ? '当前账户余额不足以继续按量计费，已暂停自动处理。请充值或开通月卡后继续。'
            : '体验额度或今日月卡额度已用完，开通或升级月卡继续使用 · 绝不扣除按量钱包',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: protectedUnpaid + minCredits,
            unpaidOverageCredits: protectedUnpaid,
            minCreditsToContinue: minCredits,
            availableCredits: effectiveAvailableCredits,
            allowWalletDraw,
            monthlyPassOnly: !allowWalletDraw,
            billingAccountId: billingCtx.account.id,
            syncBlocked: true,
          },
        )
      }

      return {
        flatRevisionFeeWaived: Boolean(
          billingMode === 'payg' || policy.waiveFlatRevisionFeeInOverage,
        ),
        unblockedEvents,
        updatedUsageSummary,
      }
    }

    return {
      flatRevisionFeeWaived: billingMode === 'payg',
      unblockedEvents,
      updatedUsageSummary,
    }
  }

}
