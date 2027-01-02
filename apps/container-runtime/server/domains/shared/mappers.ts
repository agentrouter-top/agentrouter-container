import type { Pool, PoolClient } from 'pg'
import {
  StudioStatusSummarySchema,
  evaluateUsageQuotaState,
  type AnnotationIntent,
  type AnnotationStatus,
  type AnnotationTargetKind,
  type ArtifactAnchor,
  type BillingAccountMember,
  type BillingAccountType,
  type BillingMemberRole,
  type BillingMemberStatus,
  type BillingMode,
  type BillingSubscription,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type DeliveryReleaseMode,
  type EventPayload,
  type InteractiveCard,
  type PaymentStatus,
  type Project,
  type ProjectAnnotation,
  type ProjectCollaborationMode,
  type ProjectEvent,
  type ProjectKind,
  type ProjectQuotaStatus,
  type ProjectStatus,
  type SandboxArea,
  type SandboxFile,
  type SharedSpaceScope,
  type SpaceFile,
  type TriageDecision,
  type UsageQuotaPolicy,
  type VaultItem,
  type VaultProfile,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'
import { resolveProjectEffectiveReleaseMode } from '../../config.ts'
import { mergeAutoReleaseSubjectsFromOverrides } from '../operator/operator-overrides-query.ts'
import { loadLocalActiveLanePoolsByAccountsTx } from '../billing/billing-authority-helpers.ts'
import {
  attachLaneQuotaToUsageSummary,
  buildLocalSubscriptionLanePools,
  clearBlockedStatusIfPoolsHaveRemaining,
  isPointsPoolSubscription,
  type WalletActiveLeaseTotals,
} from '../billing/lane-quota-engine.ts'
import { extractSubscriptionUnifiedFields } from '../billing/plan-catalog-repo.ts'
import { resolveEffectiveLaneQuotaPolicy, type LaneQuotaPolicyOverride } from '../billing/lane-quota-policy.ts'
import {
  currentBillingPeriodKey,
  type BillingAccountRow,
  type ProjectBillingOverlay,
} from './types.ts'

// ---- Redaction helper (keeps every redacted event valid under ProjectEventSchema) ------------------------

export function redactEventPayload(payload: EventPayload): EventPayload {
  switch (payload.kind) {
    case 'text':
      return { kind: 'text', body: '[REDACTED]', format: 'plain', attachments: [] }
    case 'milestone':
      return {
        kind: 'milestone',
        stageId: payload.stageId,
        label: payload.stageId === 'project.purged' ? payload.label : '[REDACTED]',
        status: payload.status,
      }
    case 'card_response':
      return {
        kind: 'card_response',
        cardId: payload.cardId,
        cardType: payload.cardType,
        action: payload.action,
        comment: '[REDACTED]',
      }
    case 'card':
      return {
        kind: 'card',
        cardId: payload.cardId,
        status: 'expired',
        card: redactCard(payload.card),
      }
    case 'ui_component':
      return {
        kind: 'ui_component',
        componentId: payload.componentId,
        componentType: payload.componentType,
        title: '[REDACTED]',
        interactive: false,
        requiresBell: false,
        status: 'dismissed',
        props: {},
      }
    case 'ui_interaction':
      return {
        kind: 'ui_interaction',
        componentId: payload.componentId,
        componentType: payload.componentType,
        action: payload.action === 'dismiss' ? 'dismiss' : '[REDACTED]',
        comment: '[REDACTED]',
      }
    case 'materials_landed':
      return {
        kind: 'materials_landed',
        batchId: payload.batchId,
        destination: payload.destination,
        destinationLabel: '[REDACTED]',
        fileCount: 0,
        files: [],
      }
    case 'system_notice':
      return {
        kind: 'system_notice',
        noticeId: payload.noticeId,
        noticeType: payload.noticeType,
        tone: payload.tone,
        title: '[REDACTED]',
        resolved: true,
      }
    case 'annotation':
      return {
        kind: 'annotation',
        annotationId: payload.annotationId,
        presetId: payload.presetId,
        presetLabel: '[REDACTED]',
        intent: payload.intent,
        status: 'dismissed',
        anchor: {
          targetKind: payload.anchor.targetKind,
          targetId: 'redacted',
          locator: { kind: payload.anchor.locator.kind },
        },
        comment: null,
      }
    case 'annotation_batch':
      return {
        kind: 'annotation_batch',
        batchId: payload.batchId,
        annotationIds: payload.annotationIds,
        summary: '[REDACTED]',
      }
    case 'annotation_resolution':
      return {
        kind: 'annotation_resolution',
        annotationIds: payload.annotationIds,
        status: payload.status,
        note: '[REDACTED]',
      }
    case 'coordinator_receipt':
      return {
        kind: 'coordinator_receipt',
        stage: payload.stage,
        summary: '[REDACTED]',
      }
    case 'team_activity':
      return {
        kind: 'team_activity',
        agentRole: payload.agentRole,
        status: payload.status,
        summary: '[REDACTED]',
      }
    case 'agent_handoff':
      return {
        kind: 'agent_handoff',
        fromRole: payload.fromRole,
        toRole: payload.toRole,
        reason: '[REDACTED]',
      }
    case 'agent_challenge':
      return {
        kind: 'agent_challenge',
        challengerRole: payload.challengerRole,
        targetRole: payload.targetRole,
        outcome: payload.outcome,
        severity: payload.severity,
        issueSummary: '[REDACTED]',
        round: payload.round,
      }
    case 'canvas_activity':
      return {
        kind: 'canvas_activity',
        agentRole: payload.agentRole,
        action: payload.action,
        targetKind: payload.targetKind,
        summary: '[REDACTED]',
      }
    case 'file_updated':
      return {
        kind: 'file_updated',
        fileId: 'redacted',
        filename: '[REDACTED]',
        summary: '[REDACTED]',
      }
    case 'signal_received':
      return {
        kind: 'signal_received',
        eventId: payload.eventId,
        eventType: payload.eventType,
        source: '[REDACTED]',
        severity: payload.severity,
        subject: '[REDACTED]',
        dedupeKey: '[REDACTED]',
        traceId: payload.traceId,
        occurredAt: payload.occurredAt,
        caseId: payload.caseId,
        coalesced: payload.coalesced,
        occurrenceCount: payload.occurrenceCount,
        payload: {},
      }
    case 'subagent_tree':
      return {
        kind: 'subagent_tree',
        rootConversationId: 'redacted',
        tier: payload.tier,
        totalNodes: 0,
        truncated: false,
        nodes: [],
        summary: '[REDACTED]',
      }
    case 'turn_status':
      return {
        kind: 'turn_status',
        turnId: payload.turnId,
        status: payload.status,
        label: '[REDACTED]',
        ...(payload.replyToSeq !== undefined ? { replyToSeq: payload.replyToSeq } : {}),
      }
  }
}

export function redactCard(card: InteractiveCard): InteractiveCard {
  switch (card.type) {
    case 'analysis_report':
      return {
        type: 'analysis_report',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        severity: 'info',
        metrics: [],
        sections: [{ id: 'redacted', heading: '[REDACTED]', bullets: [], items: [] }],
        risks: [],
      }
    case 'clarification_form':
      return {
        type: 'clarification_form',
        title: '[REDACTED]',
        submitLabel: 'Submit',
        fields: [{ id: 'redacted', label: '[REDACTED]', type: 'text', required: false }],
      }
    case 'approval_gate':
      return {
        type: 'approval_gate',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        scopeItems: [{ label: '[REDACTED]', included: true }],
        requireCreditHold: false,
        approveLabel: 'Approve',
        reviseLabel: 'Revise',
        rejectLabel: 'Cancel',
      }
    case 'deliverable_bundle':
      return {
        type: 'deliverable_bundle',
        version: card.version,
        title: '[REDACTED]',
        summary: '[REDACTED]',
        revisionNumber: card.revisionNumber,
        files: [
          {
            fileId: 'redacted',
            filename: '[REDACTED]',
            path: 'redacted',
            mimeType: 'application/octet-stream',
            bytes: 0,
            sha256: '0'.repeat(64),
          },
        ],
        acceptLabel: 'Accept',
        requestChangesLabel: 'Request Changes',
      }
    case 'vault_proposal':
      return {
        type: 'vault_proposal',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        items: [
          {
            proposalItemId: 'redacted',
            category: 'redacted',
            title: '[REDACTED]',
            content: {},
            sourceFileIds: [],
            tags: [],
            conflictStrategy: 'skip',
          },
        ],
        approveAllLabel: 'Save',
        dismissLabel: 'Skip',
      }
  }
}

// ---- Row Mappers -----------------------------------------------------------------------------------------

export function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string') return new Date(val).toISOString()
  return new Date().toISOString()
}

export function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null
  return toIso(val)
}

export function mapProject(
  row: Record<string, unknown>,
  usageQuotaPolicy: UsageQuotaPolicy | null = null,
  overlay: ProjectBillingOverlay = {},
): Project {
  const hasRecordedUsage =
    Number(row.usage_billable_tokens ?? 0) > 0 ||
    Number(row.usage_monthly_pass_tokens ?? 0) > 0 ||
    Number(row.usage_turn_count ?? 0) > 0 ||
    Number(row.usage_subagent_runs_count ?? 0) > 0 ||
    Number(row.bonus_tokens ?? 0) > 0 ||
    (row.quota_status !== undefined && row.quota_status !== null && row.quota_status !== 'normal')

  const rawSummary =
    usageQuotaPolicy || hasRecordedUsage
      ? clearBlockedStatusIfPoolsHaveRemaining(
          evaluateUsageQuotaState({
            policy: usageQuotaPolicy, billingMode: overlay.billingMode, payerType: overlay.payerType,
            payerAccountId: overlay.payerAccountId, payerName: overlay.payerName,
            inputTokens: Number(row.usage_input_tokens ?? 0), cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
            outputTokens: Number(row.usage_output_tokens ?? 0), billableTokens: Number(row.usage_billable_tokens ?? 0),
            turnCount: Number(row.usage_turn_count ?? 0), bonusTokens: Number(row.bonus_tokens ?? 0),
            monthlyTokensCharged: Number(row.usage_monthly_pass_tokens ?? 0),
            monthlyPassTokensTotal: overlay.monthlyPassTokensTotal, monthlyPassTokensUsed: overlay.monthlyPassTokensUsed,
            monthlyPassPlanLabel: overlay.monthlyPassPlanLabel, memberMonthlyTokenLimit: overlay.memberMonthlyTokenLimit,
            memberMonthlyTokensUsed: overlay.memberMonthlyTokensUsed, overageUnitsBilled: Number(row.overage_units_billed ?? 0),
            overageCreditsCharged: Number(row.overage_credits_charged ?? 0), workerArrearsCredits: Number(row.worker_arrears_credits ?? 0),
            availableBalanceCredits: overlay.availableBalanceCredits, persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
            warnedAt: toIsoOrNull(row.usage_warned_at), overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
            blockedAt: toIsoOrNull(row.usage_blocked_at), updatedAt: toIsoOrNull(row.usage_updated_at),
            subagentRunsCount: Number(row.usage_subagent_runs_count ?? 0),
            trafficBytesIn: Number(row.traffic_bytes_in ?? 0), trafficBytesOut: Number(row.traffic_bytes_out ?? 0),
          }),
          overlay.pools,
        )
      : null

  const usageSummary =
    rawSummary && overlay.laneQuotaPolicy
      ? attachLaneQuotaToUsageSummary({
          summary: rawSummary,
          usageQuotaPolicy,
          lanePolicy: overlay.laneQuotaPolicy,
          lanePolicySource: overlay.laneQuotaSource ?? 'platform_default',
          availableBalanceCredits: overlay.availableBalanceCredits,
          ...(overlay.allowWalletDraw !== undefined ? { allowWalletDraw: overlay.allowWalletDraw } : {}),
          projRow: row,
          leases: overlay.activeLeases,
          ...(overlay.pools ? { pools: overlay.pools } : {}),
        })
      : rawSummary

  const rawKind = row.kind
  const kind: ProjectKind =
    rawKind === 'main' || rawKind === 'chat' || rawKind === 'space' ? rawKind : 'space'

  return {
    id: String(row.id),
    containerId: String(row.container_id),
    subject: String(row.subject),
    ...(row.billing_account_id ? { billingAccountId: String(row.billing_account_id) } : {}),
    title: String(row.title),
    kind,
    status: row.status as ProjectStatus,
    workflowMode: (row.workflow_mode === 'consult' ? 'consult' : 'direct') as WorkflowMode,
    collaborationMode: (row.collaboration_mode === 'chat_first'
      ? 'chat_first'
      : 'autonomous') as ProjectCollaborationMode,
    deliveryReleaseMode: resolveProjectEffectiveReleaseMode(
      row.delivery_release_mode as string | null | undefined,
      String(row.subject),
      overlay.autoReleaseSubjects,
    ),
    paymentStatus: (row.payment_status ?? 'unpaid') as PaymentStatus,
    uploadUnlocked: row.upload_unlocked !== undefined ? Boolean(row.upload_unlocked) : true,
    studioStatus: row.studio_status ? StudioStatusSummarySchema.parse(row.studio_status) : null,
    usageSummary,
    ...(overlay.runtimeEntitlements !== undefined ? { runtimeEntitlements: overlay.runtimeEntitlements } : {}),
    currentStageId: row.current_stage_id ? String(row.current_stage_id) : null,
    intakeData: (row.intake_data ?? {}) as Record<string, unknown>,
    mountedVaultProfileId: row.mounted_vault_profile_id ? String(row.mounted_vault_profile_id) : null,
    claimedBy: row.claimed_by ? String(row.claimed_by) : null,
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
    preferredExecutorId: row.preferred_executor_id ? String(row.preferred_executor_id) : null,
    lastExecutorSeenAt: toIsoOrNull(row.last_executor_seen_at),
    handoffSummary:
      row.handoff_summary !== null && row.handoff_summary !== undefined
        ? String(row.handoff_summary)
        : null,
    handoffSummarySeq: Number(row.handoff_summary_seq ?? 0),
    sessionEpoch: Number(row.session_epoch ?? 1),
    activeHoldId: row.active_hold_id ? String(row.active_hold_id) : null,
    lastEventSeq: Number(row.last_event_seq ?? 0),
    archivedAt: toIsoOrNull(row.archived_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export async function enrichProjectRowsQuery(params: {
  rows: Record<string, unknown>[]
  queryable: Pool | PoolClient
  policy: UsageQuotaPolicy | null
  billingMode: BillingMode
  balanceOverrides?: Map<string, number>
  autoReleaseSubjects?: ReadonlySet<string>
  laneQuotaEnvOverride?: LaneQuotaPolicyOverride | null
  remoteSnapshotsByKey?: ReadonlyMap<string, import('@agentrouter-top/container-protocol').BillingSnapshot>
  loadActiveLeasesByWallet?: (queryable: Pool | PoolClient, walletSubjects: readonly string[]) => Promise<Map<string, WalletActiveLeaseTotals>>
}): Promise<Project[]> {
  const { rows, queryable, policy, billingMode, balanceOverrides, autoReleaseSubjects, laneQuotaEnvOverride, remoteSnapshotsByKey, loadActiveLeasesByWallet } = params
  if (rows.length === 0) return []
  const periodKey = currentBillingPeriodKey()

  const accountIds = new Set<string>()
  const legacySubjects = new Set<string>()
  for (const r of rows) {
    if (r.billing_account_id) accountIds.add(String(r.billing_account_id))
    else legacySubjects.add(String(r.subject))
  }

  const accountsById = new Map<string, BillingAccountRow>()
  const personalBySubject = new Map<string, BillingAccountRow>()

  const [accRes, legRes, effectiveAutoReleaseSubjects] = await Promise.all([
    accountIds.size > 0
      ? queryable.query(`SELECT * FROM billing_accounts WHERE id = ANY($1::text[])`, [
          [...accountIds],
        ])
      : Promise.resolve(null),
    legacySubjects.size > 0
      ? queryable.query(
          `SELECT * FROM billing_accounts WHERE type = 'personal' AND wallet_subject = ANY($1::text[])`,
          [[...legacySubjects]],
        )
      : Promise.resolve(null),
    mergeAutoReleaseSubjectsFromOverrides(
      queryable,
      rows.map((r) => String(r.subject)),
      autoReleaseSubjects,
    ),
  ])

  if (accRes) {
    for (const row of accRes.rows) {
      const mapped = mapBillingAccountRow(row)
      accountsById.set(mapped.id, mapped)
    }
  }
  if (legRes) {
    for (const row of legRes.rows) {
      const mapped = mapBillingAccountRow(row)
      accountsById.set(mapped.id, mapped)
      personalBySubject.set(mapped.walletSubject, mapped)
    }
  }

  const allAccountIds = [...accountsById.keys()]
  const orgAccountIds = [...accountsById.values()]
    .filter((a) => a.type === 'organization')
    .map((a) => a.id)

  const walletSubjects = new Set<string>()
  for (const r of rows) {
    const acc = r.billing_account_id
      ? accountsById.get(String(r.billing_account_id))
      : personalBySubject.get(String(r.subject))
    walletSubjects.add(acc?.walletSubject ?? String(r.subject))
  }

  const [loadedPools, memRes, useRes, balRes, activeLeasesByWallet] = await Promise.all([
    allAccountIds.length > 0
      ? loadLocalActiveLanePoolsByAccountsTx(queryable, allAccountIds)
      : Promise.resolve(null),
    orgAccountIds.length > 0
      ? queryable.query(
          `SELECT billing_account_id, subject, monthly_token_limit
           FROM billing_account_members
           WHERE billing_account_id = ANY($1::text[])`,
          [orgAccountIds],
        )
      : Promise.resolve(null),
    orgAccountIds.length > 0
      ? queryable.query(
          `SELECT billing_account_id, subject, billable_tokens
           FROM billing_member_period_usage
           WHERE billing_account_id = ANY($1::text[]) AND period_key = $2`,
          [orgAccountIds, periodKey],
        )
      : Promise.resolve(null),
    walletSubjects.size > 0 && (policy?.overageMode === 'metered_overage' || policy?.enabled)
      ? queryable.query(
          `SELECT subject, balance_credits FROM credit_accounts WHERE subject = ANY($1::text[])`,
          [[...walletSubjects]],
        )
      : Promise.resolve(null),
    walletSubjects.size > 0 && loadActiveLeasesByWallet
      ? loadActiveLeasesByWallet(queryable, [...walletSubjects])
      : Promise.resolve(new Map<string, WalletActiveLeaseTotals>()),
  ])

  const activeSubsByAccount = new Map<string, BillingSubscription>()
  let localLanePoolsByAccount = new Map<
    string,
    import('@agentrouter-top/container-protocol').BillingQuotaPool[]
  >()
  if (loadedPools) {
    localLanePoolsByAccount = loadedPools.lanePoolsByAccount
    for (const [acctId, row] of loadedPools.primaryRowByAccount) {
      activeSubsByAccount.set(acctId, mapBillingSubscription(row))
    }
  }

  const memberLimits = new Map<string, number | null>()
  const memberUsage = new Map<string, number>()
  if (memRes) {
    for (const row of memRes.rows) {
      const key = `${String(row.billing_account_id)}::${String(row.subject)}`
      memberLimits.set(
        key,
        row.monthly_token_limit !== null && row.monthly_token_limit !== undefined
          ? Number(row.monthly_token_limit)
          : null,
      )
    }
  }
  if (useRes) {
    for (const row of useRes.rows) {
      const key = `${String(row.billing_account_id)}::${String(row.subject)}`
      memberUsage.set(key, Number(row.billable_tokens ?? 0))
    }
  }

  const walletBalances = new Map<string, number>()
  if (balRes) {
    for (const row of balRes.rows) {
      walletBalances.set(String(row.subject), Number(row.balance_credits ?? 0))
    }
  }

  return rows.map((row) => {
    const subject = String(row.subject)
    const acc = row.billing_account_id ? accountsById.get(String(row.billing_account_id)) : personalBySubject.get(subject)
    const sub = acc ? activeSubsByAccount.get(acc.id) ?? null : null
    const subIsPoints = isPointsPoolSubscription(sub)
    const walletSubject = acc?.walletSubject ?? subject
    const memberKey = acc && acc.type === 'organization' ? `${acc.id}::${subject}` : null
    const remoteSnap = remoteSnapshotsByKey?.get(`${subject}::${row.billing_account_id ? String(row.billing_account_id) : ''}`)
    const effectivePools = remoteSnap?.pools?.length
      ? remoteSnap.pools
      : (acc ? localLanePoolsByAccount.get(acc.id) : undefined) ?? buildLocalSubscriptionLanePools(sub)
    const overlay: ProjectBillingOverlay = {
      billingMode,
      payerType: acc?.type ?? 'personal',
      payerAccountId: acc?.id ?? (row.billing_account_id ? String(row.billing_account_id) : null),
      payerName: acc?.name ?? null,
      monthlyPassTokensTotal: sub && !subIsPoints ? sub.monthlyTokensTotal : null,
      monthlyPassTokensUsed: sub && !subIsPoints ? sub.monthlyTokensUsed : 0,
      monthlyPassPlanLabel: remoteSnap?.activePlan?.planLabel ?? (sub ? sub.planLabel : null),
      ...(effectivePools ? { pools: effectivePools } : {}),
      ...(remoteSnap ? { allowWalletDraw: remoteSnap.wallet.allowWalletDraw !== false } : {}),
      ...(memberKey !== null ? { memberMonthlyTokenLimit: memberLimits.has(memberKey) ? (memberLimits.get(memberKey) ?? null) : null, memberMonthlyTokensUsed: memberUsage.get(memberKey) ?? 0 } : {}),
    }
    const overrideBalance = balanceOverrides?.get(String(row.id))
    const liveBalance = overrideBalance !== undefined ? overrideBalance : remoteSnap ? remoteSnap.wallet.effectiveTotalBalancePoints : policy?.overageMode === 'metered_overage' ? (walletBalances.get(walletSubject) ?? 0) : undefined
    const resolvedLane = resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: policy, envOverride: laneQuotaEnvOverride,
      activePlanId: remoteSnap?.activePlan?.planId ?? sub?.planId ?? null,
      activePlanLaneQuotaPolicy: remoteSnap?.activePlan?.laneQuotaPolicySnapshot ?? sub?.planSnapshot?.laneQuotaPolicy ?? null,
      accountOverride: acc?.laneQuotaOverride,
    })
    return mapProject(row, policy, {
      ...overlay, laneQuotaPolicy: resolvedLane.policy, laneQuotaSource: resolvedLane.source, activeLeases: activeLeasesByWallet.get(walletSubject),
      ...(effectiveAutoReleaseSubjects ? { autoReleaseSubjects: effectiveAutoReleaseSubjects } : {}),
      ...(liveBalance !== undefined ? { availableBalanceCredits: liveBalance } : {}),
    })
  })
}

export function mapBillingAccountRow(row: Record<string, unknown>): BillingAccountRow {
  const rawOverride = row.lane_quota_override && typeof row.lane_quota_override === 'object' && !Array.isArray(row.lane_quota_override) ? (row.lane_quota_override as Record<string, unknown>) : null
  const storeAccountId = typeof row.store_account_id === 'string' && row.store_account_id.trim() ? row.store_account_id.trim() : null
  return {
    id: String(row.id), type: row.type as BillingAccountType, name: String(row.name),
    ownerSubject: String(row.owner_subject), walletSubject: String(row.wallet_subject),
    ...(storeAccountId ? { storeAccountId } : {}),
    ...(row.auto_platform_overflow !== undefined ? { autoPlatformOverflow: row.auto_platform_overflow !== false } : {}),
    ...(rawOverride ? { laneQuotaOverride: rawOverride } : {}),
    createdAt: toIso(row.created_at), updatedAt: toIso(row.updated_at),
  }
}

export function mapBillingSubscription(row: Record<string, unknown>): BillingSubscription {
  const total = Number(row.monthly_tokens_total ?? 0)
  const used = Number(row.monthly_tokens_used ?? 0)
  return {
    id: String(row.id),
    billingAccountId: String(row.billing_account_id),
    planId: String(row.plan_id),
    planLabel: String(row.plan_label),
    status: row.status as BillingSubscription['status'],
    monthlyTokensTotal: total,
    monthlyTokensUsed: used,
    monthlyTokensRemaining: Math.max(0, total - used),
    priceCredits: Number(row.price_credits ?? 0),
    periodStart: toIso(row.period_start),
    periodEnd: toIso(row.period_end),
    ...extractSubscriptionUnifiedFields(row),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapBillingAccountMember(row: Record<string, unknown>): BillingAccountMember {
  return {
    billingAccountId: String(row.billing_account_id),
    subject: String(row.subject),
    displayName:
      row.display_name !== null && row.display_name !== undefined ? String(row.display_name) : null,
    role: row.role as BillingMemberRole,
    monthlyTokenLimit:
      row.monthly_token_limit !== null && row.monthly_token_limit !== undefined
        ? Number(row.monthly_token_limit)
        : null,
    monthlyTokensUsed: Number(row.period_billable_tokens ?? 0),
    monthlyOverageCreditsCharged: Number(row.period_overage_credits_charged ?? 0),
    status: (row.status === 'disabled' ? 'disabled' : 'active') as BillingMemberStatus,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapProjectEvent(row: Record<string, unknown>): ProjectEvent {
  const rawMeta =
    row.actor_meta && typeof row.actor_meta === 'object' && !Array.isArray(row.actor_meta)
      ? (row.actor_meta as Record<string, unknown>)
      : null
  const agentRole =
    rawMeta && typeof rawMeta.agentRole === 'string' && rawMeta.agentRole.trim()
      ? rawMeta.agentRole.trim()
      : undefined
  const agentLabel =
    rawMeta && typeof rawMeta.agentLabel === 'string' && rawMeta.agentLabel.trim()
      ? rawMeta.agentLabel.trim()
      : undefined
  const waveId =
    rawMeta && typeof rawMeta.waveId === 'string' && rawMeta.waveId.trim()
      ? rawMeta.waveId.trim()
      : undefined
  const dispatchId =
    rawMeta && typeof rawMeta.dispatchId === 'string' && rawMeta.dispatchId.trim()
      ? rawMeta.dispatchId.trim()
      : undefined

  return {
    seq: Number(row.seq),
    id: String(row.id),
    projectId: String(row.project_id),
    actor: {
      role: row.actor_role as ProjectEvent['actor']['role'],
      id: String(row.actor_id),
      ...(row.actor_name ? { name: String(row.actor_name) } : {}),
      ...(agentRole ? { agentRole } : {}),
      ...(agentLabel ? { agentLabel } : {}),
      ...(waveId ? { waveId } : {}),
      ...(dispatchId ? { dispatchId } : {}),
    },
    createdAt: toIso(row.created_at),
    payload: row.payload as EventPayload,
  }
}

export function mapSandboxFile(row: Record<string, unknown>): SandboxFile & {
  lifecycleBucket?: 'input' | 'process' | 'output' | 'final' | null
  versionNum?: number
  updatedAt?: string
} {
  const rawBucket = typeof row.lifecycle_bucket === 'string' ? row.lifecycle_bucket.trim() : ''
  const validBucket =
    rawBucket === 'input' || rawBucket === 'process' || rawBucket === 'output' || rawBucket === 'final'
      ? rawBucket
      : undefined
  const versionNum =
    row.version_num !== undefined && row.version_num !== null ? Number(row.version_num) : undefined
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    subject: String(row.subject),
    area: row.area as SandboxArea,
    path: String(row.path),
    ...(row.original_relative_path
      ? { originalRelativePath: String(row.original_relative_path) }
      : {}),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    ...(row.version ? { version: String(row.version) } : {}),
    ...(validBucket ? { lifecycleBucket: validBucket } : {}),
    ...(versionNum !== undefined && Number.isFinite(versionNum) && versionNum > 0
      ? { versionNum }
      : {}),
    updatedAt: toIso(row.updated_at ?? row.created_at),
    uploadedBy: row.uploaded_by as 'customer' | 'agent',
    createdAt: toIso(row.created_at),
  }
}

export function mapVaultProfile(row: Record<string, unknown>): VaultProfile {
  return {
    id: String(row.id),
    subject: String(row.subject),
    ...(row.container_id ? { containerId: String(row.container_id) } : {}),
    profileType: String(row.profile_type ?? 'default'),
    name: String(row.name),
    ...(row.description ? { description: String(row.description) } : {}),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapVaultItem(row: Record<string, unknown>): VaultItem {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    subject: String(row.subject),
    category: String(row.category),
    title: String(row.title),
    ...(row.summary ? { summary: String(row.summary) } : {}),
    content: (row.content ?? {}) as Record<string, unknown>,
    fileIds: Array.isArray(row.file_ids) ? (row.file_ids as string[]) : [],
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    verified: Boolean(row.verified),
    expiresAt: toIsoOrNull(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapCreditAccount(row: Record<string, unknown>): CreditAccount {
  return {
    subject: String(row.subject),
    balanceCredits: Number(row.balance_credits ?? 0),
    heldCredits: Number(row.held_credits ?? 0),
    currency: 'CNY',
    creditsPerYuan: 100,
    updatedAt: toIso(row.updated_at),
  }
}

export function mapCreditHold(row: Record<string, unknown>): CreditHold {
  return {
    id: String(row.id),
    subject: String(row.subject),
    projectId: String(row.project_id),
    ...(row.card_id ? { cardId: String(row.card_id) } : {}),
    amountCredits: Number(row.amount_credits),
    status: row.status as CreditHold['status'],
    createdAt: toIso(row.created_at),
    resolvedAt: toIsoOrNull(row.resolved_at),
  }
}

export function mapCreditLedgerEntry(row: Record<string, unknown>): CreditLedgerEntry {
  return {
    id: String(row.id),
    subject: String(row.subject),
    type: row.type as CreditLedgerEntry['type'],
    amountCredits: Number(row.amount_credits),
    balanceAfter: Number(row.balance_after),
    heldAfter: Number(row.held_after),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    ...(row.hold_id ? { holdId: String(row.hold_id) } : {}),
    idempotencyKey: String(row.idempotency_key),
    reason: String(row.reason),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
  }
}

export function mapSpaceFile(row: Record<string, unknown>): SpaceFile {
  return {
    id: String(row.id),
    scope: row.scope as SharedSpaceScope,
    ownerSubject: row.owner_subject ? String(row.owner_subject) : null,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    uploadedBy: row.uploaded_by as 'customer' | 'agent' | 'admin',
    ...(row.description ? { description: String(row.description) } : {}),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapProjectAnnotation(row: Record<string, unknown>): ProjectAnnotation {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    targetKind: row.target_kind as AnnotationTargetKind,
    targetId: String(row.target_id),
    anchor: row.anchor_json as ArtifactAnchor,
    presetId: String(row.preset_id),
    presetLabel: String(row.preset_label),
    intent: row.intent as AnnotationIntent,
    comment: row.comment !== null && row.comment !== undefined ? String(row.comment) : null,
    status: row.status as AnnotationStatus,
    batchId: row.batch_id ? String(row.batch_id) : null,
    triageDecision: row.triage_decision ? (String(row.triage_decision) as TriageDecision) : null,
    specialistRole: row.specialist_role ? String(row.specialist_role) : null,
    createdBy: {
      role: row.created_by_role as ProjectAnnotation['createdBy']['role'],
      id: String(row.created_by_id),
      ...(row.created_by_name ? { name: String(row.created_by_name) } : {}),
    },
    eventSeq: Number(row.event_seq ?? 0),
    resolutionSeq:
      row.resolution_seq !== null && row.resolution_seq !== undefined
        ? Number(row.resolution_seq)
        : null,
    resolutionNote:
      row.resolution_note !== null && row.resolution_note !== undefined
        ? String(row.resolution_note)
        : null,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}
