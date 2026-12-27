import {
  GrantProjectQuotaRequestSchema,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  type Project,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectUsageHistoryItem,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import {
  EMPTY_ACTIVE_LEASE_TOTALS,
  applyLaneUsageDeltas,
  attachLaneQuotaToUsageSummary,
  buildLocalSubscriptionLanePools,
  clearBlockedStatusIfPoolsHaveRemaining,
  computeWalletTargetReserveCredits,
  isPointsPoolSubscription,
  parseUsageByLane,
  settleArrearsAcrossLanes,
} from './lane-quota-engine.ts'

export class UsageReconcileDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async reconcileBlockedProjectsForSubject(
    walletOrPersonalSubject: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    if (walletOrPersonalSubject.startsWith('org:')) {
      return this.reconcileBlockedProjectsForBillingAccount(walletOrPersonalSubject.slice(4))
    }
    const { rows } = await this.ctx.pool.query(
      `SELECT id FROM billing_accounts WHERE wallet_subject = $1 LIMIT 1`,
      [walletOrPersonalSubject],
    )
    if (rows[0]) {
      return this.reconcileBlockedProjectsForBillingAccount(String(rows[0].id))
    }
    return this.reconcileBlockedProjectsByPredicate(
      `subject = $1 AND billing_account_id IS NULL
       AND (quota_status = 'blocked_insufficient_credits' OR worker_arrears_credits > 0 OR worker_quota_paused_at IS NOT NULL)
       AND purged_at IS NULL AND status NOT IN ('cancelled', 'completed')`,
      [walletOrPersonalSubject],
    )
  }

  async reconcileBlockedProjectsForBillingAccount(
    billingAccountId: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    const accRes = await this.ctx.pool.query(`SELECT * FROM billing_accounts WHERE id = $1`, [
      billingAccountId,
    ])
    const accRow = accRes.rows[0]
    if (!accRow) return []

    if (accRow.type === 'personal') {
      return this.reconcileBlockedProjectsByPredicate(
        `(billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
         AND (quota_status = 'blocked_insufficient_credits' OR worker_arrears_credits > 0 OR worker_quota_paused_at IS NOT NULL)
         AND purged_at IS NULL
         AND status NOT IN ('cancelled', 'completed')`,
        [billingAccountId, String(accRow.owner_subject)],
      )
    }
    return this.reconcileBlockedProjectsByPredicate(
      `billing_account_id = $1
       AND (quota_status = 'blocked_insufficient_credits' OR worker_arrears_credits > 0 OR worker_quota_paused_at IS NOT NULL)
       AND purged_at IS NULL
       AND status NOT IN ('cancelled', 'completed')`,
      [billingAccountId],
    )
  }

  async reconcileBlockedProjectsByPredicate(
    whereClause: string,
    params: unknown[],
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    const policy = this.ctx.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') {
      return []
    }
    const billingMode = this.ctx.getBillingMode()

    const candidates = await this.ctx.pool.query(
      `SELECT id, subject, billing_account_id, worker_arrears_credits FROM projects WHERE ${whereClause} ORDER BY updated_at DESC`,
      params,
    )
    const results: Array<{ projectId: string; unblocked: boolean; chargedCredits: number; usageSummary: ProjectUsageSummary }> = []
    const billingAuth = this.ctx.billingAuthority

    for (const row of candidates.rows) {
      const projectId = String(row.id)
      const subj = String(row.subject)
      const bAccId = row.billing_account_id ? String(row.billing_account_id) : null
      let remoteSnap =
        billingAuth && billingAuth.mode !== 'standalone'
          ? await billingAuth.getBillingSnapshot(subj, { billingAccountId: bAccId })
          : null

      const runPass = (remoteArrearsSettled: number) =>
        withTransaction(this.ctx.pool, async (client) => {
          // Strict lock order: projects -> billing_subscriptions -> credit_accounts -> worker_dispatch_leases
          const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [projectId])
          const projRow = projRes.rows[0]
          if (!projRow || projRow.purged_at || projRow.status === 'cancelled' || projRow.status === 'completed') return null

          const wasBlocked = projRow.quota_status === 'blocked_insufficient_credits'
          const prevWorkerArrears = Number(projRow.worker_arrears_credits ?? 0)
          const wasWorkerPaused = Boolean(projRow.worker_quota_paused_at)
          if (!wasBlocked && prevWorkerArrears === 0 && !wasWorkerPaused) return null

          const subject = String(projRow.subject)
          const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRow, { lockSubscription: true })
          const { policy: lanePolicy, source: laneSource } = this.ctx.resolveLaneQuotaPolicy(
            billingCtx.account.laneQuotaOverride,
            {
              activePlanId: remoteSnap?.activePlan?.planId ?? billingCtx.subscription?.planId ?? null,
              activePlanLaneQuotaPolicy: remoteSnap?.activePlan?.laneQuotaPolicySnapshot ?? billingCtx.subscription?.planSnapshot?.laneQuotaPolicy ?? null,
            },
          )
          const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
          let balance = acc.balanceCredits
          const isPlatformShared = billingAuth?.mode === 'platform_shared'
          const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
          const bonusTokens = Number(projRow.bonus_tokens ?? 0)
          const monthlyTokensCharged = Number(projRow.usage_monthly_pass_tokens ?? 0)
          const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
          const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)

          const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
          const nonPassBillable = Math.max(0, billableTokens - monthlyTokensCharged)
          const overageTokens = Math.max(0, nonPassBillable - effectiveIncluded)
          const targetUnits = overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
          const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
          const protectedUnpaid = isPlatformShared ? 0 : Math.max(0, totalDueCredits - prevCreditsCharged - prevWorkerArrears)

          let nextCreditsCharged = prevCreditsCharged
          let nextUnitsBilled = prevUnitsBilled
          let nextWorkerArrears = prevWorkerArrears
          let nextFdCredits = Number(projRow.usage_frontdesk_credits_charged ?? 0)
          let nextWkCredits = Number(projRow.usage_worker_credits_charged ?? 0)
          let nextUsageByLane = parseUsageByLane(projRow.usage_by_lane, projRow)

          const protChargeNow = isPlatformShared || remoteArrearsSettled > 0 ? 0 : Math.min(balance, protectedUnpaid)
          if (protChargeNow > 0) {
            const charged = await this.ctx.chargeCreditsTx(client, {
              subject: billingCtx.walletSubject, projectId, amountCredits: protChargeNow,
              reason: `Auto-settle overage arrears on top-up (${projectId})`,
              idempotencyKey: `reconcile:${projectId}:${prevCreditsCharged + protChargeNow}`,
              metadata: { overageTokens, targetUnits, totalDueCredits, billingAccountId: billingCtx.account.id, actorSubject: subject },
            })
            balance = charged.account.balanceCredits
            nextCreditsCharged += protChargeNow
            nextFdCredits += protChargeNow
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
            nextUsageByLane = applyLaneUsageDeltas(nextUsageByLane, { [lanePolicy.protectedLanes[0] ?? 'frontdesk']: { creditsCharged: protChargeNow } })
          }

          const targetReserve = computeWalletTargetReserveCredits(balance, billingCtx.account.type, lanePolicy)
          const workerSpendable = lanePolicy.enabled ? Math.max(0, balance - targetReserve) : balance
          const workerArrearsCharge = isPlatformShared || remoteArrearsSettled > 0 ? 0 : Math.min(workerSpendable, nextWorkerArrears)
          if (workerArrearsCharge > 0) {
            const charged = await this.ctx.chargeCreditsTx(client, {
              subject: billingCtx.walletSubject, projectId, amountCredits: workerArrearsCharge,
              reason: `Auto-settle worker arrears on top-up (${projectId})`,
              idempotencyKey: `reconcile-wk:${projectId}:${nextCreditsCharged + workerArrearsCharge}`,
              metadata: { workerArrearsCharge, billingAccountId: billingCtx.account.id, actorSubject: subject },
            })
            balance = charged.account.balanceCredits
            nextCreditsCharged += workerArrearsCharge
            nextWkCredits += workerArrearsCharge
            nextWorkerArrears -= workerArrearsCharge
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
            nextUsageByLane = settleArrearsAcrossLanes(nextUsageByLane, workerArrearsCharge, lanePolicy.gatedLanes[0] ?? 'worker')
          }

          // Apply ONLY actually-settled remote Store arrears on pass 2 (zero free forgiveness & zero hybrid double-charge!)
          let appliedRemoteArrears = 0
          if (remoteArrearsSettled > 0 && nextWorkerArrears > 0) {
            appliedRemoteArrears = Math.min(nextWorkerArrears, remoteArrearsSettled)
            nextWorkerArrears -= appliedRemoteArrears
            nextCreditsCharged += appliedRemoteArrears
            nextWkCredits += appliedRemoteArrears
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
            nextUsageByLane = settleArrearsAcrossLanes(nextUsageByLane, appliedRemoteArrears, lanePolicy.gatedLanes[0] ?? 'worker')
          }

          const effectiveBalance = isPlatformShared
            ? (remoteSnap?.wallet.platformBalancePoints ?? 0)
            : balance + (remoteSnap && billingCtx.account.autoPlatformOverflow !== false ? remoteSnap.wallet.platformBalancePoints : 0)
          const chargeNow = protChargeNow + workerArrearsCharge + appliedRemoteArrears
          if (chargeNow > 0 && billingCtx.account.type === 'organization') {
            await client.query(
              `INSERT INTO billing_member_period_usage (billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at)
               VALUES ($1, $2, $3, 0, $4, NOW()) ON CONFLICT (billing_account_id, subject, period_key)
               DO UPDATE SET overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged, updated_at = NOW()`,
              [billingCtx.account.id, subject, billingCtx.periodKey, chargeNow],
            )
          }

          const nowIso = new Date().toISOString()
          const subIsPoints = isPointsPoolSubscription(billingCtx.subscription)
          const effectivePools = remoteSnap?.pools?.length ? remoteSnap.pools : buildLocalSubscriptionLanePools(billingCtx.subscription)
          const evaluated = clearBlockedStatusIfPoolsHaveRemaining(
            evaluateUsageQuotaState({
              policy, billingMode, payerType: billingCtx.account.type, payerAccountId: billingCtx.account.id, payerName: billingCtx.account.name,
              inputTokens: Number(projRow.usage_input_tokens ?? 0), cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
              outputTokens: Number(projRow.usage_output_tokens ?? 0), billableTokens, turnCount: Number(projRow.usage_turn_count ?? 0),
              bonusTokens, monthlyTokensCharged,
              monthlyPassTokensTotal: !subIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensTotal : null,
              monthlyPassTokensUsed: !subIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensUsed : 0,
              monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
              ...(billingCtx.account.type === 'organization' ? { memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit, memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed } : {}),
              overageUnitsBilled: nextUnitsBilled, overageCreditsCharged: nextCreditsCharged, workerArrearsCredits: nextWorkerArrears,
              availableBalanceCredits: effectiveBalance, persistedQuotaStatus: (projRow.quota_status || 'normal') as ProjectQuotaStatus,
              warnedAt: toIsoOrNull(projRow.usage_warned_at), overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
              blockedAt: toIsoOrNull(projRow.usage_blocked_at), updatedAt: nowIso,
              subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
              trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0), trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
            }),
            effectivePools,
          )
          const leaseMap = await this.ctx.getActiveLeaseTotalsByWalletTx(client, [billingCtx.walletSubject])
          const activeLeases = leaseMap.get(billingCtx.walletSubject) ?? EMPTY_ACTIVE_LEASE_TOTALS
          const evaluatedWithLane = attachLaneQuotaToUsageSummary({
            summary: {
              ...evaluated, frontdeskBillableTokens: Number(projRow.usage_frontdesk_billable_tokens ?? 0),
              workerBillableTokens: Number(projRow.usage_worker_billable_tokens ?? 0),
              frontdeskCreditsCharged: nextFdCredits, workerCreditsCharged: nextWkCredits,
              workerArrearsCredits: nextWorkerArrears, usageByLane: nextUsageByLane,
            },
            usageQuotaPolicy: policy, lanePolicy, lanePolicySource: laneSource,
            availableBalanceCredits: effectiveBalance, leases: activeLeases,
            ...(effectivePools ? { pools: effectivePools } : {}),
          })

          const unblocked = wasBlocked && !evaluated.blocked
          const workerResumed = wasWorkerPaused && evaluatedWithLane.laneQuota?.workerQuotaState === 'available'
          const nextWorkerPausedAt = workerResumed ? null : toIsoOrNull(projRow.worker_quota_paused_at)
          const emittedEvents: ProjectEvent[] = []
          let mutated = false

          if (unblocked || workerResumed || chargeNow > 0) {
            mutated = true
            const nextOverageStartedAt = evaluated.quotaStatus === 'metered_overage' ? (toIsoOrNull(projRow.usage_overage_started_at) ?? nowIso) : toIsoOrNull(projRow.usage_overage_started_at)
            const nextBlockedAt = evaluated.blocked ? (toIsoOrNull(projRow.usage_blocked_at) ?? nowIso) : null
            await client.query(
              `UPDATE projects SET quota_status = $2, overage_units_billed = $3, overage_credits_charged = $4,
                 usage_frontdesk_credits_charged = $8, usage_worker_credits_charged = $9, usage_by_lane = $10::jsonb,
                 worker_arrears_credits = $11, worker_quota_paused_at = $12, usage_overage_started_at = $5,
                 usage_blocked_at = $7, usage_updated_at = $6, updated_at = NOW() WHERE id = $1`,
              [projectId, evaluated.quotaStatus, nextUnitsBilled, nextCreditsCharged, nextOverageStartedAt, nowIso, nextBlockedAt, nextFdCredits, nextWkCredits, JSON.stringify(nextUsageByLane), nextWorkerArrears, nextWorkerPausedAt],
            )
            const hasPass = !subIsPoints && billingCtx.subscription && billingCtx.subscription.monthlyTokensTotal > billingCtx.subscription.monthlyTokensUsed
            if (unblocked) {
              const { event } = await this.ctx.appendEventTx(client, projectId, { role: 'system', id: 'usage-quota' }, {
                kind: 'milestone', stageId: 'quota.unblocked', label: hasPass ? '月卡已激活，项目自动处理已恢复' : '充值到账，项目自动处理已恢复', status: 'completed',
                summary: chargeNow > 0 ? `已自动结算待付超额费用（¥${(chargeNow / 100).toFixed(2)}），工作室将继续处理您的项目。` : hasPass ? '月卡算力已激活，工作室将继续处理您的项目。' : '账户余额已充足，工作室将继续处理您的项目。',
                lane: 'system',
              })
              emittedEvents.push(event)
            }
            if (workerResumed) {
              const { event } = await this.ctx.appendEventTx(client, projectId, { role: 'system', id: 'usage-quota' }, {
                kind: 'milestone', stageId: 'quota.worker_resumed', label: '专才后台推进额度已恢复', status: 'completed',
                summary: '账户可用额度已超过主顾问保护线，后台专才协作将自动继续推进。', lane: 'system',
              })
              emittedEvents.push(event)
            }
          }
          return {
            mutated, projectId, unblocked: unblocked || workerResumed, chargedCredits: chargeNow,
            usageSummary: { ...evaluatedWithLane, updatedAt: nowIso }, emittedEvents,
            remainingArrears: nextWorkerArrears, autoPlatformOverflow: billingCtx.account.autoPlatformOverflow !== false,
            lanePolicy, billingAccountId: billingCtx.account.id, storeAccountId: billingCtx.account.storeAccountId ?? remoteSnap?.storeAccountId ?? null,
          }
        })

      // Pass 1: Run local TX settlement FIRST (prevents hybrid 2x double-charge!)
      const pass1 = await runPass(0)
      if (!pass1) continue
      let finalOutcome = pass1.mutated ? pass1 : null
      const allEmitted: ProjectEvent[] = [...pass1.emittedEvents]

      // Pass 2: ONLY if arrears remain after local settlement AND autoPlatformOverflow !== false, settle remotely on Store outside TX!
      if (billingAuth && billingAuth.mode !== 'standalone' && remoteSnap && pass1.remainingArrears > 0 && pass1.autoPlatformOverflow) {
        const settled = await billingAuth.settleRemoteWorkerArrears({
          projectId, subject: subj, billingAccountId: pass1.billingAccountId, storeAccountId: pass1.storeAccountId,
          arrearsCredits: pass1.remainingArrears, lanePolicy: pass1.lanePolicy, snapshot: remoteSnap,
        })
        if (settled.settledPoints > 0) {
          remoteSnap = await billingAuth.getBillingSnapshot(subj, { billingAccountId: bAccId })
          const pass2 = await runPass(settled.settledPoints)
          if (pass2?.mutated) {
            allEmitted.push(...pass2.emittedEvents)
            finalOutcome = {
              ...pass2,
              unblocked: Boolean(finalOutcome?.unblocked) || pass2.unblocked,
              chargedCredits: (finalOutcome?.chargedCredits ?? 0) + pass2.chargedCredits,
            }
          }
        }
      }

      if (finalOutcome) {
        for (const evt of allEmitted) this.ctx.notifyProject(finalOutcome.projectId, evt)
        this.ctx.notifyUsageStatus(finalOutcome.projectId, finalOutcome.usageSummary)
        results.push({
          projectId: finalOutcome.projectId, unblocked: finalOutcome.unblocked,
          chargedCredits: finalOutcome.chargedCredits, usageSummary: finalOutcome.usageSummary,
        })
      }
    }

    return results
  }

  async reconcileBlockedProjectsForMember(
    billingAccountId: string,
    memberSubject: string,
  ): Promise<Array<{ projectId: string; usageSummary: ProjectUsageSummary }>> {
    const policy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()
    const candidates = await this.ctx.pool.query(
      `SELECT id FROM projects
       WHERE billing_account_id = $1
         AND subject = $2
         AND quota_status = 'blocked_member_limit'
         AND purged_at IS NULL
         AND status NOT IN ('cancelled', 'completed')
       ORDER BY updated_at DESC`,
      [billingAccountId, memberSubject],
    )

    const unblocked: Array<{ projectId: string; usageSummary: ProjectUsageSummary }> = []

    for (const row of candidates.rows) {
      const projectId = String(row.id)
      const outcome = await withTransaction(this.ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        const projRow = projRes.rows[0]
        if (!projRow || projRow.quota_status !== 'blocked_member_limit') return null

        const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRow, {
          lockSubscription: false,
        })
        let availableBalanceCredits: number | undefined
        if (policy?.overageMode === 'metered_overage') {
          const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
          availableBalanceCredits = acc.balanceCredits
        }

        const nowIso = new Date().toISOString()
        const evaluated = evaluateUsageQuotaState({
          policy,
          billingMode,
          payerType: billingCtx.account.type,
          payerAccountId: billingCtx.account.id,
          payerName: billingCtx.account.name,
          inputTokens: Number(projRow.usage_input_tokens ?? 0),
          cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
          outputTokens: Number(projRow.usage_output_tokens ?? 0),
          billableTokens: Number(projRow.usage_billable_tokens ?? 0),
          turnCount: Number(projRow.usage_turn_count ?? 0),
          bonusTokens: Number(projRow.bonus_tokens ?? 0),
          monthlyTokensCharged: Number(projRow.usage_monthly_pass_tokens ?? 0),
          monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
          monthlyPassTokensUsed: billingCtx.subscription?.monthlyTokensUsed ?? 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
          memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
          overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
          overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
          availableBalanceCredits,
          persistedQuotaStatus: 'blocked_member_limit',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: toIsoOrNull(projRow.usage_blocked_at),
          updatedAt: nowIso,
          subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
          trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
          trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
        })

        if (evaluated.quotaStatus === 'blocked_member_limit') {
          return null
        }

        const nextBlockedAt = evaluated.blocked
          ? (toIsoOrNull(projRow.usage_blocked_at) ?? nowIso)
          : null
        await client.query(
          `UPDATE projects
           SET quota_status = $2,
               usage_blocked_at = $3,
               usage_updated_at = $4,
               updated_at = NOW()
           WHERE id = $1`,
          [projectId, evaluated.quotaStatus, nextBlockedAt, nowIso],
        )

        let emittedEvent: ProjectEvent | null = null
        if (!evaluated.blocked) {
          const { event } = await this.ctx.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '成员月度限额已调整，项目自动处理已恢复',
              status: 'completed',
              summary: '企业管理员已调整您的月度额度上限，工作室将继续处理您的项目。',
              lane: 'system',
            },
          )
          emittedEvent = event
        }

        return {
          projectId,
          usageSummary: {
            ...evaluated,
            blockedAt: nextBlockedAt,
            updatedAt: nowIso,
          },
          emittedEvent,
        }
      })

      if (outcome) {
        if (outcome.emittedEvent) this.ctx.notifyProject(outcome.projectId, outcome.emittedEvent)
        this.ctx.notifyUsageStatus(outcome.projectId, outcome.usageSummary)
        if (!outcome.usageSummary.blocked) {
          unblocked.push({ projectId: outcome.projectId, usageSummary: outcome.usageSummary })
        }
      }
    }

    return unblocked
  }

  async grantProjectQuotaBonus(
    projectId: string,
    rawBody: unknown,
  ): Promise<{
    project: Project
    usageSummary: ProjectUsageSummary
    grantedBonusTokens: number
    unblocked: boolean
    emittedEvents: ProjectEvent[]
  }> {
    const body = GrantProjectQuotaRequestSchema.parse(rawBody)
    const policy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRow, {
        lockSubscription: false,
      })
      const eventIdemKey = body.idempotencyKey ? `quota-grant:${body.idempotencyKey}` : undefined

      let availableBalanceCredits: number | undefined
      if (policy?.overageMode === 'metered_overage') {
        const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
        availableBalanceCredits = acc.balanceCredits
      }

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT id FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
            availableBalanceCredits,
          })
          const existingProject = this.ctx.mapProjectRow(projRow, availableBalanceCredits, overlay)
          const existingSummary =
            existingProject.usageSummary ??
            evaluateUsageQuotaState({
              policy,
              billingMode,
              billableTokens: Number(projRow.usage_billable_tokens ?? 0),
              bonusTokens: Number(projRow.bonus_tokens ?? 0),
              availableBalanceCredits,
              subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
              trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
              trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
            })
          return {
            project: existingProject,
            usageSummary: existingSummary,
            grantedBonusTokens: 0,
            unblocked: false,
            emittedEvents: [] as ProjectEvent[],
            deduplicated: true,
          }
        }
      }

      const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      const nextBonus = Number(projRow.bonus_tokens ?? 0) + body.bonusTokens
      const nowIso = new Date().toISOString()

      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode,
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: Number(projRow.usage_input_tokens ?? 0),
        cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
        outputTokens: Number(projRow.usage_output_tokens ?? 0),
        billableTokens: Number(projRow.usage_billable_tokens ?? 0),
        turnCount: Number(projRow.usage_turn_count ?? 0),
        bonusTokens: nextBonus,
        monthlyTokensCharged: Number(projRow.usage_monthly_pass_tokens ?? 0),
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
        availableBalanceCredits,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: toIsoOrNull(projRow.usage_warned_at),
        overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
        blockedAt: toIsoOrNull(projRow.usage_blocked_at),
        updatedAt: nowIso,
        subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
      })

      const unblocked = wasBlocked && !evaluated.blocked
      const nextBlockedAt = evaluated.blocked
        ? (toIsoOrNull(projRow.usage_blocked_at) ?? nowIso)
        : null

      await client.query(
        `UPDATE projects
         SET bonus_tokens = $2,
             quota_status = $3,
             usage_blocked_at = $4,
             usage_updated_at = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nextBonus, evaluated.quotaStatus, nextBlockedAt, nowIso],
      )

      const { event } = await this.ctx.appendEventTx(
        client,
        projectId,
        { role: 'system', id: 'usage-quota' },
        {
          kind: 'milestone',
          stageId: unblocked ? 'quota.unblocked' : 'quota.bonus_granted',
          label: unblocked ? '已扩容并恢复自动处理' : '项目额度已扩容',
          status: 'completed',
          summary: `已为本项目增加 ${body.bonusTokens.toLocaleString('en-US')} 计量额度（${body.reason}）${unblocked ? '，自动处理已恢复' : ''}。`,
          lane: 'system',
        },
        eventIdemKey,
      )

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
        availableBalanceCredits,
      })
      const updatedProject = this.ctx.mapProjectRow(refreshed.rows[0]!, availableBalanceCredits, overlay)
      const finalSummary: ProjectUsageSummary = {
        ...evaluated,
        blockedAt: nextBlockedAt,
        updatedAt: nowIso,
      }

      return {
        project: { ...updatedProject, usageSummary: finalSummary },
        usageSummary: finalSummary,
        grantedBonusTokens: body.bonusTokens,
        unblocked,
        emittedEvents: [event],
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) {
        this.ctx.notifyProject(projectId, evt)
      }
      this.ctx.notifyUsageStatus(projectId, result.usageSummary)
    }

    return {
      project: result.project,
      usageSummary: result.usageSummary,
      grantedBonusTokens: result.grantedBonusTokens,
      unblocked: result.unblocked,
      emittedEvents: result.emittedEvents,
    }
  }

  async getProjectUsage(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{
    projectId: string
    usageSummary: ProjectUsageSummary
    history: ProjectUsageHistoryItem[]
  }> {
    await this.ctx.flushTrafficWrites()
    const projRes = await this.ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const row = projRes.rows[0]
    this.ctx.requireProjectAccess({ subject: String(row.subject) }, expectedAccess)

    const enriched = await this.ctx.enrichProjectRows([row])
    const project = enriched[0]!
    const policy = this.ctx.getUsageQuotaPolicy()
    const usageSummary =
      project.usageSummary ??
      evaluateUsageQuotaState({
        policy,
        billingMode: this.ctx.getBillingMode(),
        inputTokens: Number(row.usage_input_tokens ?? 0),
        cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
        outputTokens: Number(row.usage_output_tokens ?? 0),
        billableTokens: Number(row.usage_billable_tokens ?? 0),
        turnCount: Number(row.usage_turn_count ?? 0),
        bonusTokens: Number(row.bonus_tokens ?? 0),
        monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
        overageUnitsBilled: Number(row.overage_units_billed ?? 0),
        overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
        persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
        warnedAt: toIsoOrNull(row.usage_warned_at),
        overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
        blockedAt: toIsoOrNull(row.usage_blocked_at),
        updatedAt: toIsoOrNull(row.usage_updated_at),
        subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
        trafficBytesIn: Number(row.traffic_bytes_in ?? 0),
        trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
      })

    // Customer-safe history: intentionally omits agent_id, conversation_id, runner, model, metadata
    const histRes = await this.ctx.pool.query(
      `SELECT id, lane, input_tokens, cache_read_tokens, output_tokens, billable_tokens,
              turn_count, charged_credits, quota_status_after, created_at
       FROM project_usage_reports
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [projectId],
    )
    const history: ProjectUsageHistoryItem[] = histRes.rows.map((r) => ({
      id: String(r.id),
      lane: typeof r.lane === 'string' && r.lane.trim() ? r.lane.trim() : null,
      inputTokens: Number(r.input_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      billableTokens: Number(r.billable_tokens ?? 0),
      turnCount: Number(r.turn_count ?? 0),
      chargedCredits: Number(r.charged_credits ?? 0),
      quotaStatusAfter: (r.quota_status_after || 'normal') as ProjectQuotaStatus,
      createdAt: toIso(r.created_at),
    }))

    return { projectId, usageSummary, history }
  }

}
