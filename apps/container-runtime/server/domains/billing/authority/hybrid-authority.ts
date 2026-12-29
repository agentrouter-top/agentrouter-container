// HybridBillingAuthority: Local app pools & wallet burn FIRST, with seamless overflow
// to Store universal plans & wallet via the durable billing debit outbox.
import type { PoolClient } from 'pg'
import {
  classifyLane,
  computeTotalPoolWorkerAllowance,
  computeWalletTargetReserveCredits,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type ObjectiveMeterObservation,
} from '@agentrouter-top/container-protocol'
import {
  applyLocalPointsLegTx,
  buildObjectiveMetersFromUsage,
  buildSplitUsageLegs,
  mapSubscriptionRowToQuotaPool,
  normalizeStoreQuotaPool,
  rankActivePlan,
  sortBillingPools,
  type PrepareRemoteUsageDebitInput,
  type PrepareRemoteUsageDebitResult,
} from '../billing-authority-helpers.ts'
import type { StoreSnapshotFreshness } from '../platform-store-client.ts'
import { PlatformSharedBillingAuthority } from './platform-shared-authority.ts'
import type {
  BillingAuthorityContext,
  BillingResilienceDecision,
  RemoteSnapshotWithFreshness,
  StandaloneBillingAuthorityOptions,
} from './types.ts'

export class HybridBillingAuthority extends PlatformSharedBillingAuthority {
  private readonly autoLinkOidcSubjects: boolean

  constructor(options: StandaloneBillingAuthorityOptions) {
    super({ ...options, mode: 'hybrid' })
    this.autoLinkOidcSubjects = Boolean(options.autoLinkOidcSubjects)
  }

  override resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null, isGuest?: boolean): string | null {
    if (explicitStoreAccountId && /^acc_.+$/.test(explicitStoreAccountId)) return explicitStoreAccountId
    if (/^acc_.+$/.test(subject)) return subject
    if (!this.autoLinkOidcSubjects || !subject || subject.startsWith('loc_')) return null
    if (isGuest === true || (isGuest === undefined && subject.startsWith('gst_'))) return null
    return `acc_${subject}`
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
    const freshness = lookup?.freshness ?? null
    const storeWalletDrawAllowed = typeof this.storeClient?.isWalletDrawAllowed === "function" ? this.storeClient.isWalletDrawAllowed(storeSnap?.wallet) : (this.allowWalletDrawConfig && storeSnap?.wallet?.allowWalletDraw !== false && storeSnap?.wallet?.autoPlatformOverflow !== false)
    const effectiveAutoOverflow = local.autoPlatformOverflow && storeWalletDrawAllowed
    const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
    const storePools = storeSnap ? (storeSnap.pools ?? []).map((p) => normalizeStoreQuotaPool(p)) : []
    const localIds = new Set(local.pools.map((p) => p.poolId))
    const mergedPools = sortBillingPools([...local.pools, ...storePools.filter((p) => !localIds.has(p.poolId))])
    const remotePlan = storeSnap?.activePlan ?? null
    const activePlan = remotePlan && (!local.activePlan || rankActivePlan(remotePlan) > rankActivePlan(local.activePlan)) ? remotePlan : local.activePlan
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: effectiveIsGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable,
      activePlanOverride: activePlan
        ? { planId: activePlan.planId, planLabel: activePlan.planLabel, tierOrder: activePlan.tierOrder, entitlementsSnapshot: activePlan.entitlementsSnapshot }
        : null,
    })
    const fetchedMs = lookup?.cachedAtMs ?? Date.now()
    const snapshot = this.buildNormalizedSnapshot({
      authorityMode: 'hybrid', appId: local.appId, subject, storeAccountId, billingAccountId: local.billingAccountId, payerType: local.payerType,
      localBalancePoints: local.localBalancePoints, platformBalancePoints,
      effectiveTotalBalancePoints: !this.allowWalletDrawConfig ? 0 : local.localBalancePoints + (effectiveAutoOverflow ? platformBalancePoints : 0),
      heldPoints: local.heldPoints, autoPlatformOverflow: effectiveAutoOverflow, allowWalletDraw: this.allowWalletDrawConfig && storeWalletDrawAllowed, pools: mergedPools, activePlan, entitlements,
      fetchedAt: storeSnap?.fetchedAt ?? new Date(fetchedMs).toISOString(),
      staleAfterAt: new Date(fetchedMs + (this.storeClient?.snapshotCacheTtlMs ?? 15_000)).toISOString(),
      degraded: Boolean(freshness?.degraded), authoritativeSource: !freshness ? 'local_pg' : freshness.degraded ? 'store_cache_stale' : 'hybrid_merged',
    })
    return { snapshot, freshness, storeAccountId }
  }

  override evaluateResilienceForLane(input: { snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; lane: string; lanePolicy: LaneQuotaPolicy; activeLeasedCredits?: number }): BillingResilienceDecision {
    if (!input.freshness || input.freshness.window === 'live') {
      return { allowed: true, degraded: false, window: input.freshness ? 'live' : 'local', reason: input.freshness ? 'hybrid_merged' : 'local_pg', workerQuotaState: 'available' }
    }
    if (input.snapshot.wallet.autoPlatformOverflow === false) {
      return { allowed: true, degraded: false, window: 'local', reason: 'hybrid_local_only', workerQuotaState: 'available' }
    }
    const isGated = input.lanePolicy.enabled && classifyLane(input.lane, input.lanePolicy) === 'gated'
    const localPools = input.snapshot.pools.filter((p) => p.sourceAuthority === 'local')
    const localFloor = computeWalletTargetReserveCredits(input.snapshot.wallet.localBalancePoints, input.snapshot.payerType, input.lanePolicy)
    let localOk: boolean
    if (isGated) {
      const localAllow = computeTotalPoolWorkerAllowance(localPools, input.lanePolicy)
      const localNet = Math.max(0, localAllow.totalPoolWorkerPoints + Math.max(0, input.snapshot.wallet.localBalancePoints - localFloor) - Math.max(0, input.activeLeasedCredits ?? 0))
      localOk = localAllow.totalPoolWorkerTokens > 0 || localNet >= Math.max(1, input.lanePolicy.workerLeaseCredits)
    } else {
      localOk = localPools.some((p) => p.remainingAmount > 0) || input.snapshot.wallet.localBalancePoints > 0
    }
    if (localOk) {
      return { allowed: true, degraded: true, window: input.freshness.window, reason: 'hybrid_local_covered', workerQuotaState: 'available' }
    }
    return super.evaluateResilienceForLane(input)
  }

  override async prepareRemoteUsageDebitTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult> {
    const now = new Date()
    const effectiveIsGuest = await this.resolveEffectiveIsGuest(client, input.subject)
    const storeAccountId = this.resolveStoreAccountId(input.subject, input.billingAccount.storeAccountId, effectiveIsGuest)
    const canOverflow = Boolean(storeAccountId && this.storeClient && input.billingAccount.autoPlatformOverflow !== false)
    const subRes = await client.query(`SELECT * FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() ORDER BY period_end ASC, created_at ASC FOR UPDATE`, [input.billingAccount.id])
    const rowByPoolId = new Map<string, Record<string, unknown>>()
    const localPools = subRes.rows.map((r) => { const p = mapSubscriptionRowToQuotaPool(r, this.appId, this.catalogById, now).pool; rowByPoolId.set(p.poolId, r); return p }).filter((p) => p.unit === 'points')
    const walletRes = await client.query(`SELECT balance_credits FROM credit_accounts WHERE subject = $1 FOR UPDATE`, [input.walletSubject])
    let localBal = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0)) : 0
    const cachedPlatformBal = canOverflow && storeAccountId ? Math.max(0, Math.floor(this.storeClient!.peekCachedSnapshot(storeAccountId)?.snapshot.wallet.balancePoints ?? 0)) : 0
    const allMeters: ObjectiveMeterObservation[] = []
    const outboxIds: string[] = []
    let localPointsPoolDebited = 0, localWalletCharged = 0, localProtectedCharged = 0, localGatedCharged = 0, localWorkerArrearsDelta = 0, storeQueuedCredits = 0
    let localLedgerEntryId: string | null = null

    for (const leg of buildSplitUsageLegs(input)) {
      const legMeters = buildObjectiveMetersFromUsage({
        lane: leg.lane, deltaInput: leg.deltaInput, deltaCacheRead: leg.deltaCacheRead, deltaOutput: leg.deltaOutput,
        deltaBillableTokens: leg.deltaBillableTokens, effectiveModel: input.effectiveModel,
        byTier: leg.byTier, modelTierOverrides: input.modelTierOverrides, emitTierMeters: this.storeTierMetersEnabled, metadata: input.metadata,
      })
      allMeters.push(...legMeters)
      const res = await applyLocalPointsLegTx(client, {
        leg, localPools, rowByPoolId, now, localBal, platformBal: cachedPlatformBal, canOverflow, billingAccountType: input.billingAccount.type,
        lanePolicy: input.lanePolicy, projectId: input.projectId, idempotencyKey: input.idempotencyKey,
        walletReason: `Hybrid local wallet deduction (${input.projectId})`, chargeLocalWalletTx: input.chargeLocalWalletTx,
      })
      localBal = res.localBalAfter
      localLedgerEntryId = res.ledgerEntryId ?? localLedgerEntryId
      localPointsPoolDebited += res.poolDebited
      localWalletCharged += res.walletCharged
      if (leg.isGatedLane) localGatedCharged += res.walletCharged
      else localProtectedCharged += res.walletCharged
      const legLocalCovered = res.poolDebited + res.walletCharged
      const legRemainder = Math.max(0, leg.dueCredits - legLocalCovered)
      const needsOverflow = canOverflow && legMeters.length > 0 && (legRemainder > 0 || (!input.hasLocalPricing && legLocalCovered === 0 && (input.localPassAbsorbed ?? 0) === 0))
      if (needsOverflow && storeAccountId) {
        outboxIds.push(await this.enqueueStoreUsageDebitTx(client, input, leg, storeAccountId, legMeters, Math.max(0, res.protectedFloorPoints - localBal), legLocalCovered))
        storeQueuedCredits += legRemainder
      } else if (legRemainder > 0 && leg.isGatedLane) {
        localWorkerArrearsDelta += legRemainder
      }
    }
    return {
      handled: true, authorityMode: 'hybrid', objectiveMeters: allMeters, outboxId: outboxIds[0] ?? null, outboxIds,
      storeQueuedCredits, localPointsPoolDebited, localWalletCharged, localProtectedCharged, localGatedCharged,
      localWorkerArrearsDelta, localWalletBalanceAfter: localBal, localLedgerEntryId,
    }
  }
}
