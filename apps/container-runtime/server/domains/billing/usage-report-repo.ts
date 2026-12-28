import { randomUUID } from 'node:crypto'
import {
  ReportProjectUsageRequestSchema,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  type CreditLedgerEntry,
  type ModelUsageBreakdown,
  type Project,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectUsageSummary,
  type Soft5hPaceAdvisory,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapCreditLedgerEntry, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import { buildObjectiveMetersFromUsage, loadLocalActiveLanePoolsTx } from './billing-authority-helpers.ts'
import {
  EMPTY_ACTIVE_LEASE_TOTALS,
  applyLaneUsageDeltas,
  attachLaneQuotaToUsageSummary,
  buildLocalSubscriptionLanePools,
  clearBlockedStatusIfPoolsHaveRemaining,
  computeDualPoolUsageSettlement,
  isPointsPoolSubscription,
  parseUsageByLane,
  resolveLaneQuotaMessages,
} from './lane-quota-engine.ts'
import { attributeUsageLanesAndTiers } from './model-tier-metering.ts'
import {
  buildSoft5hPacePulseFacts,
  evaluateAccountSoft5hPaceTx,
  loadSoft5hPaceConfig,
} from './soft-5h-pace.ts'
import { computeAndAdvanceUsageStepDeltasTx } from './usage-steps-helper.ts'

export class UsageReportDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async reportProjectUsage(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    project: Project
    usageSummary: ProjectUsageSummary
    deduplicated: boolean
    appliedSteps: number
    deltaBillableTokens: number
    chargedCredits: number
    ledgerEntry: CreditLedgerEntry | null
    emittedEvents: ProjectEvent[]
    soft5hPaceAdvisory?: Soft5hPaceAdvisory | null
  }> {
    const body = ReportProjectUsageRequestSchema.parse(rawBody)
    const policy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()

    const result = await withTransaction(this.ctx.pool, async (client) => {
      // Lock Order #1: projects FOR UPDATE
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      const subject = String(projRow.subject)
      const agentId = agentIdHeader ?? (projRow.claimed_by ? String(projRow.claimed_by) : 'agent')

      // Lock Order #2: billing_subscriptions FOR UPDATE (via resolveProjectBillingContextTx)
      const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRow, {
        lockSubscription: true,
      })
      const { policy: lanePolicy, source: laneSource } = this.ctx.resolveLaneQuotaPolicy(
        billingCtx.account.laneQuotaOverride,
        { activePlanId: billingCtx.subscription?.planId ?? null, activePlanLaneQuotaPolicy: billingCtx.subscription?.planSnapshot?.laneQuotaPolicy ?? null },
      )

      // Idempotency check on (project_id, idempotency_key)
      const dupRes = await client.query(
        `SELECT * FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = $2`,
        [projectId, body.idempotencyKey],
      )
      if (dupRes.rows[0]) {
        const rep = dupRes.rows[0]
        let existingLedger: CreditLedgerEntry | null = null
        if (rep.ledger_entry_id) {
          const ledRes = await client.query(`SELECT * FROM credit_ledger WHERE id = $1`, [
            rep.ledger_entry_id,
          ])
          if (ledRes.rows[0]) existingLedger = mapCreditLedgerEntry(ledRes.rows[0])
        }
        let availBalance: number | undefined
        if (policy?.overageMode === 'metered_overage' || lanePolicy.enabled) {
          const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
          availBalance = acc.balanceCredits
        }
        const leasesMap = await this.ctx.getActiveLeaseTotalsByWalletTx(client, [
          billingCtx.walletSubject,
        ])
        const activeLeases = leasesMap.get(billingCtx.walletSubject) ?? EMPTY_ACTIVE_LEASE_TOTALS
        const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
          availableBalanceCredits: availBalance,
        })
        const existingProject = this.ctx.mapProjectRow(projRow, availBalance, {
          ...overlay,
          laneQuotaPolicy: lanePolicy,
          laneQuotaSource: laneSource,
          activeLeases,
        })
        const dupSubIsPoints = isPointsPoolSubscription(billingCtx.subscription)
        const dupPools =
          this.ctx.billingAuthority && this.ctx.billingAuthority.mode !== 'standalone'
            ? (this.ctx.billingAuthority.getCachedSnapshotForTx(subject, billingCtx.account)?.snapshot.pools ?? buildLocalSubscriptionLanePools(billingCtx.subscription))
            : buildLocalSubscriptionLanePools(billingCtx.subscription)
        const existingSummary =
          existingProject.usageSummary ??
          attachLaneQuotaToUsageSummary({
            summary: clearBlockedStatusIfPoolsHaveRemaining(
              evaluateUsageQuotaState({
                policy, billingMode, payerType: billingCtx.account.type, payerAccountId: billingCtx.account.id, payerName: billingCtx.account.name,
                inputTokens: Number(projRow.usage_input_tokens ?? 0), cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
                outputTokens: Number(projRow.usage_output_tokens ?? 0), billableTokens: Number(projRow.usage_billable_tokens ?? 0),
                turnCount: Number(projRow.usage_turn_count ?? 0), bonusTokens: Number(projRow.bonus_tokens ?? 0),
                monthlyTokensCharged: Number(projRow.usage_monthly_pass_tokens ?? 0),
                monthlyPassTokensTotal: !dupSubIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensTotal : null,
                monthlyPassTokensUsed: !dupSubIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensUsed : 0,
                monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
                ...(billingCtx.account.type === 'organization' ? { memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit, memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed } : {}),
                overageUnitsBilled: Number(projRow.overage_units_billed ?? 0), overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
                workerArrearsCredits: Number(projRow.worker_arrears_credits ?? 0), availableBalanceCredits: availBalance,
                persistedQuotaStatus: (projRow.quota_status || 'normal') as ProjectQuotaStatus,
                subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
                trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0), trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
              }),
              dupPools,
            ),
            usageQuotaPolicy: policy, lanePolicy, lanePolicySource: laneSource, availableBalanceCredits: availBalance, projRow, leases: activeLeases,
            ...(dupPools ? { pools: dupPools } : {}),
          })
        return {
          project: existingProject,
          usageSummary: existingSummary,
          deduplicated: true,
          appliedSteps: Number(rep.applied_steps ?? 0),
          deltaBillableTokens: Number(rep.billable_tokens ?? 0),
          chargedCredits: Number(rep.charged_credits ?? 0),
          ledgerEntry: existingLedger,
          emittedEvents: [] as ProjectEvent[],
        }
      }

      // Compute step deltas with atomic conversation watermark filtering
      const {
        deltaInput, deltaCacheRead, deltaOutput, rootBillableTokens, subagentBillableTokens,
        appliedSteps, stepFrom, stepTo, effectiveModel, newSubagentRuns, reportConversationId,
        computedByModel, rootByTier, subagentByTier, computedByTier,
      } = await computeAndAdvanceUsageStepDeltasTx(client, {
        projectId, lane: body.lane, model: body.model, conversationId: body.conversationId,
        inputTokens: body.inputTokens, cacheReadTokens: body.cacheReadTokens, outputTokens: body.outputTokens,
        steps: body.steps, conversationSteps: body.conversationSteps, subagentRunsCount: body.subagentRunsCount, policy,
      })

      const hasStepArray =
        (body.conversationSteps !== undefined && body.conversationSteps.some((c) => c.steps.length > 0)) ||
        (body.steps !== undefined && body.steps.length > 0)
      const effectiveTurnCount = hasStepArray && appliedSteps === 0 ? 0 : body.turnCount
      const deltaBillableTokens = rootBillableTokens + subagentBillableTokens

      const effectiveByModel: Record<string, ModelUsageBreakdown> =
        Object.keys(computedByModel).length > 0
          ? computedByModel
          : hasStepArray && appliedSteps === 0
            ? {}
            : (body.byModel ?? {})

      const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
      const nextInput = Number(projRow.usage_input_tokens ?? 0) + deltaInput
      const nextCacheRead = Number(projRow.usage_cache_read_tokens ?? 0) + deltaCacheRead
      const nextOutput = Number(projRow.usage_output_tokens ?? 0) + deltaOutput
      const nextBillable = Number(projRow.usage_billable_tokens ?? 0) + deltaBillableTokens
      const nextTurns = Number(projRow.usage_turn_count ?? 0) + effectiveTurnCount
      const nextSubagentRunsCount = Number(projRow.usage_subagent_runs_count ?? 0) + newSubagentRuns
      const projTrafficBytesIn = Number(projRow.traffic_bytes_in ?? 0)
      const projTrafficBytesOut = Number(projRow.traffic_bytes_out ?? 0)
      const bonusTokens = Number(projRow.bonus_tokens ?? 0)
      const prevMonthlyPassTokens = Number(projRow.usage_monthly_pass_tokens ?? 0)
      const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)
      const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
      const prevWorkerArrears = Number(projRow.worker_arrears_credits ?? 0)
      const prevWorkerPausedAt = toIsoOrNull(projRow.worker_quota_paused_at)
      const prevUsageByLane = parseUsageByLane(projRow.usage_by_lane, projRow)

      // Attribute weighted tokens & per-tier breakdowns across protected vs gated lanes
      const {
        effectiveLane, effectiveLaneClass, deltaProtectedBillable, deltaGatedBillable,
        protectedLaneKey, gatedLaneKey, protectedByTier, gatedByTier,
      } = attributeUsageLanesAndTiers({
        lane: body.lane, lanePolicy, deltaBillableTokens, rootBillableTokens, subagentBillableTokens,
        rootByTier, subagentByTier, computedByTier,
      })

      // Organization per-member monthly usage attribution
      let nextMemberTokensUsed = billingCtx.memberMonthlyTokensUsed
      if (billingCtx.account.type === 'organization' && deltaBillableTokens > 0) {
        const memUpsert = await client.query(
          `INSERT INTO billing_member_period_usage (
             billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
           ) VALUES ($1, $2, $3, $4, 0, NOW())
           ON CONFLICT (billing_account_id, subject, period_key)
           DO UPDATE SET
             billable_tokens = billing_member_period_usage.billable_tokens + EXCLUDED.billable_tokens,
             updated_at = NOW()
           RETURNING billable_tokens`,
          [billingCtx.account.id, subject, billingCtx.periodKey, deltaBillableTokens],
        )
        nextMemberTokensUsed = Number(memUpsert.rows[0]?.billable_tokens ?? nextMemberTokensUsed)
      }

      // Lock Order #3: credit_accounts FOR UPDATE (strictly AFTER projects & billing_subscriptions)
      const needsWalletLock = policy?.overageMode === 'metered_overage' || lanePolicy.enabled
      let availableBalanceCredits: number | undefined
      if (needsWalletLock) {
        const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
        availableBalanceCredits = acc.balanceCredits
      }

      // Lock Order #4: settle matching worker_dispatch_leases row (if metadata.dispatchId provided)
      const metaDispatchId =
        typeof body.metadata?.dispatchId === 'string' && body.metadata.dispatchId.trim()
          ? body.metadata.dispatchId.trim()
          : null
      if (metaDispatchId) {
        await this.ctx.settleWorkerDispatchLeaseTx(client, projectId, metaDispatchId)
      }

      // Layer 1 Pass + Layer 3 Wallet Dual-Pool Settlement (inviolable protected floor!)
      // NEVER absorb `monthly_tokens_used` on `pool_unit = 'points'` rows (P0-4/P0-5),
      // and NEVER absorb gated tokens into frozen unpaid trial passes (P1-7)!
      const activeSubIsPoints =
        billingCtx.subscription?.poolUnit === 'points' || (billingCtx.subscription?.poolPointsTotal ?? 0) > 0
      const activeSubIsFrozenTrial =
        Boolean(billingCtx.subscription?.workerFrozenReason) &&
        (billingCtx.subscription?.planKind === 'trial_welcome' || billingCtx.subscription?.planKind === 'referral_trial')
      const subTotal = !activeSubIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensTotal : 0
      const subRemaining = !activeSubIsPoints && billingCtx.subscription
        ? Math.max(0, subTotal - billingCtx.subscription.monthlyTokensUsed)
        : 0
      const prevNonPassBillable = Math.max(
        0,
        Number(projRow.usage_billable_tokens ?? 0) - prevMonthlyPassTokens,
      )
      const settlement = computeDualPoolUsageSettlement({
        deltaProtectedBillable,
        deltaGatedBillable,
        subTotal,
        subRemaining,
        balanceBefore: availableBalanceCredits ?? 0,
        payerType: billingCtx.account.type,
        effectiveIncluded: (policy?.includedTokensPerProject ?? 0) + bonusTokens,
        prevNonPassBillable,
        prevCreditsCharged,
        prevWorkerArrears,
        overageMode: policy?.overageMode ?? null,
        overageUnitTokens: policy?.overageUnitTokens ?? 0,
        overageCreditsPerUnit: policy?.overageCreditsPerUnit ?? 0,
        policy: lanePolicy,
        disallowGatedPass: activeSubIsFrozenTrial,
      })

      const passAbsorbed = settlement.totalPassAbsorbed
      let nextSubTokensUsed = billingCtx.subscription ? billingCtx.subscription.monthlyTokensUsed : 0
      if (billingCtx.subscription && !activeSubIsPoints && passAbsorbed > 0) {
        nextSubTokensUsed += passAbsorbed
        const subNextReset = (billingCtx.subscription as { nextResetAt?: string | null }).nextResetAt ?? null
        await client.query(
          `UPDATE billing_subscriptions
           SET monthly_tokens_used = $2, next_reset_at = $3::timestamptz, updated_at = NOW()
           WHERE id = $1`,
          [billingCtx.subscription.id, nextSubTokensUsed, subNextReset],
        )
      }
      const nextMonthlyPassTokens = prevMonthlyPassTokens + passAbsorbed
      const nonPassBillable = settlement.nextNonPassBillable

      let nextUnitsBilled = prevUnitsBilled
      let nextCreditsCharged = prevCreditsCharged
      let chargedCredits = 0
      let ledgerEntry: CreditLedgerEntry | null = null
      let nextWorkerArrears = settlement.nextWorkerArrears
      let effProtectedChargeNow = settlement.protectedChargeNow
      let effGatedChargeNow = settlement.gatedChargeNow
      let effWorkerArrearsDelta = settlement.newWorkerArrearsDelta
      const nowIso = new Date().toISOString()

      const billingAuth = this.ctx.billingAuthority
      let remoteOutboxIds: string[] = []
      let objectiveMetersJson = JSON.stringify(buildObjectiveMetersFromUsage({
        lane: effectiveLane, deltaInput, deltaCacheRead, deltaOutput, deltaBillableTokens, effectiveModel,
        byTier: computedByTier, modelTierOverrides: policy?.modelTierOverrides,
        emitTierMeters: Boolean(billingAuth?.storeTierMetersEnabled), metadata: body.metadata,
      }))
      let reportAuthorityMode = 'standalone'
      const hasLocalPricing = Boolean(policy?.overageMode === 'metered_overage' && policy.overageUnitTokens > 0 && policy.overageCreditsPerUnit > 0)
      const turnDue = Math.max(0, settlement.totalDueCredits - prevCreditsCharged - prevWorkerArrears)
      const hasStandalonePointsPool =
        activeSubIsPoints ||
        (billingAuth?.mode === 'standalone' && hasLocalPricing && (await client.query(
          `SELECT 1 FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() AND (pool_unit = 'points' OR pool_points_total > 0) LIMIT 1`,
          [billingCtx.account.id],
        )).rows.length > 0)
      const chargeLocalWalletTx = async (amount: number, reason: string, idemKey: string) => {
        const c = await this.ctx.chargeCreditsTx(client, { subject: billingCtx.walletSubject, projectId, amountCredits: amount, reason, idempotencyKey: idemKey, metadata: { billingAccountId: billingCtx.account.id, actorSubject: subject, lane: body.lane ?? null } })
        ledgerEntry = c.entry
        return { balanceAfter: c.account.balanceCredits, entryId: c.entry.id }
      }
      const authorityDebitInput = {
        projectId, subject, billingAccount: billingCtx.account, walletSubject: billingCtx.walletSubject,
        lane: effectiveLane, isGatedLane: lanePolicy.enabled && effectiveLaneClass === 'gated',
        idempotencyKey: body.idempotencyKey, occurredAt: nowIso, deltaInput, deltaCacheRead, deltaOutput,
        deltaBillableTokens, deltaProtectedBillable, deltaGatedBillable, protectedLane: protectedLaneKey, gatedLane: gatedLaneKey,
        effectiveModel, byTier: computedByTier, protectedByTier, gatedByTier, modelTierOverrides: policy?.modelTierOverrides,
        turnDueCredits: turnDue, protectedDueCredits: settlement.protectedDue, gatedDueCredits: settlement.gatedDue,
        localPassAbsorbed: passAbsorbed, hasLocalPricing, lanePolicy, metadata: body.metadata, chargeLocalWalletTx,
      }

      if (billingAuth && billingAuth.mode !== 'standalone') {
        const remotePrep = await billingAuth.prepareRemoteUsageDebitTx(client, authorityDebitInput)
        remoteOutboxIds = remotePrep.outboxIds
        objectiveMetersJson = JSON.stringify(remotePrep.objectiveMeters)
        reportAuthorityMode = remotePrep.authorityMode
        chargedCredits = remotePrep.localWalletCharged
        effProtectedChargeNow = remotePrep.localProtectedCharged
        effGatedChargeNow = remotePrep.localGatedCharged
        effWorkerArrearsDelta = remotePrep.localWorkerArrearsDelta
        nextWorkerArrears = prevWorkerArrears + effWorkerArrearsDelta
        if (remotePrep.localWalletBalanceAfter !== undefined) availableBalanceCredits = remotePrep.localWalletBalanceAfter
        nextCreditsCharged = prevCreditsCharged + remotePrep.localPointsPoolDebited + remotePrep.localWalletCharged + remotePrep.storeQueuedCredits
        if (policy && policy.overageCreditsPerUnit > 0) nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
      } else if (billingAuth && hasStandalonePointsPool && hasLocalPricing) {
        const spRes = await billingAuth.applyStandalonePointsUsageTx(client, authorityDebitInput)
        objectiveMetersJson = JSON.stringify(spRes.objectiveMeters)
        chargedCredits = spRes.localWalletCharged
        effProtectedChargeNow = spRes.localProtectedCharged
        effGatedChargeNow = spRes.localGatedCharged
        effWorkerArrearsDelta = spRes.localWorkerArrearsDelta
        nextWorkerArrears = prevWorkerArrears + effWorkerArrearsDelta
        if (spRes.localWalletBalanceAfter !== undefined) availableBalanceCredits = spRes.localWalletBalanceAfter
        nextCreditsCharged = prevCreditsCharged + spRes.localPointsPoolDebited + spRes.localWalletCharged
        if (policy && policy.overageCreditsPerUnit > 0) nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
      } else if (policy?.overageMode === 'metered_overage' && settlement.totalChargeNow > 0) {
        const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
        const charged = await this.ctx.chargeCreditsTx(client, {
          subject: billingCtx.walletSubject, projectId, amountCredits: settlement.totalChargeNow,
          reason: effectiveIncluded === 0 ? `按量计费扣费（${settlement.targetUnits} 计量单位，${projectId}）` : `Metered overage charge (${settlement.targetUnits} units, ${projectId})`,
          idempotencyKey: `usage:${projectId}:${body.idempotencyKey}`,
          metadata: { overageTokens: settlement.overageTokens, targetUnits: settlement.targetUnits, totalDueCredits: settlement.totalDueCredits, reportIdempotencyKey: body.idempotencyKey, lane: body.lane ?? null, protectedChargeNow: settlement.protectedChargeNow, gatedChargeNow: settlement.gatedChargeNow, workerArrearsDelta: settlement.newWorkerArrearsDelta, billingAccountId: billingCtx.account.id, actorSubject: subject, monthlyPassAbsorbed: passAbsorbed },
        })
        chargedCredits = settlement.totalChargeNow
        ledgerEntry = charged.entry
        availableBalanceCredits = charged.account.balanceCredits
        nextCreditsCharged = prevCreditsCharged + settlement.totalChargeNow
        nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
        if (billingCtx.account.type === 'organization') {
          await client.query(
            `INSERT INTO billing_member_period_usage (billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at)
             VALUES ($1, $2, $3, 0, $4, NOW()) ON CONFLICT (billing_account_id, subject, period_key)
             DO UPDATE SET overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged, updated_at = NOW()`,
            [billingCtx.account.id, subject, billingCtx.periodKey, settlement.totalChargeNow],
          )
        }
      }

      const laneDeltas: Record<string, { billableTokens?: number; creditsCharged?: number; arrearsDelta?: number }> = {}
      if (protectedLaneKey && (deltaProtectedBillable > 0 || effProtectedChargeNow > 0)) {
        laneDeltas[protectedLaneKey] = { billableTokens: deltaProtectedBillable, creditsCharged: effProtectedChargeNow }
      }
      if (gatedLaneKey && (deltaGatedBillable > 0 || effGatedChargeNow > 0 || effWorkerArrearsDelta > 0)) {
        const cur = laneDeltas[gatedLaneKey] ?? {}
        laneDeltas[gatedLaneKey] = {
          billableTokens: (cur.billableTokens ?? 0) + deltaGatedBillable,
          creditsCharged: (cur.creditsCharged ?? 0) + effGatedChargeNow,
          arrearsDelta: (cur.arrearsDelta ?? 0) + effWorkerArrearsDelta,
        }
      }
      const nextUsageByLane = applyLaneUsageDeltas(prevUsageByLane, laneDeltas)
      const nextFrontdeskTokens = Number(projRow.usage_frontdesk_billable_tokens ?? 0) + (protectedLaneKey === 'frontdesk' ? deltaProtectedBillable : 0)
      const nextWorkerTokens = Number(projRow.usage_worker_billable_tokens ?? 0) + (gatedLaneKey === 'worker' ? deltaGatedBillable : 0)
      const nextFrontdeskCredits = Number(projRow.usage_frontdesk_credits_charged ?? 0) + (protectedLaneKey === 'frontdesk' ? effProtectedChargeNow : 0)
      const nextWorkerCredits = Number(projRow.usage_worker_credits_charged ?? 0) + (gatedLaneKey === 'worker' ? effGatedChargeNow : 0)

      const prevWarnedAt = toIsoOrNull(projRow.usage_warned_at)
      const prevOverageStartedAt = toIsoOrNull(projRow.usage_overage_started_at)
      const prevBlockedAt = toIsoOrNull(projRow.usage_blocked_at)

      const refreshedSub = billingCtx.subscription
        ? await this.ctx.getActiveSubscriptionTx(client, billingCtx.account.id, false)
        : null
      const cachedRemoteMeta =
        billingAuth && billingAuth.mode !== 'standalone'
          ? billingAuth.getCachedSnapshotForTx(subject, billingCtx.account)
          : null
      const localLanePools =
        !cachedRemoteMeta?.snapshot.pools?.length
          ? await loadLocalActiveLanePoolsTx(client, billingCtx.account.id, billingAuth?.appId ?? 'default')
          : undefined
      const effectivePools = cachedRemoteMeta?.snapshot.pools?.length
        ? cachedRemoteMeta.snapshot.pools
        : (localLanePools ?? buildLocalSubscriptionLanePools(refreshedSub ?? billingCtx.subscription))
      const evalBalanceCredits = cachedRemoteMeta
        ? Math.max(availableBalanceCredits ?? 0, cachedRemoteMeta.snapshot.wallet.effectiveTotalBalancePoints)
        : availableBalanceCredits

      const evaluated = clearBlockedStatusIfPoolsHaveRemaining(
        evaluateUsageQuotaState({
          policy, billingMode, payerType: billingCtx.account.type, payerAccountId: billingCtx.account.id, payerName: billingCtx.account.name,
          inputTokens: nextInput, cacheReadTokens: nextCacheRead, outputTokens: nextOutput, billableTokens: nextBillable,
          turnCount: nextTurns, bonusTokens, monthlyTokensCharged: nextMonthlyPassTokens,
          monthlyPassTokensTotal: !activeSubIsPoints && billingCtx.subscription ? billingCtx.subscription.monthlyTokensTotal : null,
          monthlyPassTokensUsed: !activeSubIsPoints ? nextSubTokensUsed : 0,
          monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
          ...(billingCtx.account.type === 'organization' ? { memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit, memberMonthlyTokensUsed: nextMemberTokensUsed } : {}),
          overageUnitsBilled: nextUnitsBilled, overageCreditsCharged: nextCreditsCharged, workerArrearsCredits: nextWorkerArrears,
          availableBalanceCredits: evalBalanceCredits, persistedQuotaStatus: prevQuotaStatus,
          warnedAt: prevWarnedAt, overageStartedAt: prevOverageStartedAt, blockedAt: prevBlockedAt, updatedAt: nowIso,
          subagentRunsCount: nextSubagentRunsCount, trafficBytesIn: projTrafficBytesIn, trafficBytesOut: projTrafficBytesOut,
        }),
        effectivePools,
      )

      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      const nowBlocked = evaluated.blocked

      let nextWarnedAt = prevWarnedAt
      let nextOverageStartedAt = prevOverageStartedAt
      let nextBlockedAt = nowBlocked ? (prevBlockedAt ?? nowIso) : null
      const emittedEvents: ProjectEvent[] = []

      if (policy || evaluated.quotaStatus === 'blocked_member_limit') {
        if (policy && !prevWarnedAt && evaluated.quotaStatus === 'warning') {
          nextWarnedAt = nowIso
          const warnSummary =
            policy.overageMode === 'metered_overage'
              ? `本项目包含额度已使用 ${evaluated.usagePercent}%（${nonPassBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}）。超出包含额度后将自动切换为按量计费（每 ${policy.overageUnitTokens.toLocaleString('en-US')} 计量单位 ¥${(policy.overageCreditsPerUnit / 100).toFixed(2)}）${policy.waiveFlatRevisionFeeInOverage ? '，并免收固定修改费' : ''}。`
              : policy.overageMode === 'hard_stop'
                ? `本项目包含额度已使用 ${evaluated.usagePercent}%（${nonPassBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}），用完后将暂停自动处理。`
                : `本项目包含额度已使用 ${evaluated.usagePercent}%（${nonPassBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}）。`
          const { event } = await this.ctx.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.warning',
              label: `额度预警（已使用 ${evaluated.usagePercent}%）`,
              status: 'in_progress',
              progress: Math.min(100, evaluated.usagePercent),
              summary: warnSummary,
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }

        if (
          policy &&
          !prevOverageStartedAt &&
          evaluated.quotaStatus === 'metered_overage' &&
          evaluated.effectiveIncludedTokens > 0
        ) {
          nextOverageStartedAt = nowIso
          if (!nextWarnedAt) nextWarnedAt = nowIso
          const { event } = await this.ctx.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.metered_overage',
              label: '已自动切换按量超额计费',
              status: 'in_progress',
              summary: `本项目包含额度已用完，已自动切换为按量超额计费（每 ${policy.overageUnitTokens.toLocaleString('en-US')} 计量单位 ¥${(policy.overageCreditsPerUnit / 100).toFixed(2)}）${evaluated.flatRevisionFeeWaived ? '，后续修订免收固定修改费' : ''}。`,
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }

        if (
          (!wasBlocked && nowBlocked) ||
          (wasBlocked && nowBlocked && prevQuotaStatus !== evaluated.quotaStatus)
        ) {
          nextBlockedAt = nowIso
          if (!nextWarnedAt) nextWarnedAt = nowIso
          const stageId =
            evaluated.quotaStatus === 'blocked_hard_cap'
              ? 'quota.blocked_hard_cap'
              : evaluated.quotaStatus === 'blocked_member_limit'
                ? 'quota.blocked_member_limit'
                : 'quota.blocked_insufficient_credits'
          const label =
            evaluated.quotaStatus === 'blocked_hard_cap'
              ? '项目额度已达上限'
              : evaluated.quotaStatus === 'blocked_member_limit'
                ? '个人月度限额已达上限'
                : '余额不足已暂停自动处理'
          const { event } = await this.ctx.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId,
              label,
              status: 'blocked',
              summary: evaluated.blockReason ?? '项目自动处理已暂停。',
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        } else if (wasBlocked && !nowBlocked) {
          nextBlockedAt = null
          const { event } = await this.ctx.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '项目自动处理已恢复',
              status: 'completed',
              summary: '项目额度/余额已恢复，工作室将继续为您处理。',
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }
      }

      const leaseMap = await this.ctx.getActiveLeaseTotalsByWalletTx(client, [
        billingCtx.walletSubject,
      ])
      const activeLeases = leaseMap.get(billingCtx.walletSubject) ?? EMPTY_ACTIVE_LEASE_TOTALS
      const evaluatedWithLane = attachLaneQuotaToUsageSummary({
        summary: {
          ...evaluated, frontdeskBillableTokens: nextFrontdeskTokens, workerBillableTokens: nextWorkerTokens,
          frontdeskCreditsCharged: nextFrontdeskCredits, workerCreditsCharged: nextWorkerCredits,
          workerArrearsCredits: nextWorkerArrears, usageByLane: nextUsageByLane,
        },
        usageQuotaPolicy: policy, lanePolicy, lanePolicySource: laneSource,
        availableBalanceCredits: evalBalanceCredits, leases: activeLeases,
        ...(effectivePools ? { pools: effectivePools } : {}),
      })
      const nextWorkerState = evaluatedWithLane.laneQuota?.workerQuotaState ?? 'available'
      let nextWorkerPausedAt = prevWorkerPausedAt
      let enteredReserveNow = false
      if (lanePolicy.enabled && !prevWorkerPausedAt && nextWorkerState === 'reserve_only') {
        enteredReserveNow = true
        nextWorkerPausedAt = nowIso
        const msgs = resolveLaneQuotaMessages(lanePolicy)
        const { event } = await this.ctx.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.worker_reserve_protected',
            label: '主顾问保底保护已生效',
            status: 'in_progress',
            summary: msgs.workerReserveProtected,
            lane: 'system',
          },
        )
        emittedEvents.push(event)
      } else if (nextWorkerState === 'available') {
        nextWorkerPausedAt = null
      }

      await client.query(
        `UPDATE projects
         SET billing_account_id = COALESCE(billing_account_id, $14),
             quota_status = $2,
             usage_input_tokens = $3,
             usage_cache_read_tokens = $4,
             usage_output_tokens = $5,
             usage_billable_tokens = $6,
             usage_monthly_pass_tokens = $15,
             usage_turn_count = $7,
             overage_units_billed = $8,
             overage_credits_charged = $9,
             usage_warned_at = $10,
             usage_overage_started_at = $11,
             usage_blocked_at = $12,
             usage_updated_at = $13,
             usage_subagent_runs_count = $16,
             usage_frontdesk_billable_tokens = $17,
             usage_worker_billable_tokens = $18,
             usage_frontdesk_credits_charged = $19,
             usage_worker_credits_charged = $20,
             usage_by_lane = $21::jsonb,
             worker_arrears_credits = $22,
             worker_quota_paused_at = $23,
             updated_at = NOW()
         WHERE id = $1`,
        [
          projectId,
          evaluated.quotaStatus,
          nextInput,
          nextCacheRead,
          nextOutput,
          nextBillable,
          nextTurns,
          nextUnitsBilled,
          nextCreditsCharged,
          nextWarnedAt,
          nextOverageStartedAt,
          nextBlockedAt,
          nowIso,
          billingCtx.account.id,
          nextMonthlyPassTokens,
          nextSubagentRunsCount,
          nextFrontdeskTokens,
          nextWorkerTokens,
          nextFrontdeskCredits,
          nextWorkerCredits,
          JSON.stringify(nextUsageByLane),
          nextWorkerArrears,
          nextWorkerPausedAt,
        ],
      )

      // Canonical lock order: projects locked/updated BEFORE project_traffic_daily
      if (newSubagentRuns > 0) {
        const dayUtc = nowIso.slice(0, 10)
        await client.query(
          `INSERT INTO project_traffic_daily (
             project_id, day_utc, subject, billing_account_id,
             subagent_runs_count, updated_at
           ) VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (project_id, day_utc) DO UPDATE SET
             subject = EXCLUDED.subject,
             billing_account_id = COALESCE(EXCLUDED.billing_account_id, project_traffic_daily.billing_account_id),
             subagent_runs_count = project_traffic_daily.subagent_runs_count + EXCLUDED.subagent_runs_count,
             updated_at = NOW()`,
          [projectId, dayUtc, subject, billingCtx.account.id, newSubagentRuns],
        )
      }

      const reportId = `urg_${randomUUID().slice(0, 12)}`
      await client.query(
        `INSERT INTO project_usage_reports (
           id, project_id, subject, billing_account_id, actor_subject, agent_id, idempotency_key,
           lane, runner, model, conversation_id, step_from, step_to, applied_steps,
           input_tokens, cache_read_tokens, output_tokens, billable_tokens, monthly_pass_tokens_delta,
           turn_count, charged_credits, ledger_entry_id, quota_status_after,
           subagent_runs_count, by_model, metadata, objective_meters, authority_mode, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25::jsonb, $26::jsonb, $27::jsonb, $28, NOW()
         )`,
        [
          reportId, projectId, subject, billingCtx.account.id, subject, agentId, body.idempotencyKey,
          body.lane ?? null, body.runner ?? null, effectiveModel, reportConversationId, stepFrom, stepTo, appliedSteps,
          deltaInput, deltaCacheRead, deltaOutput, deltaBillableTokens, passAbsorbed,
          effectiveTurnCount, chargedCredits, ledgerEntry?.id ?? null, evaluated.quotaStatus,
          newSubagentRuns, JSON.stringify(effectiveByModel), JSON.stringify(body.metadata ?? {}),
          objectiveMetersJson, reportAuthorityMode,
        ],
      )

      await enqueueTelemetryEvent(client, {
        idempotencyKey: `usage:${reportId}`,
        occurredAt: nowIso,
        eventType: 'usage.reported',
        externalOrderId: projectId,
        customerRef: subject,
        model: effectiveModel,
        revenueFen: 0,
        creditsDelta: chargedCredits,
        inputTokens: deltaInput,
        cacheReadTokens: deltaCacheRead,
        outputTokens: deltaOutput,
        billableTokens: deltaBillableTokens,
        turnCount: effectiveTurnCount,
        status: evaluated.quotaStatus,
        dimensions: {
          ...this.ctx.telemetryBaseDimensions(),
          lane: body.lane ?? null,
          runner: body.runner ?? null,
          quotaStatus: evaluated.quotaStatus,
        },
      })

      const soft5hPaceConfig =
        billingAuth?.soft5hPaceConfig ?? loadSoft5hPaceConfig(process.env)
      const soft5hPace = await evaluateAccountSoft5hPaceTx(client, {
        config: soft5hPaceConfig,
        billingAccountId: billingCtx.account.id,
        subject,
        pools: effectivePools,
        usageQuotaPolicy: policy,
        reportId,
        now: new Date(nowIso),
      })

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.ctx.buildBillingOverlayFromContext(
        refreshedSub ? { ...billingCtx, subscription: refreshedSub } : billingCtx,
        { monthlyPassTokensUsed: nextSubTokensUsed, memberMonthlyTokensUsed: nextMemberTokensUsed, availableBalanceCredits: evalBalanceCredits },
      )
      const updatedProject = this.ctx.mapProjectRow(refreshed.rows[0]!, evalBalanceCredits, {
        ...overlay,
        ...(effectivePools ? { pools: effectivePools } : {}),
        laneQuotaPolicy: lanePolicy, laneQuotaSource: laneSource, activeLeases,
      })
      const finalSummary: ProjectUsageSummary = {
        ...evaluatedWithLane,
        warnedAt: nextWarnedAt,
        overageStartedAt: nextOverageStartedAt,
        blockedAt: nextBlockedAt,
        updatedAt: nowIso,
      }

      return {
        project: { ...updatedProject, usageSummary: finalSummary },
        usageSummary: finalSummary,
        deduplicated: false,
        appliedSteps,
        deltaBillableTokens,
        chargedCredits,
        ledgerEntry,
        emittedEvents,
        remoteOutboxIds,
        enteredReserveNow,
        soft5hPace,
        ownerSubject: subject,
        reportId,
        planLabel: billingCtx.subscription?.planLabel ?? null,
      }
    })

    let finalChargedCredits = result.chargedCredits
    const remoteOutboxIds = !result.deduplicated && 'remoteOutboxIds' in result ? result.remoteOutboxIds : undefined
    if (remoteOutboxIds && remoteOutboxIds.length > 0 && this.ctx.billingAuthority) {
      const delivery = await this.ctx.billingAuthority.settleRemoteUsageDebitPostTx(remoteOutboxIds)
      if (delivery?.outcome === 'sent' && delivery.receipt) {
        finalChargedCredits += Math.ceil(Number(delivery.receipt.chargedPoints ?? 0))
      }
    }
    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) this.ctx.notifyProject(projectId, evt)
      this.ctx.notifyUsageStatus(projectId, result.usageSummary)
      if ('enteredReserveNow' in result && result.enteredReserveNow) {
        const lq = result.usageSummary.laneQuota
        this.ctx.eventsBus.emit('agent_pulse_cue', {
          topic: 'quota.reserve_entered',
          ownerSubject: result.ownerSubject,
          projectId,
          facts: {
            totalBalanceCredits: lq?.totalBalanceCredits ?? 0,
            protectedFloorCredits: lq?.protectedFloorCredits ?? 0,
            workerSpendableCredits: lq?.workerSpendableCredits ?? 0,
            planLabel: result.planLabel,
          },
          idempotencyKey: `reserve:${projectId}:${result.reportId}`,
        })
      }
      if ('soft5hPace' in result && result.soft5hPace?.advisory.triggered) {
        this.ctx.eventsBus.emit('agent_pulse_cue', {
          topic: 'quota.pace_5h_advisory',
          ownerSubject: result.ownerSubject,
          projectId,
          facts: buildSoft5hPacePulseFacts(result.soft5hPace.advisory),
          idempotencyKey: `pace5h:${projectId}:${result.soft5hPace.cooldownBucket}`,
        })
      }
    }
    return {
      project: result.project, usageSummary: result.usageSummary, deduplicated: result.deduplicated,
      appliedSteps: result.appliedSteps, deltaBillableTokens: result.deltaBillableTokens,
      chargedCredits: finalChargedCredits, ledgerEntry: result.ledgerEntry, emittedEvents: result.emittedEvents,
      ...('soft5hPace' in result ? { soft5hPaceAdvisory: result.soft5hPace?.advisory ?? null } : {}),
    }
  }

}
