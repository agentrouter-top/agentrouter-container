// Full Store business-sync snapshot builder and contract-bounded batch chunker.
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type { RuntimeConfig } from '../../config.ts'
import { aggregateBusinessSyncEntities } from './activity-aggregator.ts'
import { computeFifoBySubject } from './fifo-lots.ts'
import {
  buildBusinessSyncFinancialEntries,
  buildBusinessSyncManifest,
} from './manifest-and-financials.ts'
import { fetchBusinessSyncQueryData } from './queries.ts'
import {
  toIso,
  toNonNegInt,
  type BusinessSyncPayload,
  type CustomerAccumulator,
} from './types.ts'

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
  const billingEnabled = config.container.primitives.some(
    (p) => p.id === 'billing_credits' && p.enabled,
  )

  const data = await fetchBusinessSyncQueryData(pool, includeTrafficFields)
  const prevSeq = toNonNegInt(data.stateRows[0]?.source_seq ?? 0)
  const sourceSeq = options.nextSeq ?? prevSeq + 1
  const sourceEpoch =
    typeof data.stateRows[0]?.source_epoch === 'string' && data.stateRows[0].source_epoch
      ? String(data.stateRows[0].source_epoch)
      : `${config.containerAppId}:v1`
  const pendingOutboxCount = toNonNegInt(data.outboxRows[0]?.cnt ?? 0)

  const manifest = buildBusinessSyncManifest(config, {
    nowIso,
    currency,
    effectiveFenPerCredit,
    billingEnabled,
  })

  const customerAccountBySubject = new Map<
    string,
    { username: string; displayName: string; createdAt: string }
  >()
  for (const row of data.customerAccountsRows) {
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
  for (const row of data.creditAccountsRows) {
    creditAccountBySubject.set(String(row.subject), {
      balanceCredits: toNonNegInt(row.balance_credits),
      heldCredits: toNonNegInt(row.held_credits),
      updatedAt: toIso(row.updated_at),
    })
  }

  const fifoBySubject = computeFifoBySubject(creditAccountBySubject, data.ledgerRows)

  const walletToCustomerRef = new Map<string, string>()
  const ownerPersonalRef = new Map<string, string>()
  const customerMap = new Map<string, CustomerAccumulator>()

  for (const ba of data.billingAccountsRows) {
    const id = String(ba.id)
    const accountType = String(ba.type) === 'organization' ? 'organization' : 'personal'
    const ownerSubj = String(ba.owner_subject)
    const walletSubj = String(ba.wallet_subject)
    walletToCustomerRef.set(walletSubj, id)
    if (accountType === 'personal') ownerPersonalRef.set(ownerSubj, id)

    const reg = customerAccountBySubject.get(ownerSubj)
    const authKind =
      accountType === 'organization'
        ? 'organization'
        : reg
          ? 'registered'
          : ownerSubj.startsWith('gst_')
            ? 'guest'
            : 'local'
    const displayLabel = String(ba.name || '').trim() || reg?.displayName || ownerSubj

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

  for (const subj of customerAccountBySubject.keys()) ensureCustomerForSubject(subj)
  for (const subj of creditAccountBySubject.keys()) ensureCustomerForSubject(subj)

  const { dailyActivity, customerTrafficTotals, members, plans } = aggregateBusinessSyncEntities({
    data,
    customerMap,
    customerAccountBySubject,
    ensureCustomerForSubject,
    includeTrafficFields,
    effectiveFenPerCredit,
    currency,
    nowIso,
  })

  const financialEntries = buildBusinessSyncFinancialEntries({
    topupsRows: data.topupsRows,
    ledgerRows: data.ledgerRows,
    fifoBySubject,
    ensureCustomerForSubject,
    effectiveFenPerCredit,
    currency,
    allowDevSimulatedPayment: config.allowDevSimulatedPayment,
  })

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
    dailyActivity: dailyActivity as unknown as Array<Record<string, unknown>>,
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

  batches.push({
    ...baseHeader,
    ...(snapshot.manifest ? { manifest: snapshot.manifest } : {}),
    ...(custChunks[0] ? { customers: custChunks[0] } : {}),
  })

  for (let i = 1; i < custChunks.length; i += 1) {
    batches.push({ ...baseHeader, customers: custChunks[i] })
  }

  const maxRemaining = Math.max(
    planChunks.length,
    memberChunks.length,
    finChunks.length,
    dailyChunks.length,
  )
  if (maxRemaining === 1 && batches.length === 1) {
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
