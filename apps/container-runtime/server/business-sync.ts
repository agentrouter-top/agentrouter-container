// Domain-agnostic Store Project Control Plane `business-sync` Reporter.
// Strictly conforms to agentrouter-store `docs/project-business-sync-contract.md` (`z.strictObject`):
//   - Lot-aware FIFO paid vs grant deferred liability split
//   - Explicit `livemode` & `isSimulated` isolation (Dev simulated top-ups never pollute real cash)
//   - Manifest + `pricingPolicySnapshot` (including active access gate & 3-tier circuit breaker caps)
//   - Fail-open periodic + debounced event-triggered delivery with secret redaction
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { isSimulatedLedgerKey } from './access-gate.ts'
import type { RuntimeConfig } from './config.ts'
import { isTelemetryConfigured } from './telemetry.ts'

export interface FifoLedgerRow {
  type: string
  amountCredits: number
  idempotencyKey: string
  metadata: Record<string, unknown> | null
}

export interface FifoBalanceSplit {
  paidCreditsBalance: number
  grantCreditsBalance: number
}

export interface FifoDeltaResult {
  paidCreditsDelta: number
  grantCreditsDelta: number
}

/**
 * Deterministic FIFO lot tracker splitting paid customer credits vs promotional/simulated grants.
 * Guarantees `paidCreditsBalance + grantCreditsBalance === currentBalance` (clamped non-negative).
 */
export function computeFifoLotBalances(
  ledgerRows: readonly FifoLedgerRow[],
  currentBalance: number,
): {
  split: FifoBalanceSplit
  deltasByIndex: FifoDeltaResult[]
} {
  interface Lot {
    kind: 'paid' | 'grant'
    remaining: number
  }
  const lots: Lot[] = []
  const deltasByIndex: FifoDeltaResult[] = []

  const consumeFifo = (amount: number): FifoDeltaResult => {
    let rem = Math.max(0, Math.trunc(amount))
    let paidUsed = 0
    let grantUsed = 0
    for (const lot of lots) {
      if (rem <= 0) break
      if (lot.remaining <= 0) continue
      const take = Math.min(lot.remaining, rem)
      lot.remaining -= take
      rem -= take
      if (lot.kind === 'paid') paidUsed += take
      else grantUsed += take
    }
    return {
      paidCreditsDelta: -paidUsed,
      grantCreditsDelta: -grantUsed,
    }
  }

  for (const row of ledgerRows) {
    const amt = Math.max(0, Math.trunc(row.amountCredits))
    if (row.type === 'topup') {
      const simulated = isSimulatedLedgerKey(row.idempotencyKey, row.metadata)
      if (simulated) {
        lots.push({ kind: 'grant', remaining: amt })
        deltasByIndex.push({ paidCreditsDelta: 0, grantCreditsDelta: amt })
      } else {
        lots.push({ kind: 'paid', remaining: amt })
        deltasByIndex.push({ paidCreditsDelta: amt, grantCreditsDelta: 0 })
      }
    } else if (row.type === 'grant') {
      lots.push({ kind: 'grant', remaining: amt })
      deltasByIndex.push({ paidCreditsDelta: 0, grantCreditsDelta: amt })
    } else if (row.type === 'charge' || row.type === 'subscription' || row.type === 'hold') {
      deltasByIndex.push(consumeFifo(amt))
    } else if (row.type === 'release') {
      lots.push({ kind: 'paid', remaining: amt })
      deltasByIndex.push({ paidCreditsDelta: amt, grantCreditsDelta: 0 })
    } else {
      // settle consumes already-held funds; no wallet balance delta
      deltasByIndex.push({ paidCreditsDelta: 0, grantCreditsDelta: 0 })
    }
  }

  let rawPaid = 0
  let rawGrant = 0
  for (const lot of lots) {
    if (lot.remaining <= 0) continue
    if (lot.kind === 'paid') rawPaid += lot.remaining
    else rawGrant += lot.remaining
  }

  const targetTotal = Math.max(0, Math.trunc(currentBalance))
  let paidCreditsBalance = Math.min(targetTotal, rawPaid)
  let grantCreditsBalance = Math.max(0, targetTotal - paidCreditsBalance)
  if (rawPaid + rawGrant === targetTotal) {
    paidCreditsBalance = rawPaid
    grantCreditsBalance = rawGrant
  }

  return {
    split: { paidCreditsBalance, grantCreditsBalance },
    deltasByIndex,
  }
}

function toIso(val: unknown, fallback?: string): string {
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return fallback ?? new Date().toISOString()
}

function toInt(val: unknown, fallback = 0): number {
  const n = Number(val ?? fallback)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

function toNonNegInt(val: unknown, fallback = 0): number {
  return Math.max(0, toInt(val, fallback))
}

function deriveVerticalKind(recipeId: string): string {
  const lower = recipeId.toLowerCase()
  if (lower.includes('bid') || lower.includes('doc')) return 'doc_studio'
  if (lower.includes('supply') || lower.includes('ops')) return 'internal_ops'
  if (lower.includes('video')) return 'video_studio'
  return 'general'
}

function mapPlanBillingMode(planId: string, accountType: 'personal' | 'organization'): 'payg' | 'personal_monthly' | 'team_monthly' | 'custom' {
  const lower = planId.toLowerCase()
  if (accountType === 'organization' || lower.includes('team') || lower.includes('enterprise') || lower.includes('org')) {
    return 'team_monthly'
  }
  if (lower.includes('personal') || lower.includes('month') || lower.includes('pass') || lower.includes('pro')) {
    return 'personal_monthly'
  }
  if (lower.includes('payg')) return 'payg'
  return 'custom'
}

function mapPlanTier(planId: string, accountType: 'personal' | 'organization'): 'free' | 'starter' | 'personal' | 'team' | 'enterprise' | 'standard' | 'custom' {
  const lower = planId.toLowerCase()
  if (lower.includes('enterprise')) return 'enterprise'
  if (accountType === 'organization' || lower.includes('team')) return 'team'
  if (lower.includes('personal') || lower.includes('pro')) return 'personal'
  if (lower.includes('starter')) return 'starter'
  if (lower.includes('free')) return 'free'
  return 'standard'
}

function sanitizeSyncError(message: string, secretToken: string | null): string {
  let out = message
  if (secretToken) {
    out = out.split(secretToken).join('[REDACTED]')
  }
  return out.slice(0, 500)
}

export interface BusinessSyncPayload {
  appId: string
  syncMode: 'incremental' | 'snapshot_backfill'
  sourceSeq: number
  sourceEpoch: string
  checksum: string
  pendingOutboxCount: number
  manifest?: Record<string, unknown>
  customers: Array<Record<string, unknown>>
  plans: Array<Record<string, unknown>>
  members: Array<Record<string, unknown>>
  financialEntries: Array<Record<string, unknown>>
  dailyActivity: Array<Record<string, unknown>>
}

export interface BusinessSyncRunResult {
  ok: boolean
  configured: boolean
  batchesSent: number
  sourceSeq: number
  counts: {
    customers: number
    plans: number
    members: number
    financialEntries: number
    dailyActivity: number
  }
  status?: number
  response?: unknown
  error?: string
}

const SYNC_STATE_ROW_ID = 'store_business_sync'

export async function buildBusinessSyncSnapshot(
  pool: Pool,
  config: RuntimeConfig,
  options: {
    syncMode?: 'incremental' | 'snapshot_backfill'
    nextSeq?: number
    includeTrafficFields?: boolean
  } = {},
): Promise<BusinessSyncPayload> {
  const includeTrafficFields = options.includeTrafficFields === true
  const nowIso = new Date().toISOString()
  const creditsPerYuan = config.container.pricingPolicy?.creditsPerYuan ?? 100
  const effectiveFenPerCredit = creditsPerYuan > 0 ? Number((100 / creditsPerYuan).toFixed(4)) : 1
  const currency = (config.container.pricingPolicy?.currency ?? 'CNY').toUpperCase().slice(0, 3)
  const billingEnabled = config.container.primitives.some((p) => p.id === 'billing_credits' && p.enabled)

  // Query sync state & core business tables on a single PoolClient (safe for PG_POOL_MAX=1 / PGlite)
  const client = await pool.connect()
  let stateRes
  let outboxRes
  let billingAccountsRes
  let creditAccountsRes
  let customerAccountsRes
  let projectsRes
  let usageReportsRes
  let ledgerRes
  let subsRes
  let membersRes
  let memberUsageRes
  let topupsRes
  let trafficDailyRes: { rows: Array<Record<string, unknown>> }
  try {
    stateRes = await client.query(`SELECT source_seq, source_epoch FROM business_sync_state WHERE id = $1`, [
      SYNC_STATE_ROW_ID,
    ])
    outboxRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE sent_at IS NULL`)
    billingAccountsRes = await client.query(`SELECT * FROM billing_accounts ORDER BY created_at ASC`)
    creditAccountsRes = await client.query(`SELECT * FROM credit_accounts`)
    customerAccountsRes = await client.query(
      `SELECT subject, username, display_name, created_at FROM customer_accounts`,
    )
    projectsRes = await client.query(
      `SELECT id, subject, billing_account_id, status, quota_status,
              usage_input_tokens, usage_cache_read_tokens, usage_output_tokens,
              usage_billable_tokens, usage_turn_count, purged_at, created_at, updated_at
       FROM projects`,
    )
    usageReportsRes = await client.query(
      `SELECT id, project_id, subject, billing_account_id, model,
              input_tokens, cache_read_tokens, output_tokens, billable_tokens,
              monthly_pass_tokens_delta, turn_count, created_at
       FROM project_usage_reports
       ORDER BY created_at ASC`,
    )
    ledgerRes = await client.query(
      `SELECT id, subject, type, amount_credits, project_id, hold_id,
              idempotency_key, reason, metadata, created_at
       FROM credit_ledger
       ORDER BY created_at ASC`,
    )
    subsRes = await client.query(`SELECT * FROM billing_subscriptions ORDER BY created_at ASC`)
    membersRes = await client.query(`SELECT * FROM billing_account_members ORDER BY created_at ASC`)
    memberUsageRes = await client.query(`SELECT * FROM billing_member_period_usage`)
    topupsRes = await client.query(`SELECT * FROM topup_orders WHERE status = 'paid' ORDER BY created_at ASC`)
    trafficDailyRes = includeTrafficFields
      ? await client.query(
          `SELECT project_id, day_utc, subject, billing_account_id,
                  traffic_bytes_in, traffic_bytes_out, subagent_runs_count
           FROM project_traffic_daily`,
        )
      : { rows: [] }
  } finally {
    client.release()
  }

  const prevSeq = toNonNegInt(stateRes.rows[0]?.source_seq ?? 0)
  const sourceSeq = options.nextSeq ?? prevSeq + 1
  const sourceEpoch =
    typeof stateRes.rows[0]?.source_epoch === 'string' && stateRes.rows[0].source_epoch
      ? String(stateRes.rows[0].source_epoch)
      : `${config.containerAppId}:v1`
  const pendingOutboxCount = toNonNegInt(outboxRes.rows[0]?.cnt ?? 0)

  // Build strict manifest + pricingPolicySnapshot (exposing access gate + 3-tier circuit breaker caps!)
  const monthlyPlans = config.container.pricingPolicy?.monthlyPlans ?? []
  const usageQuota = config.container.pricingPolicy?.usageQuota
  const overageFenPerMillionTokens =
    usageQuota && usageQuota.overageUnitTokens > 0 && usageQuota.overageCreditsPerUnit > 0
      ? Math.round(
          (1_000_000 / usageQuota.overageUnitTokens) *
            usageQuota.overageCreditsPerUnit *
            effectiveFenPerCredit,
        )
      : undefined

  const policyRules: Record<string, unknown> = {
    aiAccessGateMode: config.aiAccessGate.mode,
    allowlistCount: config.aiAccessGate.allowlistAccounts.length,
    inviteCodesConfigured: config.aiAccessGate.inviteCodes.length,
    rateLimitTurnsPerMinute: config.aiAccessGate.rateLimitTurnsPerMinute,
    rateLimitIpTurnsPerMinute: config.aiAccessGate.rateLimitIpTurnsPerMinute,
    concurrentTurnLockEnabled: config.aiAccessGate.concurrentTurnLockEnabled,
    inFlightTurnTtlSeconds: config.aiAccessGate.inFlightTurnTtlSeconds,
    dailyAccountTokenCap: config.aiAccessGate.dailyAccountTokenCap,
    dailyProjectTurnCap: config.aiAccessGate.dailyProjectTurnCap,
    globalDailyTokenCap: config.aiAccessGate.globalDailyTokenCap,
    allowDevSimulatedPayment: config.allowDevSimulatedPayment,
    allowDevSelfTopup: config.allowDevSelfTopup,
    executionMode: config.executionMode,
  }

  const pricingPolicySnapshot: Record<string, unknown> = {
    policyVersion: config.container.version || config.container.id,
    effectiveAt: nowIso,
    activeBillingMode: config.container.pricingPolicy?.billingMode ?? 'outcome_hybrid',
    currency,
    unitPriceFenPerCredit: effectiveFenPerCredit,
    starterGrantCredits: toNonNegInt(config.container.pricingPolicy?.starterGrantCredits ?? 0),
    quotaBlockThresholdCredits: toNonNegInt(usageQuota?.minCreditsToContinue ?? 0),
    ...(overageFenPerMillionTokens !== undefined ? { overageFenPerMillionTokens } : {}),
    plans: monthlyPlans.map((p) => ({
      planCode: p.id,
      planName: p.label,
      billingMode: mapPlanBillingMode(p.id, p.id.toLowerCase().includes('team') ? 'organization' : 'personal'),
      priceFen: Math.round(p.priceCredits * effectiveFenPerCredit),
      quotaUnit: 'billable_tokens',
      quotaTotal: toNonNegInt(p.monthlyTokens),
      billingCycleDays: 30,
    })),
    rules: policyRules,
  }

  const billingModels = Array.from(
    new Set(
      [
        billingEnabled ? 'prepaid_credits' : null,
        monthlyPlans.length > 0 ? 'monthly_pass' : null,
        config.container.pricingPolicy?.allowOrganizationBilling ? 'team_monthly' : null,
        config.container.pricingPolicy?.billingMode ?? null,
      ].filter((v): v is string => Boolean(v)),
    ),
  )

  const manifest: Record<string, unknown> = {
    recipe: config.container.id,
    verticalKind: deriveVerticalKind(config.container.id),
    revenueType: billingEnabled ? 'external_cash' : 'none',
    billingModels,
    typedMeters: [
      {
        meterKey: 'billable_tokens',
        label: 'Billable Tokens',
        unit: 'billable_tokens',
      },
    ],
    pricingPolicySnapshot,
    sourceUpdatedAt: nowIso,
  }

  const customerAccountBySubject = new Map<
    string,
    { username: string; displayName: string; createdAt: string }
  >()
  for (const row of customerAccountsRes.rows) {
    customerAccountBySubject.set(String(row.subject), {
      username: String(row.username),
      displayName: String(row.display_name || row.username),
      createdAt: toIso(row.created_at),
    })
  }

  const creditAccountBySubject = new Map<
    string,
    { balanceCredits: number; heldCredits: number; updatedAt: string }
  >()
  for (const row of creditAccountsRes.rows) {
    creditAccountBySubject.set(String(row.subject), {
      balanceCredits: toNonNegInt(row.balance_credits),
      heldCredits: toNonNegInt(row.held_credits),
      updatedAt: toIso(row.updated_at),
    })
  }

  // Group ledger rows by wallet subject & compute FIFO paid vs grant balances
  const ledgerBySubject = new Map<string, typeof ledgerRes.rows>()
  for (const row of ledgerRes.rows) {
    const subj = String(row.subject)
    const list = ledgerBySubject.get(subj) ?? []
    list.push(row)
    ledgerBySubject.set(subj, list)
  }

  const fifoBySubject = new Map<
    string,
    { split: FifoBalanceSplit; deltasById: Map<string, FifoDeltaResult> }
  >()
  const allWalletSubjects = new Set<string>([
    ...creditAccountBySubject.keys(),
    ...ledgerBySubject.keys(),
  ])
  for (const subj of allWalletSubjects) {
    const rows = ledgerBySubject.get(subj) ?? []
    const currentBalance = creditAccountBySubject.get(subj)?.balanceCredits ?? 0
    const computed = computeFifoLotBalances(
      rows.map((r) => ({
        type: String(r.type),
        amountCredits: toNonNegInt(r.amount_credits),
        idempotencyKey: String(r.idempotency_key ?? ''),
        metadata: (r.metadata && typeof r.metadata === 'object'
          ? (r.metadata as Record<string, unknown>)
          : null),
      })),
      currentBalance,
    )
    const deltasById = new Map<string, FifoDeltaResult>()
    rows.forEach((r, idx) => {
      deltasById.set(String(r.id), computed.deltasByIndex[idx] ?? { paidCreditsDelta: 0, grantCreditsDelta: 0 })
    })
    fifoBySubject.set(subj, { split: computed.split, deltasById })
  }

  // Map walletSubject -> customerRef (prefer billing_accounts.id if present, else subject)
  const billingAccountById = new Map<string, (typeof billingAccountsRes.rows)[number]>()
  const walletToCustomerRef = new Map<string, string>()
  const ownerPersonalRef = new Map<string, string>()

  for (const ba of billingAccountsRes.rows) {
    const id = String(ba.id)
    const walletSubj = String(ba.wallet_subject)
    billingAccountById.set(id, ba)
    walletToCustomerRef.set(walletSubj, id)
    if (String(ba.type) === 'personal') {
      ownerPersonalRef.set(String(ba.owner_subject), id)
    }
  }

  // Collect every customerRef (all billing_accounts + any standalone subjects in projects/credit_accounts/customer_accounts)
  const customerMap = new Map<
    string,
    {
      customerRef: string
      accountType: 'personal' | 'organization'
      authKind: 'guest' | 'local' | 'registered' | 'organization' | 'external'
      displayLabel: string
      ownerRef: string | null
      walletSubject: string
      quotaStatus: string
      memberCount: number
      blockedMemberCount: number
      orderCount: number
      deliveredOrderCount: number
      completedOrderCount: number
      cancelledOrderCount: number
      totalBillableTokens: number
      totalInputTokens: number
      totalCacheReadTokens: number
      totalOutputTokens: number
      totalTurnCount: number
      firstSeenAt: string
      lastActiveAt: string | null
      sourceUpdatedAt: string
    }
  >()

  for (const ba of billingAccountsRes.rows) {
    const id = String(ba.id)
    const accountType = String(ba.type) === 'organization' ? 'organization' : 'personal'
    const ownerSubj = String(ba.owner_subject)
    const walletSubj = String(ba.wallet_subject)
    const reg = customerAccountBySubject.get(ownerSubj)
    const authKind =
      accountType === 'organization'
        ? 'organization'
        : reg
          ? 'registered'
          : ownerSubj.startsWith('gst_')
            ? 'guest'
            : 'local'
    const displayLabel =
      String(ba.name || '').trim() || reg?.displayName || ownerSubj

    customerMap.set(id, {
      customerRef: id,
      accountType,
      authKind,
      displayLabel: displayLabel.slice(0, 120),
      ownerRef: ownerSubj,
      walletSubject: walletSubj,
      quotaStatus: 'normal',
      memberCount: accountType === 'organization' ? 0 : 1,
      blockedMemberCount: 0,
      orderCount: 0,
      deliveredOrderCount: 0,
      completedOrderCount: 0,
      cancelledOrderCount: 0,
      totalBillableTokens: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      totalTurnCount: 0,
      firstSeenAt: toIso(ba.created_at),
      lastActiveAt: null,
      sourceUpdatedAt: toIso(ba.updated_at),
    })
  }

  const ensureCustomerForSubject = (subj: string, seenAt?: string): string => {
    const existingRef = walletToCustomerRef.get(subj) ?? ownerPersonalRef.get(subj)
    if (existingRef && customerMap.has(existingRef)) return existingRef
    if (customerMap.has(subj)) return subj
    const reg = customerAccountBySubject.get(subj)
    const authKind = reg ? 'registered' : subj.startsWith('gst_') ? 'guest' : 'local'
    const ts = seenAt ?? reg?.createdAt ?? creditAccountBySubject.get(subj)?.updatedAt ?? nowIso
    customerMap.set(subj, {
      customerRef: subj,
      accountType: 'personal',
      authKind,
      displayLabel: (reg?.displayName || subj).slice(0, 120),
      ownerRef: subj,
      walletSubject: subj,
      quotaStatus: 'normal',
      memberCount: 1,
      blockedMemberCount: 0,
      orderCount: 0,
      deliveredOrderCount: 0,
      completedOrderCount: 0,
      cancelledOrderCount: 0,
      totalBillableTokens: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      totalTurnCount: 0,
      firstSeenAt: ts,
      lastActiveAt: null,
      sourceUpdatedAt: ts,
    })
    walletToCustomerRef.set(subj, subj)
    return subj
  }

  for (const subj of customerAccountBySubject.keys()) {
    ensureCustomerForSubject(subj)
  }
  for (const subj of creditAccountBySubject.keys()) {
    ensureCustomerForSubject(subj)
  }

  // Quota severity ordering
  const quotaPriority: Record<string, number> = {
    normal: 0,
    warning: 1,
    metered_overage: 2,
    blocked_member_limit: 3,
    blocked_insufficient_credits: 4,
    blocked_hard_cap: 5,
  }

  // Daily activity map keyed by `${customerRef}|${dayUtc}`
  const dailyMap = new Map<
    string,
    {
      customerRef: string
      dayUtc: string
      ordersCreated: number
      ordersPaid: number
      ordersDelivered: number
      ordersCompleted: number
      ordersCancelled: number
      ordersBlocked: number
      inputTokens: number
      cacheReadTokens: number
      outputTokens: number
      billableTokens: number
      passTokens: number
      turnCount: number
      trafficBytesIn?: number
      trafficBytesOut?: number
      subagentRunsCount?: number
      modelTokens: Record<
        string,
        { inputTokens: number; cacheReadTokens: number; outputTokens: number; billableTokens: number }
      >
    }
  >()

  const getDaily = (customerRef: string, dayUtc: string) => {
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

  const updateCustomerTimestamps = (cust: ReturnType<typeof customerMap.get>, iso: string) => {
    if (!cust) return
    if (iso < cust.firstSeenAt) cust.firstSeenAt = iso
    if (!cust.lastActiveAt || iso > cust.lastActiveAt) cust.lastActiveAt = iso
    if (iso > cust.sourceUpdatedAt) cust.sourceUpdatedAt = iso
  }

  // Aggregate projects
  const projectToCustomerRef = new Map<string, string>()
  for (const p of projectsRes.rows) {
    const projId = String(p.id)
    const subj = String(p.subject)
    const baId = p.billing_account_id ? String(p.billing_account_id) : null
    const cRef =
      baId && customerMap.has(baId)
        ? baId
        : ensureCustomerForSubject(subj, toIso(p.created_at))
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
      if ((quotaPriority[qStatus] ?? 0) > (quotaPriority[cust.quotaStatus] ?? 0)) {
        cust.quotaStatus = qStatus
      }
    }

    cust.totalInputTokens += toNonNegInt(p.usage_input_tokens)
    cust.totalCacheReadTokens += toNonNegInt(p.usage_cache_read_tokens)
    cust.totalOutputTokens += toNonNegInt(p.usage_output_tokens)
    cust.totalBillableTokens += toNonNegInt(p.usage_billable_tokens)
    cust.totalTurnCount += toNonNegInt(p.usage_turn_count)
    updateCustomerTimestamps(cust, updatedIso)

    const dayUtc = createdIso.slice(0, 10)
    const daily = getDaily(cRef, dayUtc)
    daily.ordersCreated += 1
    if (status === 'delivered') daily.ordersDelivered += 1
    if (status === 'completed') daily.ordersCompleted += 1
    if (status === 'cancelled' || isPurged) daily.ordersCancelled += 1
    if (qStatus.startsWith('blocked_')) daily.ordersBlocked += 1
  }

  // Aggregate usage reports into dailyActivity with per-model token breakdown
  for (const r of usageReportsRes.rows) {
    const projId = String(r.project_id)
    const subj = String(r.subject)
    const baId = r.billing_account_id ? String(r.billing_account_id) : null
    const cRef =
      (baId && customerMap.has(baId) ? baId : null) ??
      projectToCustomerRef.get(projId) ??
      ensureCustomerForSubject(subj, toIso(r.created_at))
    const createdIso = toIso(r.created_at)
    const dayUtc = createdIso.slice(0, 10)
    const daily = getDaily(cRef, dayUtc)
    const inputTok = toNonNegInt(r.input_tokens)
    const cacheTok = toNonNegInt(r.cache_read_tokens)
    const outputTok = toNonNegInt(r.output_tokens)
    const billTok = toNonNegInt(r.billable_tokens)
    const passTok = toNonNegInt(r.monthly_pass_tokens_delta)
    const turns = toNonNegInt(r.turn_count)

    daily.inputTokens += inputTok
    daily.cacheReadTokens += cacheTok
    daily.outputTokens += outputTok
    daily.billableTokens += billTok
    daily.passTokens += passTok
    daily.turnCount += turns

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

  // Merge project_traffic_daily ONLY when includeTrafficFields === true
  const customerTrafficTotals = new Map<
    string,
    { trafficBytesIn: number; trafficBytesOut: number; subagentRunsCount: number }
  >()
  if (includeTrafficFields) {
    for (const tr of trafficDailyRes.rows) {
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

      const dayUtc = String(tr.day_utc)
      const daily = getDaily(cRef, dayUtc)
      daily.trafficBytesIn = (daily.trafficBytesIn ?? 0) + bytesIn
      daily.trafficBytesOut = (daily.trafficBytesOut ?? 0) + bytesOut
      daily.subagentRunsCount = (daily.subagentRunsCount ?? 0) + subRuns
    }
  }

  // Build org members + update memberCount / blockedMemberCount
  const currentPeriodKey = nowIso.slice(0, 7) // YYYY-MM
  const memberUsageKey = (baId: string, subj: string, periodKey: string) =>
    `${baId}|${subj}|${periodKey}`
  const memberUsageMap = new Map<string, { billableTokens: number; overageCredits: number }>()
  for (const mu of memberUsageRes.rows) {
    memberUsageMap.set(
      memberUsageKey(String(mu.billing_account_id), String(mu.subject), String(mu.period_key)),
      {
        billableTokens: toNonNegInt(mu.billable_tokens),
        overageCredits: toNonNegInt(mu.overage_credits_charged),
      },
    )
  }

  const members: Array<Record<string, unknown>> = []
  for (const m of membersRes.rows) {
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

  // Build plans from billing_subscriptions
  const plans: Array<Record<string, unknown>> = []
  for (const sub of subsRes.rows) {
    const baId = String(sub.billing_account_id)
    const cust = customerMap.get(baId)
    if (!cust) continue
    const planCode = String(sub.plan_id)
    const priceCredits = toNonNegInt(sub.price_credits)
    const priceFen = Math.round(priceCredits * effectiveFenPerCredit)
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

  // Build append-only idempotent financialEntries from topup_orders + credit_ledger
  const financialEntries: Array<Record<string, unknown>> = []
  const emittedEpayOutTradeNos = new Set<string>()

  for (const t of topupsRes.rows) {
    const subj = String(t.subject)
    const cRef = ensureCustomerForSubject(subj, toIso(t.created_at))
    const amountFen = toNonNegInt(t.amount_fen)
    const amountCredits = toNonNegInt(t.amount_credits)
    emittedEpayOutTradeNos.add(String(t.out_trade_no))
    financialEntries.push({
      entryId: `topup_order:${String(t.id)}`,
      entryKind: 'topup_cash',
      fundingSource: 'external_cash',
      livemode: true,
      isSimulated: false,
      paymentChannel: 'epay',
      amountFen,
      creditsDelta: amountCredits,
      paidCreditsDelta: amountCredits,
      grantCreditsDelta: 0,
      currency,
      customerRef: cRef,
      description: '在线充值',
      occurredAt: toIso(t.paid_at ?? t.created_at),
    })
  }

  for (const l of ledgerRes.rows) {
    const id = String(l.id)
    const subj = String(l.subject)
    const cRef = ensureCustomerForSubject(subj, toIso(l.created_at))
    const lType = String(l.type)
    const amt = toNonNegInt(l.amount_credits)
    const amtFen = Math.round(amt * effectiveFenPerCredit)
    const key = String(l.idempotency_key ?? '')
    const meta = (l.metadata && typeof l.metadata === 'object'
      ? (l.metadata as Record<string, unknown>)
      : null) as Record<string, unknown> | null
    const fifoDelta = fifoBySubject.get(subj)?.deltasById.get(id) ?? {
      paidCreditsDelta: 0,
      grantCreditsDelta: 0,
    }
    const occurredAt = toIso(l.created_at)
    const externalOrderId = l.project_id ? String(l.project_id) : null
    const planCode = typeof meta?.planId === 'string' && meta.planId.trim() ? meta.planId.trim() : null
    const actorMemberRef =
      typeof meta?.actorSubject === 'string' && meta.actorSubject.trim()
        ? meta.actorSubject.trim()
        : null
    const description = String(l.reason || '').slice(0, 300)

    if (lType === 'topup') {
      // Skip epay topup ledger rows already represented by topup_orders above (prevent double-counting!)
      if (key.startsWith('epay:')) continue
      const simulated = isSimulatedLedgerKey(key, meta) || config.allowDevSimulatedPayment
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: simulated ? 'topup_simulated' : 'topup_cash',
        fundingSource: simulated ? 'simulated' : 'external_cash',
        livemode: !simulated,
        isSimulated: simulated,
        paymentChannel: simulated ? 'simulated' : 'unknown',
        amountFen: amtFen,
        creditsDelta: amt,
        paidCreditsDelta: simulated ? 0 : amt,
        grantCreditsDelta: simulated ? amt : 0,
        currency,
        customerRef: cRef,
        ...(actorMemberRef ? { actorMemberRef } : {}),
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'grant') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'grant_credit',
        fundingSource: 'grant',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'grant',
        amountFen: amtFen,
        creditsDelta: amt,
        paidCreditsDelta: 0,
        grantCreditsDelta: amt,
        currency,
        customerRef: cRef,
        description,
        occurredAt,
      })
    } else if (lType === 'subscription') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'plan_purchase',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: -amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(actorMemberRef ? { actorMemberRef } : {}),
        ...(planCode ? { planCode } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'charge') {
      const isOverage = key.startsWith('usage:') || Boolean(meta?.overageUnits)
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: isOverage ? 'overage_charge' : 'usage_charge',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: -amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(actorMemberRef ? { actorMemberRef } : {}),
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'settle') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'outcome_settled',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: 0,
        paidCreditsDelta: 0,
        grantCreditsDelta: 0,
        currency,
        customerRef: cRef,
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'hold') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'hold',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: -amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    } else if (lType === 'release') {
      financialEntries.push({
        entryId: `ledger:${id}`,
        entryKind: 'release',
        fundingSource: 'wallet_debit',
        livemode: true,
        isSimulated: false,
        paymentChannel: 'wallet',
        amountFen: amtFen,
        creditsDelta: amt,
        paidCreditsDelta: fifoDelta.paidCreditsDelta,
        grantCreditsDelta: fifoDelta.grantCreditsDelta,
        currency,
        customerRef: cRef,
        ...(externalOrderId ? { externalOrderId } : {}),
        description,
        occurredAt,
      })
    }
  }

  // Finalize strict customers array with exact FIFO paid vs grant splits
  const customers: Array<Record<string, unknown>> = []
  for (const cust of customerMap.values()) {
    const creditAcc = creditAccountBySubject.get(cust.walletSubject)
    const fifo = fifoBySubject.get(cust.walletSubject)?.split ?? {
      paidCreditsBalance: 0,
      grantCreditsBalance: 0,
    }
    const trafficTotals = includeTrafficFields
      ? (customerTrafficTotals.get(cust.customerRef) ?? {
          trafficBytesIn: 0,
          trafficBytesOut: 0,
          subagentRunsCount: 0,
        })
      : null
    customers.push({
      customerRef: cust.customerRef,
      accountType: cust.accountType,
      authKind: cust.authKind,
      displayLabel: cust.displayLabel,
      ...(cust.ownerRef ? { ownerRef: cust.ownerRef } : {}),
      status: 'active',
      quotaStatus: cust.quotaStatus,
      currency,
      isTest: false,
      paidCreditsBalance: fifo.paidCreditsBalance,
      grantCreditsBalance: fifo.grantCreditsBalance,
      heldCredits: creditAcc?.heldCredits ?? 0,
      effectiveFenPerCredit,
      memberCount: Math.max(1, cust.memberCount),
      blockedMemberCount: cust.blockedMemberCount,
      orderCount: cust.orderCount,
      deliveredOrderCount: cust.deliveredOrderCount,
      completedOrderCount: cust.completedOrderCount,
      cancelledOrderCount: cust.cancelledOrderCount,
      totalBillableTokens: cust.totalBillableTokens,
      totalInputTokens: cust.totalInputTokens,
      totalCacheReadTokens: cust.totalCacheReadTokens,
      totalOutputTokens: cust.totalOutputTokens,
      totalTurnCount: cust.totalTurnCount,
      ...(trafficTotals
        ? {
            totalTrafficBytesIn: trafficTotals.trafficBytesIn,
            totalTrafficBytesOut: trafficTotals.trafficBytesOut,
            totalSubagentRunsCount: trafficTotals.subagentRunsCount,
          }
        : {}),
      firstSeenAt: cust.firstSeenAt,
      ...(cust.lastActiveAt ? { lastActiveAt: cust.lastActiveAt } : {}),
      sourceUpdatedAt: cust.sourceUpdatedAt,
    })
  }

  const dailyActivity = Array.from(dailyMap.values()).sort((a, b) =>
    a.dayUtc === b.dayUtc
      ? a.customerRef.localeCompare(b.customerRef)
      : a.dayUtc.localeCompare(b.dayUtc),
  )

  const checksum = `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        manifest,
        customers,
        plans,
        members,
        financialEntries,
        dailyActivity,
      }),
    )
    .digest('hex')
    .slice(0, 32)}`

  return {
    appId: config.containerAppId,
    syncMode: options.syncMode ?? 'incremental',
    sourceSeq,
    sourceEpoch,
    checksum,
    pendingOutboxCount,
    manifest,
    customers,
    plans,
    members,
    financialEntries,
    dailyActivity,
  }
}

function chunkArray<T>(items: readonly T[], maxSize: number): T[][] {
  if (items.length === 0) return []
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += maxSize) {
    chunks.push(items.slice(i, i + maxSize))
  }
  return chunks
}

/**
 * Splits a full snapshot into contract-bounded batches (`customers <= 100`, `plans <= 100`,
 * `members <= 200`, `financialEntries <= 200`, `dailyActivity <= 100`), guaranteeing customers
 * are sent before/with plans, members, financialEntries, and dailyActivity.
 */
export function buildChunkedBusinessSyncBatches(
  snapshot: BusinessSyncPayload,
): Array<Record<string, unknown>> {
  const custChunks = chunkArray(snapshot.customers, 100)
  const planChunks = chunkArray(snapshot.plans, 100)
  const memberChunks = chunkArray(snapshot.members, 200)
  const finChunks = chunkArray(snapshot.financialEntries, 200)
  const dailyChunks = chunkArray(snapshot.dailyActivity, 100)

  const batches: Array<Record<string, unknown>> = []
  const baseHeader = {
    appId: snapshot.appId,
    syncMode: snapshot.syncMode,
    sourceSeq: snapshot.sourceSeq,
    sourceEpoch: snapshot.sourceEpoch,
    checksum: snapshot.checksum,
    pendingOutboxCount: snapshot.pendingOutboxCount,
  }

  // Batch 1: manifest + first chunk of customers (always sent first so customerRefs exist!)
  batches.push({
    ...baseHeader,
    ...(snapshot.manifest ? { manifest: snapshot.manifest } : {}),
    ...(custChunks[0] ? { customers: custChunks[0] } : {}),
  })

  // Any remaining customer chunks BEFORE plans/members/financials/daily
  for (let i = 1; i < custChunks.length; i += 1) {
    batches.push({ ...baseHeader, customers: custChunks[i] })
  }

  // Pack remaining entity chunks cleanly
  const maxRemaining = Math.max(
    planChunks.length,
    memberChunks.length,
    finChunks.length,
    dailyChunks.length,
  )
  if (maxRemaining === 1 && batches.length === 1) {
    // Everything fits in 1 single atomic HTTP request!
    Object.assign(batches[0]!, {
      ...(planChunks[0] ? { plans: planChunks[0] } : {}),
      ...(memberChunks[0] ? { members: memberChunks[0] } : {}),
      ...(finChunks[0] ? { financialEntries: finChunks[0] } : {}),
      ...(dailyChunks[0] ? { dailyActivity: dailyChunks[0] } : {}),
    })
    return batches
  }

  for (let i = 0; i < maxRemaining; i += 1) {
    const batch: Record<string, unknown> = { ...baseHeader }
    if (planChunks[i]) batch.plans = planChunks[i]
    if (memberChunks[i]) batch.members = memberChunks[i]
    if (finChunks[i]) batch.financialEntries = finChunks[i]
    if (dailyChunks[i]) batch.dailyActivity = dailyChunks[i]
    batches.push(batch)
  }

  return batches
}

export class StoreBusinessSyncReporter {
  private readonly pool: Pool
  private readonly config: RuntimeConfig
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private inFlight = false
  private stopped = false
  private trafficFieldsSupported: boolean | null = null
  private trafficRetryAfterMs = 0

  constructor(
    pool: Pool,
    config: RuntimeConfig,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
  ) {
    this.pool = pool
    this.config = config
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 15_000
  }

  private shouldAttemptTrafficFields(): boolean {
    if (this.trafficFieldsSupported === true) return true
    if (this.trafficFieldsSupported === false) {
      if (Date.now() >= this.trafficRetryAfterMs) {
        this.trafficFieldsSupported = null
        return true
      }
      return false
    }
    return true
  }

  isConfigured(): boolean {
    return isTelemetryConfigured(this.config)
  }

  start(): void {
    if (!this.isConfigured() || this.config.businessSyncIntervalMs <= 0 || this.timer) {
      return
    }
    this.stopped = false
    // Initial sync shortly after startup (fail-open)
    const initTimer = setTimeout(() => {
      if (!this.stopped) {
        void this.syncNow({ syncMode: 'snapshot_backfill' })
      }
    }, 3_000)
    initTimer.unref?.()

    this.timer = setInterval(() => {
      if (!this.stopped) {
        void this.syncNow({ syncMode: 'incremental' })
      }
    }, this.config.businessSyncIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
  }

  notifyMutation(): void {
    if (this.stopped || !this.isConfigured()) return
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (!this.stopped) {
        void this.syncNow({ syncMode: 'incremental' })
      }
    }, 2_000)
    this.debounceTimer.unref?.()
  }

  async syncNow(
    options: { syncMode?: 'incremental' | 'snapshot_backfill' } = {},
  ): Promise<BusinessSyncRunResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        configured: false,
        batchesSent: 0,
        sourceSeq: 0,
        counts: { customers: 0, plans: 0, members: 0, financialEntries: 0, dailyActivity: 0 },
        error: 'business_sync_not_configured',
      }
    }
    if (this.inFlight) {
      return {
        ok: true,
        configured: true,
        batchesSent: 0,
        sourceSeq: 0,
        counts: { customers: 0, plans: 0, members: 0, financialEntries: 0, dailyActivity: 0 },
      }
    }
    this.inFlight = true

    try {
      const syncMode = options.syncMode ?? 'incremental'
      let includeTrafficFields = this.shouldAttemptTrafficFields()
      let snapshot = await buildBusinessSyncSnapshot(this.pool, this.config, {
        syncMode,
        includeTrafficFields,
      })
      let batches = buildChunkedBusinessSyncBatches(snapshot)
      const endpoint = `${this.config.storeTelemetryUrl}/api/agentrouter/v1/projects/${encodeURIComponent(this.config.storeProjectId!)}/business-sync`

      let lastStatus = 200
      let lastResponse: unknown = null
      let batchesSent = 0
      let requestIdSuffix = ''

      for (let idx = 0; idx < batches.length; ) {
        const batch = batches[idx]!
        const res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.storeTelemetryToken}`,
            'AgentRouter-Request-Id': `bsync_${snapshot.sourceSeq}_${idx}${requestIdSuffix}`,
          },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
        lastStatus = res.status
        if (!res.ok) {
          if (includeTrafficFields && (res.status === 400 || res.status === 422)) {
            this.trafficFieldsSupported = false
            this.trafficRetryAfterMs = Date.now() + 3_600_000
            includeTrafficFields = false
            snapshot = await buildBusinessSyncSnapshot(this.pool, this.config, {
              syncMode,
              nextSeq: snapshot.sourceSeq,
              includeTrafficFields: false,
            })
            batches = buildChunkedBusinessSyncBatches(snapshot)
            requestIdSuffix = '_compat'
            batchesSent = 0
            idx = 0
            continue
          }

          let snippet = ''
          try {
            snippet = (await res.text()).trim()
          } catch {
            // ignore
          }
          const errMsg = sanitizeSyncError(
            `Store business-sync returned HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
            this.config.storeTelemetryToken,
          )
          await this.recordSyncState(
            snapshot.sourceSeq - 1,
            snapshot.sourceEpoch,
            snapshot.checksum,
            res.status,
            errMsg,
          )
          return {
            ok: false,
            configured: true,
            batchesSent,
            sourceSeq: snapshot.sourceSeq,
            counts: {
              customers: snapshot.customers.length,
              plans: snapshot.plans.length,
              members: snapshot.members.length,
              financialEntries: snapshot.financialEntries.length,
              dailyActivity: snapshot.dailyActivity.length,
            },
            status: res.status,
            error: errMsg,
          }
        }
        try {
          lastResponse = await res.json()
        } catch {
          lastResponse = null
        }
        batchesSent += 1
        idx += 1
      }

      if (
        includeTrafficFields &&
        lastStatus === 200 &&
        (snapshot.customers.length > 0 || snapshot.dailyActivity.length > 0)
      ) {
        this.trafficFieldsSupported = true
      }

      await this.recordSyncState(
        snapshot.sourceSeq,
        snapshot.sourceEpoch,
        snapshot.checksum,
        lastStatus,
        null,
      )

      return {
        ok: true,
        configured: true,
        batchesSent,
        sourceSeq: snapshot.sourceSeq,
        counts: {
          customers: snapshot.customers.length,
          plans: snapshot.plans.length,
          members: snapshot.members.length,
          financialEntries: snapshot.financialEntries.length,
          dailyActivity: snapshot.dailyActivity.length,
        },
        status: lastStatus,
        response: lastResponse,
      }
    } catch (err) {
      const errMsg = sanitizeSyncError(
        err instanceof Error ? err.message : String(err),
        this.config.storeTelemetryToken,
      )
      return {
        ok: false,
        configured: true,
        batchesSent: 0,
        sourceSeq: 0,
        counts: { customers: 0, plans: 0, members: 0, financialEntries: 0, dailyActivity: 0 },
        error: errMsg,
      }
    } finally {
      this.inFlight = false
    }
  }

  private async recordSyncState(
    sourceSeq: number,
    sourceEpoch: string,
    checksum: string,
    status: number,
    error: string | null,
  ): Promise<void> {
    await this.pool
      .query(
        `INSERT INTO business_sync_state (
           id, source_seq, source_epoch, last_checksum, last_synced_at, last_status, last_error, updated_at
         ) VALUES ($1, $2, $3, $4, CASE WHEN $6::text IS NULL THEN NOW() ELSE NULL END, $5, $6, NOW())
         ON CONFLICT (id) DO UPDATE
           SET source_seq = GREATEST(business_sync_state.source_seq, EXCLUDED.source_seq),
               last_checksum = EXCLUDED.last_checksum,
               last_synced_at = COALESCE(EXCLUDED.last_synced_at, business_sync_state.last_synced_at),
               last_status = EXCLUDED.last_status,
               last_error = EXCLUDED.last_error,
               updated_at = NOW()`,
        [SYNC_STATE_ROW_ID, Math.max(0, sourceSeq), sourceEpoch, checksum, status, error],
      )
      .catch(() => {})
  }
}
