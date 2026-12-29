// PlatformSharedBillingAuthority: Store Non-NewAPI Metered Provider + 15s cache
// + SPEC §1.3 4-window outage resilience + durable debit outbox.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Pool, PoolClient } from 'pg'
import {
  BillingSnapshotSchema,
  classifyLane,
  computeEffectiveWindowUsage,
  computeWalletTargetReserveCredits,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type ObjectiveMeterObservation,
} from '@agentrouter-top/container-protocol'
import type { BillingAccountRow } from '../../shared/types.ts'
import {
  buildObjectiveMetersFromUsage,
  buildSplitUsageLegs,
  computeCachedWorkerBufferPoints,
  emptyRemoteDebitResult,
  normalizeStoreQuotaPool,
  resolvePlatformWalletFields,
  sortBillingPools,
  type PrepareRemoteUsageDebitInput,
  type PrepareRemoteUsageDebitResult,
} from '../billing-authority-helpers.ts'
import {
  BillingDebitOutboxService,
  enqueueBillingDebitTx,
  type BillingOutboxDeliveryResult,
} from '../billing-debit-outbox.ts'
import { fetchMappedStoreCatalog, type MappedStoreCatalogResult } from '../store-catalog-mapper.ts'
import type { PlatformStoreClient, StoreCheckoutLinks, StoreSnapshotFreshness } from '../platform-store-client.ts'
import { StandaloneBillingAuthority } from './standalone-authority.ts'
import {
  DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY,
  runWithBoundedConcurrency,
  type BillingAuthorityContext,
  type BillingResilienceDecision,
  type RemoteSnapshotWithFreshness,
  type StandaloneBillingAuthorityOptions,
} from './types.ts'

export class PlatformSharedBillingAuthority extends StandaloneBillingAuthority {
  protected readonly storeClient: PlatformStoreClient | null
  protected readonly debitOutbox: BillingDebitOutboxService | null
  protected readonly prefetchedStore = new AsyncLocalStorage<Map<string, RemoteSnapshotWithFreshness>>()

  constructor(options: StandaloneBillingAuthorityOptions) {
    super({ ...options, mode: options.mode ?? 'platform_shared' })
    this.storeClient = options.storeClient ?? null
    this.debitOutbox = options.debitOutbox ?? null
  }

  override resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null, isGuest?: boolean): string | null {
    if (explicitStoreAccountId && /^acc_.+$/.test(explicitStoreAccountId)) return explicitStoreAccountId
    if (/^acc_.+$/.test(subject)) return subject
    if (!subject || isGuest === true || (isGuest === undefined && subject.startsWith('gst_'))) return null
    return `acc_${subject}`
  }

  override async runWithPrefetchedSubjectSnapshot<T>(subject: string, billingAccountId: string | null, fn: () => Promise<T>): Promise<T> {
    if (!this.storeClient) return fn()
    const fetched = await this.getSnapshotWithFreshness(subject, { billingAccountId })
    const map = new Map(this.prefetchedStore.getStore() ?? [])
    map.set(`${subject}::${fetched.snapshot.billingAccountId}`, fetched)
    map.set(`${subject}::`, fetched)
    return this.prefetchedStore.run(map, fn)
  }

  override async runWithPrefetchedProjectSnapshot<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    if (!this.storeClient) return fn()
    const pRes = await this.pool.query(`SELECT subject, billing_account_id FROM projects WHERE id = $1 LIMIT 1`, [projectId])
    if (!pRes.rows[0]) return fn()
    const subject = String(pRes.rows[0].subject)
    const billingAccountId = pRes.rows[0].billing_account_id ? String(pRes.rows[0].billing_account_id) : null
    return this.runWithPrefetchedSubjectSnapshot(subject, billingAccountId, fn)
  }

  override getCachedSnapshotForTx(subject: string, account: BillingAccountRow): RemoteSnapshotWithFreshness | null {
    const storeMap = this.prefetchedStore.getStore()
    const hit = storeMap?.get(`${subject}::${account.id}`) ?? storeMap?.get(`${subject}::`)
    if (hit) return hit
    // Omit isGuest (undefined) so unlinked `gst_*` guests never synthesize `acc_gst_*` cache probes.
    const storeAccountId = this.resolveStoreAccountId(subject, account.storeAccountId)
    if (!storeAccountId || !this.storeClient) return null
    const cached = this.storeClient.peekCachedSnapshot(storeAccountId)
    const storeSnap = cached?.snapshot ?? null
    const freshness: StoreSnapshotFreshness = cached?.freshness ?? {
      window: 'unavailable', ageMs: Number.POSITIVE_INFINITY, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: false, workerPolicy: 'fail_closed',
    }
    const w = resolvePlatformWalletFields(storeSnap, this.storeClient, this.allowWalletDrawConfig, account.autoPlatformOverflow !== false)
    const pools = storeSnap ? sortBillingPools((storeSnap.pools ?? []).map((p) => normalizeStoreQuotaPool(p))) : []
    const activePlan = storeSnap?.activePlan ?? null
    const fetchedMs = cached?.cachedAtMs ?? Date.now()
    const snapshot = BillingSnapshotSchema.parse({
      schemaVersion: '2.0', authorityMode: this.mode, appId: this.appId, subject, storeAccountId,
      billingAccountId: account.id, payerType: account.type, currency: 'CNY', pointsPerYuan: 100,
      wallet: { localBalancePoints: 0, platformBalancePoints: w.platformBalancePoints, effectiveTotalBalancePoints: w.effectiveTotalBalancePoints, heldPoints: 0, autoPlatformOverflow: w.autoPlatformOverflow, allowWalletDraw: w.allowWalletDraw },
      pools, activePlan,
      entitlements: { planId: activePlan?.planId ?? null, planName: activePlan?.planLabel ?? null, isOperator: false, values: {}, sources: {}, upgradePathByFeature: {} },
      syncMeta: { fetchedAt: storeSnap?.fetchedAt ?? new Date(fetchedMs).toISOString(), staleAfterAt: new Date(fetchedMs + this.storeClient.snapshotCacheTtlMs).toISOString(), degraded: freshness.degraded, authoritativeSource: freshness.authoritativeSource },
    })
    return { snapshot, freshness, storeAccountId }
  }

  override async hydrateSnapshotsForPairs(
    pairs: ReadonlyArray<{ subject: string; billingAccountId?: string | null }>,
    queryable: Pool | PoolClient = this.pool,
    concurrency: number = DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY,
  ): Promise<Map<string, BillingSnapshot>> {
    const out = new Map<string, BillingSnapshot>()
    if (!this.storeClient || pairs.length === 0) return out
    const uniqueEntries: Array<{ key: string; subject: string; billingAccountId: string | null }> = []
    const seen = new Set<string>()
    for (const pair of pairs) {
      const billingAccountId = pair.billingAccountId ?? null
      const key = `${pair.subject}::${billingAccountId ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      uniqueEntries.push({ key, subject: pair.subject, billingAccountId })
    }
    await runWithBoundedConcurrency(uniqueEntries, concurrency, async (entry) => {
      try {
        const res = await this.getSnapshotWithFreshness(entry.subject, {
          billingAccountId: entry.billingAccountId,
          queryable,
        })
        out.set(entry.key, res.snapshot)
      } catch { /* non-fatal enrichment fallback */ }
    })
    return out
  }

  override isWalletDrawAllowed(): boolean { return typeof this.storeClient?.isWalletDrawAllowed === "function" ? this.storeClient.isWalletDrawAllowed() : this.allowWalletDrawConfig }
  override getCheckoutLinks(input?: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null; allowWalletDraw?: boolean }): StoreCheckoutLinks | null { return this.storeClient ? this.storeClient.buildPublicCheckoutLinks(input) : null }
  override getLiveStoreCatalog(input: { subject?: string | null; isGuest?: boolean; returnUrl?: string | null; creditsPerYuan?: number; bypassCache?: boolean } = {}): Promise<MappedStoreCatalogResult | null> {
    return fetchMappedStoreCatalog(this.storeClient, { storeAccountId: input.subject ? this.resolveStoreAccountId(input.subject, null, input.isGuest) : null, returnUrl: input.returnUrl, creditsPerYuan: input.creditsPerYuan, bypassCache: input.bypassCache })
  }

  override invalidateStoreAccountCache(account: string): void { this.storeClient?.invalidateAccount(account) }

  protected async enqueueStoreUsageDebitTx(
    client: PoolClient,
    input: PrepareRemoteUsageDebitInput,
    leg: { suffix: string; lane: string; isGatedLane: boolean },
    storeAccountId: string,
    meters: ObjectiveMeterObservation[],
    protectedFloorPoints: number,
    localCoveredPoints?: number,
  ): Promise<string> {
    const idemKey = `usage:${input.projectId}:${input.idempotencyKey}${leg.suffix}`
    const enq = await enqueueBillingDebitTx(client, {
      idempotencyKey: idemKey, appId: this.appId, subject: input.subject, storeAccountId,
      billingAccountId: input.billingAccount.id, projectId: input.projectId, lane: leg.lane,
      payload: {
        idempotencyKey: idemKey, account: storeAccountId, projectId: input.projectId, lane: leg.lane,
        occurredAt: input.occurredAt, allowProtectedFloorDraw: !leg.isGatedLane, protectedFloorPoints,
        ...(localCoveredPoints !== undefined ? { localCoveredPoints } : {}), meters,
      },
    })
    return enq.id
  }

  override async getSnapshotWithFreshness(subject: string, ctx: BillingAuthorityContext = {}): Promise<RemoteSnapshotWithFreshness> {
    if (ctx.queryable && ctx.queryable !== this.pool && !ctx.bypassCache) {
      const prefetched = this.prefetchedStore.getStore()
      const hit = prefetched?.get(`${subject}::${ctx.billingAccountId ?? ''}`) ?? prefetched?.get(`${subject}::`)
      if (hit) return hit
    }
    const queryable = ctx.queryable ?? this.pool
    const local = await this.readLocalLedgerState(subject, ctx)
    const effectiveIsGuest = await this.resolveEffectiveIsGuest(queryable, subject, ctx.isGuest)
    const storeAccountId = this.resolveStoreAccountId(subject, local.storeAccountId, effectiveIsGuest)
    const lookup = storeAccountId && this.storeClient ? await this.storeClient.getAccountSnapshot(storeAccountId, { bypassCache: ctx.bypassCache }) : null
    const storeSnap = lookup?.snapshot ?? null
    const freshness: StoreSnapshotFreshness = lookup?.freshness ?? {
      window: 'unavailable', ageMs: Number.POSITIVE_INFINITY, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: false, workerPolicy: 'fail_closed',
    }
    const w = resolvePlatformWalletFields(storeSnap, this.storeClient, this.allowWalletDrawConfig, true)
    const pools = storeSnap ? sortBillingPools((storeSnap.pools ?? []).map((p) => normalizeStoreQuotaPool(p))) : []
    const activePlan = storeSnap?.activePlan ?? null
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: effectiveIsGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable,
      activePlanOverride: activePlan ? { planId: activePlan.planId, planLabel: activePlan.planLabel, tierOrder: activePlan.tierOrder, entitlementsSnapshot: activePlan.entitlementsSnapshot } : null,
    })
    const fetchedMs = lookup?.cachedAtMs ?? Date.now()
    const snapshot = this.buildNormalizedSnapshot({
      authorityMode: 'platform_shared', appId: local.appId, subject, storeAccountId, billingAccountId: local.billingAccountId, payerType: local.payerType,
      localBalancePoints: 0, platformBalancePoints: w.platformBalancePoints, effectiveTotalBalancePoints: w.effectiveTotalBalancePoints, heldPoints: 0, autoPlatformOverflow: w.autoPlatformOverflow, allowWalletDraw: w.allowWalletDraw,
      pools, activePlan, entitlements, fetchedAt: storeSnap?.fetchedAt ?? new Date(fetchedMs).toISOString(),
      staleAfterAt: new Date(fetchedMs + (this.storeClient?.snapshotCacheTtlMs ?? 15_000)).toISOString(),
      degraded: freshness.degraded, authoritativeSource: freshness.authoritativeSource,
    })
    return { snapshot, freshness, storeAccountId }
  }

  override evaluateResilienceForLane(input: { snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; lane: string; lanePolicy: LaneQuotaPolicy; activeLeasedCredits?: number }): BillingResilienceDecision {
    const f = input.freshness
    if (!f || f.window === 'live') return { allowed: true, degraded: false, window: 'live', reason: 'store_live', workerQuotaState: 'available' }
    const isGated = input.lanePolicy.enabled && classifyLane(input.lane, input.lanePolicy) === 'gated'
    if (f.window === 'unavailable') return { allowed: false, degraded: true, window: 'unavailable', reason: 'billing_authority_unavailable', workerQuotaState: 'exhausted' }
    if (f.window === 'frontdesk_only_stale') {
      return isGated
        ? { allowed: false, degraded: true, window: 'frontdesk_only_stale', reason: 'billing_authority_unavailable', workerQuotaState: 'reserve_only' }
        : { allowed: true, degraded: true, window: 'frontdesk_only_stale', reason: 'store_degraded_frontdesk_floor', workerQuotaState: 'reserve_only' }
    }
    if (!isGated) return { allowed: true, degraded: true, window: 'degraded_grace', reason: 'store_degraded_grace_frontdesk', workerQuotaState: 'available' }
    const buffer = computeCachedWorkerBufferPoints(input.snapshot, input.lanePolicy, input.activeLeasedCredits ?? 0)
    return buffer >= Math.max(0, 2 * input.lanePolicy.workerLeaseCredits)
      ? { allowed: true, degraded: true, window: 'degraded_grace', reason: 'store_degraded_grace_buffer_ok', workerQuotaState: 'available' }
      : { allowed: false, degraded: true, window: 'degraded_grace', reason: 'billing_authority_unavailable', workerQuotaState: 'reserve_only' }
  }

  override async prepareRemoteUsageDebitTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult> {
    const effectiveIsGuest = await this.resolveEffectiveIsGuest(client, input.subject)
    const storeAccountId = this.resolveStoreAccountId(input.subject, input.billingAccount.storeAccountId, effectiveIsGuest)
    if (!storeAccountId) return emptyRemoteDebitResult('platform_shared', true, buildObjectiveMetersFromUsage({ ...input, emitTierMeters: this.storeTierMetersEnabled }))
    const allMeters: ObjectiveMeterObservation[] = []
    const outboxIds: string[] = []
    let storeQueuedCredits = 0
    const cachedSnap = this.storeClient?.peekCachedSnapshot(storeAccountId)?.snapshot ?? null
    const cachedBal = typeof this.storeClient?.isWalletDrawAllowed === "function" && !this.storeClient.isWalletDrawAllowed(cachedSnap?.wallet) ? 0 : (cachedSnap?.wallet.balancePoints ?? 0)
    const floor = computeWalletTargetReserveCredits(Math.max(0, Math.floor(cachedBal)), input.billingAccount.type, input.lanePolicy)
    for (const leg of buildSplitUsageLegs(input)) {
      const meters = buildObjectiveMetersFromUsage({
        lane: leg.lane, deltaInput: leg.deltaInput, deltaCacheRead: leg.deltaCacheRead, deltaOutput: leg.deltaOutput,
        deltaBillableTokens: leg.deltaBillableTokens, effectiveModel: input.effectiveModel,
        byTier: leg.byTier, modelTierOverrides: input.modelTierOverrides, emitTierMeters: this.storeTierMetersEnabled, metadata: input.metadata,
      })
      if (meters.length === 0) continue
      allMeters.push(...meters)
      outboxIds.push(await this.enqueueStoreUsageDebitTx(client, input, leg, storeAccountId, meters, floor))
      storeQueuedCredits += leg.dueCredits
    }
    return { ...emptyRemoteDebitResult('platform_shared', true, allMeters, outboxIds), storeQueuedCredits }
  }

  override async settleRemoteWorkerArrears(input: { projectId: string; subject: string; billingAccountId: string; storeAccountId?: string | null; arrearsCredits: number; lanePolicy: LaneQuotaPolicy; snapshot: BillingSnapshot }): Promise<{ settledPoints: number; receiptId: string | null }> {
    const owed = Math.max(0, Math.floor(input.arrearsCredits))
    if (owed <= 0 || !this.storeClient || (this.mode === 'hybrid' && input.snapshot.wallet.autoPlatformOverflow === false)) return { settledPoints: 0, receiptId: null }
    const storeAccountId = input.storeAccountId ?? input.snapshot.storeAccountId ?? this.resolveStoreAccountId(input.subject)
    if (!storeAccountId) return { settledPoints: 0, receiptId: null }
    let storePoolWorkerPoints = 0
    for (const pool of input.snapshot.pools) {
      if (pool.sourceAuthority !== 'platform_store' || pool.unit !== 'points' || pool.remainingAmount <= 0 || pool.workerFrozenReason) continue
      let avail = pool.remainingAmount
      const win = computeEffectiveWindowUsage(pool)
      if (win.enabled && win.windowRemainingPoints !== null) avail = Math.min(avail, win.windowRemainingPoints)
      if (pool.workerPoolCapAmount !== null && pool.workerPoolCapAmount !== undefined) avail = Math.min(avail, Math.max(0, pool.workerPoolCapAmount - pool.workerPoolUsedAmount))
      if (pool.dailyAppCapPoints !== null && pool.dailyAppCapPoints !== undefined) avail = Math.min(avail, Math.max(0, pool.dailyAppCapPoints - pool.dailyAppUsedPoints))
      storePoolWorkerPoints += Math.max(0, avail)
    }
    const allowWallet = input.snapshot.wallet.allowWalletDraw !== false && input.snapshot.wallet.autoPlatformOverflow !== false
    const storeBal = allowWallet ? Math.max(0, Math.floor(input.snapshot.wallet.platformBalancePoints)) : 0
    const protectedFloorPoints = computeWalletTargetReserveCredits(storeBal, input.snapshot.payerType, input.lanePolicy)
    const storeWalletSpendable = input.lanePolicy.enabled ? Math.max(0, storeBal - protectedFloorPoints) : storeBal
    const settleTarget = Math.min(owed, storePoolWorkerPoints + storeWalletSpendable)
    if (settleTarget <= 0) return { settledPoints: 0, receiptId: null }
    try {
      const receipt = await this.storeClient.debitUsage({
        idempotencyKey: `arrears:${input.projectId}:${owed}`, account: storeAccountId, projectId: input.projectId, lane: 'worker',
        occurredAt: new Date().toISOString(), allowProtectedFloorDraw: false, protectedFloorPoints,
        meters: [{ meterKey: 'worker_arrears_settlement', quantity: settleTarget, breakdown: { projectId: input.projectId, arrearsCredits: owed } }],
      })
      return { settledPoints: Math.min(owed, Math.max(0, Math.floor(Number(receipt.chargedPoints ?? 0)))), receiptId: receipt.receiptId ?? null }
    } catch { return { settledPoints: 0, receiptId: null } }
  }

  override async settleRemoteUsageDebitPostTx(outboxIds: string | readonly string[] | null): Promise<BillingOutboxDeliveryResult | null> {
    if (!outboxIds || !this.debitOutbox) return null
    const list = typeof outboxIds === 'string' ? [outboxIds] : [...outboxIds]
    if (list.length === 0) return null
    let last: BillingOutboxDeliveryResult | null = null
    let totalCharged = 0, totalArrears = 0, anySent = false
    for (const id of list) {
      const res = await this.debitOutbox.deliverById(id)
      last = res
      if (res.outcome === 'sent' && res.receipt) {
        anySent = true
        totalCharged += Number(res.receipt.chargedPoints ?? 0)
        totalArrears += Number(res.receipt.unsettledWorkerArrearsPoints ?? 0)
      }
    }
    return list.length > 1 && anySent && last?.receipt
      ? { ...last, receipt: { ...last.receipt, chargedPoints: totalCharged, unsettledWorkerArrearsPoints: totalArrears } }
      : last
  }
}
