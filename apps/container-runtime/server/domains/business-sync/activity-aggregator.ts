// Aggregates projects, usage reports, optional daily traffic, org members, and subscriptions for business-sync.
import {
  mapPlanBillingMode,
  mapPlanTier,
  toIso,
  toNonNegInt,
  type BusinessSyncQueryData,
  type CustomerAccumulator,
  type DailyActivityEntry,
} from './types.ts'

const QUOTA_PRIORITY: Record<string, number> = {
  normal: 0,
  warning: 1,
  metered_overage: 2,
  blocked_member_limit: 3,
  blocked_insufficient_credits: 4,
  blocked_hard_cap: 5,
}

export interface CustomerTrafficTotals {
  trafficBytesIn: number
  trafficBytesOut: number
  subagentRunsCount: number
}

export function aggregateBusinessSyncEntities(params: {
  data: BusinessSyncQueryData
  customerMap: Map<string, CustomerAccumulator>
  customerAccountBySubject: ReadonlyMap<
    string,
    { username: string; displayName: string; createdAt: string }
  >
  ensureCustomerForSubject: (subj: string, seenAt?: string) => string
  includeTrafficFields: boolean
  effectiveFenPerCredit: number
  currency: string
  nowIso: string
}): {
  dailyActivity: DailyActivityEntry[]
  customerTrafficTotals: Map<string, CustomerTrafficTotals>
  members: Array<Record<string, unknown>>
  plans: Array<Record<string, unknown>>
} {
  const {
    data,
    customerMap,
    customerAccountBySubject,
    ensureCustomerForSubject,
    includeTrafficFields,
    effectiveFenPerCredit,
    currency,
    nowIso,
  } = params

  const dailyMap = new Map<string, DailyActivityEntry>()
  const getDaily = (customerRef: string, dayUtc: string): DailyActivityEntry => {
    const key = `${customerRef}|${dayUtc}`
    let entry = dailyMap.get(key)
    if (!entry) {
      entry = {
        customerRef,
        dayUtc,
        ordersCreated: 0,
        ordersPaid: 0,
        ordersDelivered: 0,
        ordersCompleted: 0,
        ordersCancelled: 0,
        ordersBlocked: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        billableTokens: 0,
        passTokens: 0,
        turnCount: 0,
        ...(includeTrafficFields
          ? { trafficBytesIn: 0, trafficBytesOut: 0, subagentRunsCount: 0 }
          : {}),
        modelTokens: {},
      }
      dailyMap.set(key, entry)
    }
    return entry
  }

  const updateCustomerTimestamps = (cust: CustomerAccumulator | undefined, iso: string) => {
    if (!cust) return
    if (iso < cust.firstSeenAt) cust.firstSeenAt = iso
    if (!cust.lastActiveAt || iso > cust.lastActiveAt) cust.lastActiveAt = iso
    if (iso > cust.sourceUpdatedAt) cust.sourceUpdatedAt = iso
  }

  const projectToCustomerRef = new Map<string, string>()
  for (const p of data.projectsRows) {
    const projId = String(p.id)
    const subj = String(p.subject)
    const baId = p.billing_account_id ? String(p.billing_account_id) : null
    const cRef =
      baId && customerMap.has(baId) ? baId : ensureCustomerForSubject(subj, toIso(p.created_at))
    projectToCustomerRef.set(projId, cRef)
    const cust = customerMap.get(cRef)!

    const createdIso = toIso(p.created_at)
    const updatedIso = toIso(p.updated_at, createdIso)
    const status = String(p.status)
    const qStatus = String(p.quota_status || 'normal')
    const isPurged = Boolean(p.purged_at)

    if (!isPurged) {
      cust.orderCount += 1
      if (status === 'delivered') cust.deliveredOrderCount += 1
      if (status === 'completed') cust.completedOrderCount += 1
      if (status === 'cancelled') cust.cancelledOrderCount += 1
      if ((QUOTA_PRIORITY[qStatus] ?? 0) > (QUOTA_PRIORITY[cust.quotaStatus] ?? 0)) {
        cust.quotaStatus = qStatus
      }
    }

    cust.totalInputTokens += toNonNegInt(p.usage_input_tokens)
    cust.totalCacheReadTokens += toNonNegInt(p.usage_cache_read_tokens)
    cust.totalOutputTokens += toNonNegInt(p.usage_output_tokens)
    cust.totalBillableTokens += toNonNegInt(p.usage_billable_tokens)
    cust.totalTurnCount += toNonNegInt(p.usage_turn_count)
    updateCustomerTimestamps(cust, updatedIso)

    const daily = getDaily(cRef, createdIso.slice(0, 10))
    daily.ordersCreated += 1
    if (status === 'delivered') daily.ordersDelivered += 1
    if (status === 'completed') daily.ordersCompleted += 1
    if (status === 'cancelled' || isPurged) daily.ordersCancelled += 1
    if (qStatus.startsWith('blocked_')) daily.ordersBlocked += 1
  }

  for (const r of data.usageReportsRows) {
    const projId = String(r.project_id)
    const subj = String(r.subject)
    const baId = r.billing_account_id ? String(r.billing_account_id) : null
    const cRef =
      (baId && customerMap.has(baId) ? baId : null) ??
      projectToCustomerRef.get(projId) ??
      ensureCustomerForSubject(subj, toIso(r.created_at))
    const createdIso = toIso(r.created_at)
    const daily = getDaily(cRef, createdIso.slice(0, 10))
    const inputTok = toNonNegInt(r.input_tokens)
    const cacheTok = toNonNegInt(r.cache_read_tokens)
    const outputTok = toNonNegInt(r.output_tokens)
    const billTok = toNonNegInt(r.billable_tokens)

    daily.inputTokens += inputTok
    daily.cacheReadTokens += cacheTok
    daily.outputTokens += outputTok
    daily.billableTokens += billTok
    daily.passTokens += toNonNegInt(r.monthly_pass_tokens_delta)
    daily.turnCount += toNonNegInt(r.turn_count)

    const modelName = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : 'unknown'
    const mt = daily.modelTokens[modelName] ?? {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      billableTokens: 0,
    }
    mt.inputTokens += inputTok
    mt.cacheReadTokens += cacheTok
    mt.outputTokens += outputTok
    mt.billableTokens += billTok
    daily.modelTokens[modelName] = mt

    updateCustomerTimestamps(customerMap.get(cRef), createdIso)
  }

  const customerTrafficTotals = new Map<string, CustomerTrafficTotals>()
  if (includeTrafficFields) {
    for (const tr of data.trafficDailyRows) {
      const projId = String(tr.project_id)
      const subj = String(tr.subject)
      const baId = tr.billing_account_id ? String(tr.billing_account_id) : null
      const cRef =
        (baId && customerMap.has(baId) ? baId : null) ??
        projectToCustomerRef.get(projId) ??
        ensureCustomerForSubject(subj)
      const bytesIn = toNonNegInt(tr.traffic_bytes_in)
      const bytesOut = toNonNegInt(tr.traffic_bytes_out)
      const subRuns = toNonNegInt(tr.subagent_runs_count)

      const custTotals = customerTrafficTotals.get(cRef) ?? {
        trafficBytesIn: 0,
        trafficBytesOut: 0,
        subagentRunsCount: 0,
      }
      custTotals.trafficBytesIn += bytesIn
      custTotals.trafficBytesOut += bytesOut
      custTotals.subagentRunsCount += subRuns
      customerTrafficTotals.set(cRef, custTotals)

      const daily = getDaily(cRef, String(tr.day_utc))
      daily.trafficBytesIn = (daily.trafficBytesIn ?? 0) + bytesIn
      daily.trafficBytesOut = (daily.trafficBytesOut ?? 0) + bytesOut
      daily.subagentRunsCount = (daily.subagentRunsCount ?? 0) + subRuns
    }
  }

  const currentPeriodKey = nowIso.slice(0, 7)
  const memberUsageKey = (baId: string, subj: string, periodKey: string) =>
    `${baId}|${subj}|${periodKey}`
  const memberUsageMap = new Map<string, { billableTokens: number; overageCredits: number }>()
  for (const mu of data.memberUsageRows) {
    memberUsageMap.set(
      memberUsageKey(String(mu.billing_account_id), String(mu.subject), String(mu.period_key)),
      {
        billableTokens: toNonNegInt(mu.billable_tokens),
        overageCredits: toNonNegInt(mu.overage_credits_charged),
      },
    )
  }

  const members: Array<Record<string, unknown>> = []
  for (const m of data.membersRows) {
    const baId = String(m.billing_account_id)
    const cust = customerMap.get(baId)
    if (!cust || cust.accountType !== 'organization') continue
    const memberSubj = String(m.subject)
    const usage = memberUsageMap.get(memberUsageKey(baId, memberSubj, currentPeriodKey))
    const quotaLimit =
      m.monthly_token_limit !== null && m.monthly_token_limit !== undefined
        ? toNonNegInt(m.monthly_token_limit)
        : null
    const quotaUsed = usage?.billableTokens ?? 0
    const blocked = quotaLimit !== null && quotaUsed >= quotaLimit

    cust.memberCount += 1
    if (blocked) cust.blockedMemberCount += 1

    const reg = customerAccountBySubject.get(memberSubj)
    members.push({
      customerRef: baId,
      memberRef: memberSubj,
      displayLabel: String(m.display_name || reg?.displayName || memberSubj).slice(0, 120),
      role: String(m.role || 'member'),
      status: String(m.status || 'active'),
      limitMode: quotaLimit !== null ? 'individual_cap' : 'shared_pool',
      periodKey: currentPeriodKey,
      quotaLimit,
      quotaUsed,
      periodOverageFen: Math.round((usage?.overageCredits ?? 0) * effectiveFenPerCredit),
      blockedMemberLimit: blocked,
      quotaStatus: blocked ? 'blocked_member_limit' : 'normal',
      sourceUpdatedAt: toIso(m.updated_at),
    })
  }

  const plans: Array<Record<string, unknown>> = []
  for (const sub of data.subsRows) {
    const baId = String(sub.billing_account_id)
    const cust = customerMap.get(baId)
    if (!cust) continue
    const planCode = String(sub.plan_id)
    const priceFen = Math.round(toNonNegInt(sub.price_credits) * effectiveFenPerCredit)
    const statusRaw = String(sub.status)
    const status =
      statusRaw === 'active' || statusRaw === 'expired' || statusRaw === 'cancelled'
        ? statusRaw
        : 'active'

    plans.push({
      planId: String(sub.id),
      customerRef: baId,
      planCode,
      planName: String(sub.plan_label || planCode).slice(0, 120),
      planTier: mapPlanTier(planCode, cust.accountType),
      billingMode: mapPlanBillingMode(planCode, cust.accountType),
      status,
      priceFen,
      currency,
      fundingSource: priceFen > 0 ? 'wallet_debit' : 'grant',
      quotaUnit: 'billable_tokens',
      quotaTotal: toNonNegInt(sub.monthly_tokens_total),
      quotaUsed: toNonNegInt(sub.monthly_tokens_used),
      billingCycleDays: 30,
      cycleStartAt: toIso(sub.period_start),
      cycleEndAt: toIso(sub.period_end),
      autoRenew: false,
      sourceUpdatedAt: toIso(sub.updated_at),
    })
  }

  const dailyActivity = Array.from(dailyMap.values()).sort((a, b) =>
    a.dayUtc === b.dayUtc
      ? a.customerRef.localeCompare(b.customerRef)
      : a.dayUtc.localeCompare(b.dayUtc),
  )

  return { dailyActivity, customerTrafficTotals, members, plans }
}
