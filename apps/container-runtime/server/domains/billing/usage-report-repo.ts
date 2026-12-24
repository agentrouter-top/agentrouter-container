import { randomUUID } from 'node:crypto'
import {
  ReportProjectUsageRequestSchema,
  computeBillableTokens,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  type CreditLedgerEntry,
  type ModelUsageBreakdown,
  type Project,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapCreditLedgerEntry, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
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
        if (policy?.overageMode === 'metered_overage') {
          const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
          availBalance = acc.balanceCredits
        }
        const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
          availableBalanceCredits: availBalance,
        })
        const existingProject = this.ctx.mapProjectRow(projRow, availBalance, overlay)
        const existingSummary =
          existingProject.usageSummary ??
          evaluateUsageQuotaState({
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
            ...(billingCtx.account.type === 'organization'
              ? {
                  memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
                  memberMonthlyTokensUsed: billingCtx.memberMonthlyTokensUsed,
                }
              : {}),
            overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
            overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
            availableBalanceCredits: availBalance,
            persistedQuotaStatus: (projRow.quota_status || 'normal') as ProjectQuotaStatus,
            subagentRunsCount: Number(projRow.usage_subagent_runs_count ?? 0),
            trafficBytesIn: Number(projRow.traffic_bytes_in ?? 0),
            trafficBytesOut: Number(projRow.traffic_bytes_out ?? 0),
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
        deltaInput,
        deltaCacheRead,
        deltaOutput,
        appliedSteps,
        stepFrom,
        stepTo,
        effectiveModel,
        newSubagentRuns,
        reportConversationId,
        computedByModel,
      } = await computeAndAdvanceUsageStepDeltasTx(client, {
        projectId,
        lane: body.lane,
        model: body.model,
        conversationId: body.conversationId,
        inputTokens: body.inputTokens,
        cacheReadTokens: body.cacheReadTokens,
        outputTokens: body.outputTokens,
        steps: body.steps,
        conversationSteps: body.conversationSteps,
        subagentRunsCount: body.subagentRunsCount,
        policy,
      })

      const hasStepArray =
        (body.conversationSteps !== undefined &&
          body.conversationSteps.some((c) => c.steps.length > 0)) ||
        (body.steps !== undefined && body.steps.length > 0)
      const effectiveTurnCount = hasStepArray && appliedSteps === 0 ? 0 : body.turnCount

      const deltaBillableTokens = computeBillableTokens(
        { inputTokens: deltaInput, cacheReadTokens: deltaCacheRead, outputTokens: deltaOutput },
        policy
          ? {
              cacheReadWeightBps: policy.cacheReadWeightBps,
              outputWeightBps: policy.outputWeightBps,
            }
          : undefined,
      )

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

      // Layer 1: Active Monthly Pass Pool deduction (0 wallet credits!)
      let passAbsorbed = 0
      let nextSubTokensUsed = billingCtx.subscription ? billingCtx.subscription.monthlyTokensUsed : 0
      if (billingCtx.subscription && deltaBillableTokens > 0) {
        const subRemaining = Math.max(
          0,
          billingCtx.subscription.monthlyTokensTotal - billingCtx.subscription.monthlyTokensUsed,
        )
        passAbsorbed = Math.min(deltaBillableTokens, subRemaining)
        if (passAbsorbed > 0) {
          await client.query(
            `UPDATE billing_subscriptions
             SET monthly_tokens_used = monthly_tokens_used + $2, updated_at = NOW()
             WHERE id = $1`,
            [billingCtx.subscription.id, passAbsorbed],
          )
          nextSubTokensUsed += passAbsorbed
        }
      }
      const nextMonthlyPassTokens = prevMonthlyPassTokens + passAbsorbed
      const nonPassBillable = Math.max(0, nextBillable - nextMonthlyPassTokens)

      let nextUnitsBilled = prevUnitsBilled
      let nextCreditsCharged = prevCreditsCharged
      let chargedCredits = 0
      let ledgerEntry: CreditLedgerEntry | null = null
      let availableBalanceCredits: number | undefined

      // Lock Order #3: Layer 2 & Layer 3 -> credit_accounts FOR UPDATE (strictly AFTER projects & billing_subscriptions)
      if (policy?.overageMode === 'metered_overage') {
        const acc = await this.ctx.ensureCreditAccountTx(client, billingCtx.walletSubject)
        availableBalanceCredits = acc.balanceCredits

        const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
        const overageTokens = Math.max(0, nonPassBillable - effectiveIncluded)
        const targetUnits =
          overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
        const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
        const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
        const chargeNow = Math.min(availableBalanceCredits, unpaidBefore)

        if (chargeNow > 0) {
          const charged = await this.ctx.chargeCreditsTx(client, {
            subject: billingCtx.walletSubject,
            projectId,
            amountCredits: chargeNow,
            reason:
              effectiveIncluded === 0
                ? `按量计费扣费（${targetUnits} 计量单位，${projectId}）`
                : `Metered overage charge (${targetUnits} units, ${projectId})`,
            idempotencyKey: `usage:${projectId}:${body.idempotencyKey}`,
            metadata: {
              overageTokens,
              targetUnits,
              totalDueCredits,
              reportIdempotencyKey: body.idempotencyKey,
              lane: body.lane ?? null,
              billingAccountId: billingCtx.account.id,
              actorSubject: subject,
              monthlyPassAbsorbed: passAbsorbed,
            },
          })
          chargedCredits = chargeNow
          ledgerEntry = charged.entry
          availableBalanceCredits = charged.account.balanceCredits
          nextCreditsCharged = prevCreditsCharged + chargeNow
          nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)

          if (billingCtx.account.type === 'organization') {
            await client.query(
              `INSERT INTO billing_member_period_usage (
                 billing_account_id, subject, period_key, billable_tokens, overage_credits_charged, updated_at
               ) VALUES ($1, $2, $3, 0, $4, NOW())
               ON CONFLICT (billing_account_id, subject, period_key)
               DO UPDATE SET
                 overage_credits_charged = billing_member_period_usage.overage_credits_charged + EXCLUDED.overage_credits_charged,
                 updated_at = NOW()`,
              [billingCtx.account.id, subject, billingCtx.periodKey, chargeNow],
            )
          }
        }
      }

      const nowIso = new Date().toISOString()
      const prevWarnedAt = toIsoOrNull(projRow.usage_warned_at)
      const prevOverageStartedAt = toIsoOrNull(projRow.usage_overage_started_at)
      const prevBlockedAt = toIsoOrNull(projRow.usage_blocked_at)

      const evaluated = evaluateUsageQuotaState({
        policy,
        billingMode,
        payerType: billingCtx.account.type,
        payerAccountId: billingCtx.account.id,
        payerName: billingCtx.account.name,
        inputTokens: nextInput,
        cacheReadTokens: nextCacheRead,
        outputTokens: nextOutput,
        billableTokens: nextBillable,
        turnCount: nextTurns,
        bonusTokens,
        monthlyTokensCharged: nextMonthlyPassTokens,
        monthlyPassTokensTotal: billingCtx.subscription?.monthlyTokensTotal ?? null,
        monthlyPassTokensUsed: nextSubTokensUsed,
        monthlyPassPlanLabel: billingCtx.subscription?.planLabel ?? null,
        ...(billingCtx.account.type === 'organization'
          ? {
              memberMonthlyTokenLimit: billingCtx.memberMonthlyTokenLimit,
              memberMonthlyTokensUsed: nextMemberTokensUsed,
            }
          : {}),
        overageUnitsBilled: nextUnitsBilled,
        overageCreditsCharged: nextCreditsCharged,
        availableBalanceCredits,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: prevWarnedAt,
        overageStartedAt: prevOverageStartedAt,
        blockedAt: prevBlockedAt,
        updatedAt: nowIso,
        subagentRunsCount: nextSubagentRunsCount,
        trafficBytesIn: projTrafficBytesIn,
        trafficBytesOut: projTrafficBytesOut,
      })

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
           subagent_runs_count, by_model, metadata, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19,
           $20, $21, $22, $23,
           $24, $25::jsonb, $26::jsonb, NOW()
         )`,
        [
          reportId,
          projectId,
          subject,
          billingCtx.account.id,
          subject,
          agentId,
          body.idempotencyKey,
          body.lane ?? null,
          body.runner ?? null,
          effectiveModel,
          reportConversationId,
          stepFrom,
          stepTo,
          appliedSteps,
          deltaInput,
          deltaCacheRead,
          deltaOutput,
          deltaBillableTokens,
          passAbsorbed,
          effectiveTurnCount,
          chargedCredits,
          ledgerEntry?.id ?? null,
          evaluated.quotaStatus,
          newSubagentRuns,
          JSON.stringify(effectiveByModel),
          JSON.stringify(body.metadata ?? {}),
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

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
        monthlyPassTokensUsed: nextSubTokensUsed,
        memberMonthlyTokensUsed: nextMemberTokensUsed,
        availableBalanceCredits,
      })
      const updatedProject = this.ctx.mapProjectRow(refreshed.rows[0]!, availableBalanceCredits, overlay)
      const finalSummary: ProjectUsageSummary = {
        ...evaluated,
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
      }
    })

    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) {
        this.ctx.notifyProject(projectId, evt)
      }
      this.ctx.notifyUsageStatus(projectId, result.usageSummary)
    }

    return result
  }

}
