// Read-Only Operator Control Plane v1 Observability Queries:
//   - GET /api/operator/v1/users/:subject/pulse
//   - GET /api/operator/v1/fleet/live
// Zero PII, zero secrets, zero raw customer chat bodies, untrustedTelemetry=true on user/agent signals.
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  evaluateUsageQuotaState,
  type OperatorGateRejectionItem,
  type OperatorLaneTokenBreakdown,
  type OperatorPulseProjectItem,
  type OperatorUsageWindowBreakdown,
  type OperatorUserPulseResponse,
  type Project,
  type ProjectQuotaStatus,
} from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../../access-gate.ts'
import type { RuntimeConfig } from '../../config.ts'
import { HttpError } from '../../errors.ts'
import type { EntitlementsService } from '../billing/entitlements-service.ts'
import {
  EMPTY_ACTIVE_LEASE_TOTALS,
  buildAccountBillingLaneQuota,
} from '../billing/lane-quota-engine.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import {
  mapBillingAccountRow,
  mapBillingSubscription,
  toIso,
  toIsoOrNull,
} from '../shared/mappers.ts'
import {
  personalBillingAccountIdFor,
  type BillingAccountRow,
  type StoreDomainContext,
} from '../shared/types.ts'
import { mapTenantOverrideRow } from './operator-audit-repo.ts'
import { buildUserOverridesSnapshot } from './operator-control-repo.ts'
import { loadAgentPulseConfig } from '../pulse/pulse-config.ts'
import { getUserAgentPulsesSummary } from '../pulse/pulse-repo.ts'

export interface UserPulseQueryOptions {
  projectLimit?: number
  includeArchived?: boolean
  gateWindowHours?: number
  signalLimit?: number
  deliverableLimit?: number
}

function emptyLaneBreakdown(): OperatorLaneTokenBreakdown {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    billableTokens: 0,
    cacheHitRatio: 0,
    chargedCredits: 0,
    turnCount: 0,
    reportCount: 0,
  }
}

function computeCacheHitRatio(inputTokens: number, cacheReadTokens: number): number {
  const denom = inputTokens + cacheReadTokens
  if (denom <= 0) return 0
  return Math.round((cacheReadTokens / denom) * 10_000) / 10_000
}

function addLaneMetrics(
  target: OperatorLaneTokenBreakdown,
  delta: Omit<OperatorLaneTokenBreakdown, 'cacheHitRatio'>,
): void {
  target.inputTokens += delta.inputTokens
  target.cacheReadTokens += delta.cacheReadTokens
  target.outputTokens += delta.outputTokens
  target.billableTokens += delta.billableTokens
  target.chargedCredits += delta.chargedCredits
  target.turnCount += delta.turnCount
  target.reportCount += delta.reportCount
  target.cacheHitRatio = computeCacheHitRatio(target.inputTokens, target.cacheReadTokens)
}

function emptyUsageWindow(): OperatorUsageWindowBreakdown {
  return {
    frontdesk: emptyLaneBreakdown(),
    worker: emptyLaneBreakdown(),
    other: emptyLaneBreakdown(),
    total: emptyLaneBreakdown(),
  }
}

function utcDayStartIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
}

function mapPulseStudioStatus(
  studio: Project['studioStatus'],
): OperatorPulseProjectItem['studioStatus'] {
  if (!studio) return null
  return {
    state: studio.state,
    coordinatorStage: studio.coordinatorStage ?? null,
    taskType: studio.taskType ?? null,
    updatedAt: studio.updatedAt ?? null,
    activeWave: studio.activeWave
      ? {
          waveId: studio.activeWave.waveId,
          phase: studio.activeWave.phase,
          totalJobs: studio.activeWave.totalJobs,
          completedJobs: studio.activeWave.completedJobs,
          rejectedCount: studio.activeWave.rejectedCount,
          startedAt: studio.activeWave.startedAt ?? null,
          updatedAt: studio.activeWave.updatedAt ?? null,
        }
      : null,
    activeSpecialists: (studio.specialists ?? []).map((sp) => ({
      role: sp.role,
      label: sp.label,
      state: sp.state,
      waveId: sp.waveId ?? null,
      dispatchId: sp.dispatchId ?? null,
      round: sp.round ?? null,
      updatedAt: sp.updatedAt ?? null,
    })),
  }
}

export class OperatorPulseDomain {
  private readonly ctx: StoreDomainContext
  private readonly entitlementsService: EntitlementsService

  constructor(ctx: StoreDomainContext, entitlementsService: EntitlementsService) {
    this.ctx = ctx
    this.entitlementsService = entitlementsService
  }

  async getUserPulse(params: {
    subject: string
    config: RuntimeConfig
    accessGate: AiAccessGateService
    getProjectQuota: (subject: string, isGuest: boolean, isExplicitOperator: boolean) => Promise<OperatorUserPulseResponse['projectQuota']>
    query: UserPulseQueryOptions
  }): Promise<OperatorUserPulseResponse> {
    const subject = params.subject.trim()
    if (!subject) {
      throw new HttpError(400, 'validation_error', 'subject is required')
    }
    const projectLimit = Math.max(1, Math.min(100, Math.floor(params.query.projectLimit ?? 30)))
    const includeArchived = params.query.includeArchived !== false
    const gateWindowHours = Math.max(1, Math.min(168, Math.floor(params.query.gateWindowHours ?? 24)))
    const signalLimit = Math.max(1, Math.min(50, Math.floor(params.query.signalLimit ?? 20)))
    const deliverableLimit = Math.max(1, Math.min(50, Math.floor(params.query.deliverableLimit ?? 20)))

    const pool = this.ctx.pool

    // 1. Check presence across all 5 canonical subject tables (404 only when completely unknown)
    const presenceRes = await pool.query(
      `SELECT
         EXISTS(SELECT 1 FROM customer_accounts WHERE subject = $1) AS in_cust,
         EXISTS(SELECT 1 FROM projects WHERE subject = $1) AS in_proj,
         EXISTS(SELECT 1 FROM credit_accounts WHERE subject = $1) AS in_cred,
         EXISTS(SELECT 1 FROM billing_accounts WHERE owner_subject = $1 OR wallet_subject = $1) AS in_ba,
         EXISTS(SELECT 1 FROM tenant_operator_overrides WHERE subject = $1) AS in_ov`,
      [subject],
    )
    const pRow = presenceRes.rows[0]
    const exists = Boolean(
      pRow?.in_cust || pRow?.in_proj || pRow?.in_cred || pRow?.in_ba || pRow?.in_ov,
    )
    if (!exists) {
      throw new HttpError(404, 'user_not_found', `User subject not found: ${subject}`)
    }

    // 2. User account metadata (ZERO password_hash!)
    const custRes = await pool.query(
      `SELECT subject, username, display_name, created_at
       FROM customer_accounts
       WHERE subject = $1
       LIMIT 1`,
      [subject],
    )
    const custRow = custRes.rows[0] ?? null
    const isGuest = subject.startsWith('gst_') && !custRow
    const isExplicitOperator =
      !isGuest && !subject.startsWith('gst_') && params.config.operatorSubjects.includes(subject)

    // 3. Invite redemption, access gate evaluation & overrides
    const inviteRes = await pool.query(
      `SELECT code FROM ai_invite_redemptions WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    const inviteCode = inviteRes.rows[0]?.code ? String(inviteRes.rows[0].code) : null

    const accessEval = await params.accessGate.evaluateAccess({
      subject,
      isGuest,
      isOperator: isExplicitOperator,
    })
    const hasRealPaidBalance = isGuest
      ? false
      : await params.accessGate.hasRealPaidCashBalance(subject)

    const ovRes = await pool.query(
      `SELECT * FROM tenant_operator_overrides WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    const overrideRow = ovRes.rows[0] ? mapTenantOverrideRow(ovRes.rows[0]) : null

    // 4. Read-only active billing account resolution (zero DB writes, zero starter grants)
    let activeBillingAccount: BillingAccountRow | null = null
    const ctxAccRes = await pool.query(
      `SELECT a.*
       FROM user_billing_context u
       INNER JOIN billing_accounts a ON a.id = u.active_billing_account_id
       LEFT JOIN billing_account_members m ON m.billing_account_id = a.id AND m.subject = $1
       WHERE u.subject = $1
         AND (
           (a.type = 'personal' AND a.wallet_subject = $1)
           OR (a.type = 'organization' AND m.status = 'active')
         )
       LIMIT 1`,
      [subject],
    )
    if (ctxAccRes.rows[0]) {
      activeBillingAccount = mapBillingAccountRow(ctxAccRes.rows[0])
    } else {
      const personalRes = await pool.query(
        `SELECT * FROM billing_accounts WHERE type = 'personal' AND wallet_subject = $1 LIMIT 1`,
        [subject],
      )
      if (personalRes.rows[0]) {
        activeBillingAccount = mapBillingAccountRow(personalRes.rows[0])
      }
    }

    const activeAccountId = activeBillingAccount?.id ?? personalBillingAccountIdFor(subject)
    const activeAccountType = activeBillingAccount?.type ?? 'personal'
    const walletSubject = activeBillingAccount?.walletSubject ?? subject

    const overridesSnapshot = await buildUserOverridesSnapshot({
      ctx: this.ctx,
      entitlementsService: this.entitlementsService,
      accessGate: params.accessGate,
      queryable: pool,
      subject,
      overrideRow,
      billingAccount: activeBillingAccount,
      isGuest,
      isExplicitOperator,
    })

    // 5. Wallet, active subscription, Dual-Pool leases & arrears
    const walletRes = await pool.query(
      `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1 LIMIT 1`,
      [walletSubject],
    )
    const balanceCredits = Number(walletRes.rows[0]?.balance_credits ?? 0)
    const heldCredits = Number(walletRes.rows[0]?.held_credits ?? 0)

    const subRes = await pool.query(
      `SELECT * FROM billing_subscriptions
       WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW()
       ORDER BY period_end DESC
       LIMIT 1`,
      [activeAccountId],
    )
    const activeSub = subRes.rows[0] ? mapBillingSubscription(subRes.rows[0]) : null

    const leasesMap = await this.ctx
      .getActiveLeaseTotalsByWalletTx(pool, [walletSubject])
      .catch(() => new Map())
    const activeLeases = leasesMap.get(walletSubject) ?? EMPTY_ACTIVE_LEASE_TOTALS

    const arrearsRes = await pool.query(
      `SELECT COALESCE(SUM(worker_arrears_credits), 0)::bigint AS total_arrears
       FROM projects
       WHERE (billing_account_id = $1 OR (billing_account_id IS NULL AND subject = $2))
         AND purged_at IS NULL`,
      [activeAccountId, subject],
    )
    const totalWorkerArrearsCredits = Number(arrearsRes.rows[0]?.total_arrears ?? 0)

    const usageQuotaPolicy = this.ctx.getUsageQuotaPolicy()
    const billingMode = this.ctx.getBillingMode()
    const evalBaseline = evaluateUsageQuotaState({
      policy: usageQuotaPolicy,
      billingMode,
      payerType: activeAccountType,
      payerAccountId: activeAccountId,
      payerName: activeBillingAccount?.name ?? null,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      billableTokens: 0,
      turnCount: 0,
      bonusTokens: 0,
      monthlyTokensCharged: 0,
      monthlyPassTokensTotal: activeSub?.monthlyTokensTotal ?? null,
      monthlyPassTokensUsed: activeSub?.monthlyTokensUsed ?? 0,
      monthlyPassPlanLabel: activeSub?.planLabel ?? null,
      overageUnitsBilled: 0,
      overageCreditsCharged: 0,
      workerArrearsCredits: totalWorkerArrearsCredits,
      availableBalanceCredits: balanceCredits,
      persistedQuotaStatus: 'normal',
    })
    const { policy: lanePolicy, source: lanePolicySource } = this.ctx.resolveLaneQuotaPolicy(
      activeBillingAccount?.laneQuotaOverride,
    )
    const laneSummary = buildAccountBillingLaneQuota({
      payerType: activeAccountType,
      balanceCredits,
      usageQuotaPolicy,
      evalSummary: evalBaseline,
      activeSubscription: activeSub,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
      activeLeases,
      workerArrearsCredits: totalWorkerArrearsCredits,
      lanePolicy,
      laneSource: lanePolicySource,
    })

    // 6. Frontdesk vs Worker vs Other token + cacheHitRatio breakdown (today UTC & cumulative)
    const dayStartIso = utcDayStartIso()
    const todayUtcDay = dayStartIso.slice(0, 10)
    const usageRes = await pool.query(
      `SELECT
         COALESCE(lane, 'frontdesk') AS lane_key,
         COALESCE(SUM(input_tokens), 0)::bigint AS cum_in,
         COALESCE(SUM(cache_read_tokens), 0)::bigint AS cum_cache,
         COALESCE(SUM(output_tokens), 0)::bigint AS cum_out,
         COALESCE(SUM(billable_tokens), 0)::bigint AS cum_billable,
         COALESCE(SUM(charged_credits), 0)::bigint AS cum_credits,
         COALESCE(SUM(turn_count), 0)::bigint AS cum_turns,
         COUNT(*)::int AS cum_reports,
         COALESCE(SUM(input_tokens) FILTER (WHERE created_at >= $2::timestamptz), 0)::bigint AS day_in,
         COALESCE(SUM(cache_read_tokens) FILTER (WHERE created_at >= $2::timestamptz), 0)::bigint AS day_cache,
         COALESCE(SUM(output_tokens) FILTER (WHERE created_at >= $2::timestamptz), 0)::bigint AS day_out,
         COALESCE(SUM(billable_tokens) FILTER (WHERE created_at >= $2::timestamptz), 0)::bigint AS day_billable,
         COALESCE(SUM(charged_credits) FILTER (WHERE created_at >= $2::timestamptz), 0)::bigint AS day_credits,
         COALESCE(SUM(turn_count) FILTER (WHERE created_at >= $2::timestamptz), 0)::bigint AS day_turns,
         COUNT(*) FILTER (WHERE created_at >= $2::timestamptz)::int AS day_reports
       FROM project_usage_reports
       WHERE subject = $1
       GROUP BY COALESCE(lane, 'frontdesk')`,
      [subject, dayStartIso],
    )

    const todayBreakdown = emptyUsageWindow()
    const cumulativeBreakdown = emptyUsageWindow()
    for (const r of usageRes.rows) {
      const laneKey = String(r.lane_key ?? 'frontdesk').toLowerCase()
      const bucketName: 'frontdesk' | 'worker' | 'other' =
        laneKey === 'frontdesk' ? 'frontdesk' : laneKey === 'worker' ? 'worker' : 'other'

      const cumDelta = {
        inputTokens: Math.max(0, Number(r.cum_in ?? 0)),
        cacheReadTokens: Math.max(0, Number(r.cum_cache ?? 0)),
        outputTokens: Math.max(0, Number(r.cum_out ?? 0)),
        billableTokens: Math.max(0, Number(r.cum_billable ?? 0)),
        chargedCredits: Math.max(0, Number(r.cum_credits ?? 0)),
        turnCount: Math.max(0, Number(r.cum_turns ?? 0)),
        reportCount: Math.max(0, Number(r.cum_reports ?? 0)),
      }
      addLaneMetrics(cumulativeBreakdown[bucketName], cumDelta)
      addLaneMetrics(cumulativeBreakdown.total, cumDelta)

      const dayDelta = {
        inputTokens: Math.max(0, Number(r.day_in ?? 0)),
        cacheReadTokens: Math.max(0, Number(r.day_cache ?? 0)),
        outputTokens: Math.max(0, Number(r.day_out ?? 0)),
        billableTokens: Math.max(0, Number(r.day_billable ?? 0)),
        chargedCredits: Math.max(0, Number(r.day_credits ?? 0)),
        turnCount: Math.max(0, Number(r.day_turns ?? 0)),
        reportCount: Math.max(0, Number(r.day_reports ?? 0)),
      }
      addLaneMetrics(todayBreakdown[bucketName], dayDelta)
      addLaneMetrics(todayBreakdown.total, dayDelta)
    }

    // 7. Projects + O(1) lastCustomerAt / lastAgentAt + fileCounts
    const projectQuota = await params.getProjectQuota(subject, isGuest, isExplicitOperator)
    const projRes = await pool.query(
      `SELECT * FROM projects
       WHERE subject = $1
         AND purged_at IS NULL
         ${includeArchived ? '' : 'AND archived_at IS NULL'}
       ORDER BY updated_at DESC, created_at DESC
       LIMIT $2`,
      [subject, projectLimit],
    )
    const rawProjectRows = projRes.rows
    const enrichedProjects = await this.ctx.enrichProjectRows(rawProjectRows)
    const projectIds = enrichedProjects.map((p) => p.id)

    const fundingCheck = await params.accessGate.hasFundedBalanceOrActiveSubscription(
      subject,
      projectIds[0] ?? '',
    )
    const hasFundedBalanceOrSub = fundingCheck.hasCreditBalance || fundingCheck.hasActiveSubscription

    const lastActivityByProject = new Map<string, { customer: string | null; agent: string | null }>()
    const fileCountsByProject = new Map<string, { inputs: number; working: number; deliverables: number }>()

    if (projectIds.length > 0) {
      const evActRes = await pool.query(
        `SELECT DISTINCT ON (project_id, actor_role)
           project_id, actor_role, created_at
         FROM project_events
         WHERE project_id = ANY($1::text[])
           AND actor_role IN ('customer', 'agent')
         ORDER BY project_id, actor_role, seq DESC`,
        [projectIds],
      )
      for (const r of evActRes.rows) {
        const pid = String(r.project_id)
        const cur = lastActivityByProject.get(pid) ?? { customer: null, agent: null }
        if (r.actor_role === 'customer') cur.customer = toIso(r.created_at)
        else if (r.actor_role === 'agent') cur.agent = toIso(r.created_at)
        lastActivityByProject.set(pid, cur)
      }

      const fcRes = await pool.query(
        `SELECT project_id, area, COUNT(*)::int AS cnt
         FROM sandbox_files
         WHERE project_id = ANY($1::text[])
           AND purged_at IS NULL
           AND deleted_at IS NULL
           AND filename NOT LIKE '.ar-%'
           AND path NOT LIKE '.ar-%'
           AND path NOT LIKE 'specialists/%'
           AND path NOT LIKE 'working/specialists/%'
         GROUP BY project_id, area`,
        [projectIds],
      )
      for (const r of fcRes.rows) {
        const pid = String(r.project_id)
        const cur = fileCountsByProject.get(pid) ?? { inputs: 0, working: 0, deliverables: 0 }
        const area = String(r.area)
        const cnt = Number(r.cnt ?? 0)
        if (area === 'inputs') cur.inputs = cnt
        else if (area === 'working') cur.working = cnt
        else if (area === 'deliverables') cur.deliverables = cnt
        fileCountsByProject.set(pid, cur)
      }
    }

    const projects: OperatorPulseProjectItem[] = enrichedProjects.map((proj, idx) => {
      const rawRow = rawProjectRows[idx]!
      const act = lastActivityByProject.get(proj.id) ?? { customer: null, agent: null }
      const counts = fileCountsByProject.get(proj.id) ?? { inputs: 0, working: 0, deliverables: 0 }
      return {
        id: proj.id,
        title: proj.title,
        status: proj.status,
        workflowMode: proj.workflowMode,
        deliveryReleaseMode: proj.deliveryReleaseMode ?? 'auto',
        quotaStatus: (rawRow.quota_status ?? 'normal') as ProjectQuotaStatus,
        archivedAt: proj.archivedAt ?? null,
        claimedBy: proj.claimedBy,
        leaseExpiresAt: proj.leaseExpiresAt,
        preferredExecutorId: proj.preferredExecutorId ?? null,
        studioStatus: mapPulseStudioStatus(proj.studioStatus),
        lastEventSeq: proj.lastEventSeq,
        lastCustomerAt: act.customer,
        lastAgentAt: act.agent,
        fileCounts: counts,
        deliverableCount: counts.deliverables,
        usage: {
          billableTokens: Math.max(0, Number(rawRow.usage_billable_tokens ?? 0)),
          frontdeskBillableTokens: Math.max(0, Number(rawRow.usage_frontdesk_billable_tokens ?? 0)),
          workerBillableTokens: Math.max(0, Number(rawRow.usage_worker_billable_tokens ?? 0)),
          overageCreditsCharged: Math.max(0, Number(rawRow.overage_credits_charged ?? 0)),
          workerArrearsCredits: Math.max(0, Number(rawRow.worker_arrears_credits ?? 0)),
          turnCount: Math.max(0, Number(rawRow.usage_turn_count ?? 0)),
        },
        createdAt: proj.createdAt,
        updatedAt: proj.updatedAt,
      }
    })

    // 8. Recent gate rejections (zero PII!)
    const gateCountRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM access_gate_events
       WHERE subject = $1
         AND created_at >= NOW() - ($2::int * INTERVAL '1 hour')`,
      [subject, gateWindowHours],
    )
    const gateItemsRes = await pool.query(
      `SELECT id, code, http_status, scope, project_id, current_value, limit_value, reason, created_at
       FROM access_gate_events
       WHERE subject = $1
         AND created_at >= NOW() - ($2::int * INTERVAL '1 hour')
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [subject, gateWindowHours],
    )
    const gateItems: OperatorGateRejectionItem[] = gateItemsRes.rows.map((r) => ({
      id: Number(r.id),
      code: String(r.code),
      status: Number(r.http_status),
      scope: r.scope ? String(r.scope) : null,
      projectId: r.project_id ? String(r.project_id) : null,
      current:
        r.current_value !== null && r.current_value !== undefined ? Number(r.current_value) : null,
      limit: r.limit_value !== null && r.limit_value !== undefined ? Number(r.limit_value) : null,
      reason: r.reason ? String(r.reason) : null,
      at: toIso(r.created_at),
    }))

    // 9. Signals & Threads (scrubbed titles only, ALWAYS untrustedTelemetry: true)
    const sigCountRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM platform_signals
       WHERE subject = $1 AND status = 'pending'`,
      [subject],
    )
    const sigRes = await pool.query(
      `SELECT seq, id, topic, severity, status, project_id, thread_id, title, created_at
       FROM platform_signals
       WHERE subject = $1 AND status IN ('pending', 'acked')
       ORDER BY seq DESC
       LIMIT $2`,
      [subject, signalLimit],
    )
    const threadAggRes = await pool.query(
      `SELECT COUNT(*)::int AS open_cnt,
              COALESCE(SUM(unread_by_platform_count), 0)::int AS unread_total
       FROM platform_threads
       WHERE subject = $1 AND status NOT IN ('resolved', 'archived')`,
      [subject],
    )
    const threadsRes = await pool.query(
      `SELECT id, project_id, kind, status, priority, title,
              unread_by_user_count, unread_by_platform_count,
              last_message_seq, last_message_at, updated_at
       FROM platform_threads
       WHERE subject = $1 AND status NOT IN ('resolved', 'archived')
       ORDER BY updated_at DESC
       LIMIT $2`,
      [subject, signalLimit],
    )

    // 10. Recent deliverables metadata (ZERO file contents)
    const delivRes = await pool.query(
      `SELECT id, project_id, filename, path, mime_type, bytes, version, sha256, created_at
       FROM sandbox_files
       WHERE subject = $1
         AND area = 'deliverables'
         AND purged_at IS NULL
         AND deleted_at IS NULL
       ORDER BY created_at DESC
       LIMIT $2`,
      [subject, deliverableLimit],
    )

    const agentPulses = await getUserAgentPulsesSummary(
      pool,
      subject,
      loadAgentPulseConfig(process.env),
      overrideRow?.pulseOverride ?? null,
    )

    return {
      schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      containerId: params.config.container.id,
      appId: params.config.containerAppId,
      user: {
        subject,
        username: custRow?.username ? String(custRow.username) : null,
        displayName: custRow?.display_name ? String(custRow.display_name) : null,
        isGuest,
        isExplicitOperator,
        accessGate: {
          mode: params.config.aiAccessGate.mode,
          allowed: accessEval.allowed,
          reason: accessEval.reason,
          allowlisted: accessEval.allowlisted,
          hasRedeemedInvite: Boolean(inviteCode),
          inviteCode,
          hasRealPaidBalance,
          hasFundedBalanceOrSub,
        },
        createdAt: custRow ? toIsoOrNull(custRow.created_at) : null,
      },
      overrides: overridesSnapshot,
      billing: {
        billingMode,
        activeAccountId,
        activeAccountType,
        walletSubject,
        balanceCredits,
        heldCredits,
        currency: 'CNY',
        creditsPerYuan: 100,
        activeSubscription: activeSub
          ? {
              id: activeSub.id,
              planId: activeSub.planId,
              planLabel: activeSub.planLabel,
              monthlyTokensTotal: activeSub.monthlyTokensTotal,
              monthlyTokensUsed: activeSub.monthlyTokensUsed,
              monthlyTokensRemaining: activeSub.monthlyTokensRemaining,
              periodEnd: activeSub.periodEnd,
            }
          : null,
        laneQuota: {
          enabled: laneSummary.enabled,
          totalBalanceCredits: laneSummary.totalBalanceCredits,
          targetReserveCredits: laneSummary.targetReserveCredits,
          protectedFloorCredits: laneSummary.protectedFloorCredits,
          workerSpendableCredits: laneSummary.workerSpendableCredits,
          workerAvailableCredits: Math.max(
            0,
            laneSummary.workerSpendableCredits - laneSummary.activeLeasedCredits,
          ),
          workerQuotaState: laneSummary.workerQuotaState,
          activeWorkerLeases: laneSummary.activeWorkerLeases,
          activeLeasedCredits: laneSummary.activeLeasedCredits,
          totalWorkerArrearsCredits,
          policySource: lanePolicySource,
        },
        usageBreakdown: {
          todayUtcDay,
          today: todayBreakdown,
          cumulative: cumulativeBreakdown,
        },
      },
      projectQuota,
      projects,
      recentGateRejections: {
        windowHours: gateWindowHours,
        totalCount: Number(gateCountRes.rows[0]?.cnt ?? 0),
        items: gateItems,
      },
      signalsAndThreads: {
        pendingSignalCount: Number(sigCountRes.rows[0]?.cnt ?? 0),
        unackedSignals: sigRes.rows.map((r) => ({
          seq: Number(r.seq),
          id: String(r.id),
          topic: String(r.topic),
          severity: r.severity as OperatorUserPulseResponse['signalsAndThreads']['unackedSignals'][number]['severity'],
          status: r.status as 'pending' | 'acked',
          projectId: r.project_id ? String(r.project_id) : null,
          threadId: r.thread_id ? String(r.thread_id) : null,
          title: sanitizeFeedbackText(String(r.title ?? ''), { maxChars: 240 }).text || '[signal]',
          createdAt: toIso(r.created_at),
          untrustedTelemetry: true as const,
        })),
        openThreadCount: Number(threadAggRes.rows[0]?.open_cnt ?? 0),
        unreadByPlatformTotal: Number(threadAggRes.rows[0]?.unread_total ?? 0),
        threads: threadsRes.rows.map((r) => ({
          id: String(r.id),
          projectId: r.project_id ? String(r.project_id) : null,
          kind: r.kind as OperatorUserPulseResponse['signalsAndThreads']['threads'][number]['kind'],
          status: r.status as OperatorUserPulseResponse['signalsAndThreads']['threads'][number]['status'],
          priority: r.priority as OperatorUserPulseResponse['signalsAndThreads']['threads'][number]['priority'],
          title: sanitizeFeedbackText(String(r.title ?? ''), { maxChars: 240 }).text || '[thread]',
          unreadByUserCount: Number(r.unread_by_user_count ?? 0),
          unreadByPlatformCount: Number(r.unread_by_platform_count ?? 0),
          lastMessageSeq: Number(r.last_message_seq ?? 0),
          lastMessageAt: toIsoOrNull(r.last_message_at),
          updatedAt: toIso(r.updated_at),
          untrustedTelemetry: true as const,
        })),
      },
      recentDeliverables: delivRes.rows.map((r) => ({
        fileId: String(r.id),
        projectId: String(r.project_id),
        filename: String(r.filename),
        path: String(r.path),
        mimeType: String(r.mime_type),
        bytes: Math.max(0, Number(r.bytes ?? 0)),
        version: r.version ? String(r.version) : null,
        sha256: String(r.sha256),
        createdAt: toIso(r.created_at),
      })),
      agentPulses,
    }
  }
}
