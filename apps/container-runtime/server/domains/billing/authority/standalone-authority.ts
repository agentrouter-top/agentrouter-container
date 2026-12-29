// StandaloneBillingAuthority: 100% local PG/PGlite ledger (ZERO network calls — default mode).
import type { Pool, PoolClient } from 'pg'
import {
  classifyLane,
  computeWalletTargetReserveCredits,
  evaluateWaterfallDeduction,
  type BillingAuthorityMode,
  type BillingQuotaPool,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type PlanCatalogEntry,
  type Soft5hPaceAdvisoryConfig,
  type UsageQuotaPolicy,
  type WaterfallDeductionResult,
} from '@agentrouter-top/container-protocol'
import { toIso, toIsoOrNull } from '../../shared/mappers.ts'
import { personalBillingAccountIdFor, type BillingAccountRow } from '../../shared/types.ts'
import {
  applyLocalPointsLegTx,
  buildObjectiveMetersFromUsage,
  buildSplitUsageLegs,
  emptyRemoteDebitResult,
  mapSubscriptionRowToQuotaPool,
  persistLocalPoolDebitTx,
  rankActivePlan,
  sortBillingPools,
  type PrepareRemoteUsageDebitInput,
  type PrepareRemoteUsageDebitResult,
} from '../billing-authority-helpers.ts'
import type { BillingOutboxDeliveryResult } from '../billing-debit-outbox.ts'
import type { EntitlementsService } from '../entitlements-service.ts'
import { resolveEffectiveLaneQuotaPolicy, type LaneQuotaPolicyOverride } from '../lane-quota-policy.ts'
import { parseStoreTierMetersEnabledEnv } from '../model-tier-metering.ts'
import type { StoreCheckoutLinks, StoreSnapshotFreshness } from '../platform-store-client.ts'
import type { MappedStoreCatalogResult } from '../store-catalog-mapper.ts'
import { loadSoft5hPaceConfig } from '../soft-5h-pace.ts'
import {
  resolveStoreEntitlementWebhookConfig,
  type StoreEntitlementWebhookConfig,
} from '../store-entitlement-receiver.ts'
import {
  claimTrialGrant,
  recordAndCheckIlinkBotFingerprintCollision,
  type ClaimTrialGrantInput,
  type ClaimTrialGrantResult,
  type WechatFingerprintCollisionResult,
} from '../trial-grants-repo.ts'
import { ensureUnifiedPlanSchema } from '../unified-plan-schemas.ts'
import {
  buildNormalizedBillingSnapshot,
  extractBillingAccountMeta,
  resolveBillingAccountRow,
  resolveEffectiveIsGuestRow,
  type BillingAuthority,
  type BillingAuthorityContext,
  type BillingResilienceDecision,
  type EvaluateUsageDeductionInput,
  type NormalizedSnapshotBuildInput,
  type RemoteSnapshotWithFreshness,
  type StandaloneBillingAuthorityOptions,
} from './types.ts'

export class StandaloneBillingAuthority implements BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
  readonly storeTierMetersEnabled: boolean
  readonly soft5hPaceConfig: Soft5hPaceAdvisoryConfig
  protected readonly pool: Pool
  protected readonly entitlementsService: EntitlementsService
  protected readonly planCatalog: readonly PlanCatalogEntry[]
  protected readonly catalogById: Map<string, PlanCatalogEntry>
  protected readonly getUsageQuotaPolicy: () => UsageQuotaPolicy | null
  protected readonly laneQuotaEnvOverride: LaneQuotaPolicyOverride | null
  protected readonly fingerprintSalt?: string
  protected readonly env?: Record<string, string | undefined>
  protected readonly allowWalletDrawConfig: boolean

  constructor(options: StandaloneBillingAuthorityOptions) {
    this.pool = options.pool
    this.appId = options.appId.trim() || 'default'
    this.mode = options.mode ?? 'standalone'
    this.storeTierMetersEnabled = options.storeTierMetersEnabled ?? parseStoreTierMetersEnabledEnv(options.env)
    this.soft5hPaceConfig = loadSoft5hPaceConfig(options.env ?? process.env)
    this.entitlementsService = options.entitlementsService
    this.planCatalog = [...(options.planCatalog ?? [])]
    this.catalogById = new Map(this.planCatalog.map((e) => [e.planId, e]))
    this.getUsageQuotaPolicy = options.usageQuotaPolicy ?? (() => null)
    this.laneQuotaEnvOverride = options.laneQuotaEnvOverride ?? null
    this.fingerprintSalt = options.fingerprintSalt
    this.env = options.env
    const rawDraw = options.env?.BILLING_ALLOW_WALLET_DRAW?.trim().toLowerCase()
    this.allowWalletDrawConfig = options.allowWalletDraw ?? (rawDraw !== '0' && rawDraw !== 'false' && rawDraw !== 'no' && rawDraw !== 'off')
  }

  isWalletDrawAllowed(): boolean { return this.allowWalletDrawConfig }

  protected extractAccountMeta(row: Record<string, unknown> | undefined) {
    return extractBillingAccountMeta(row)
  }

  protected resolveAccountRow(queryable: Pool | PoolClient, subject: string, billingAccountIdOverride?: string | null) {
    return resolveBillingAccountRow(queryable, subject, billingAccountIdOverride)
  }

  protected resolveEffectiveIsGuest(queryable: Pool | PoolClient, subject: string, explicitIsGuest?: boolean): Promise<boolean> {
    return resolveEffectiveIsGuestRow(queryable, subject, explicitIsGuest)
  }

  protected async readLocalLedgerState(subject: string, ctx: BillingAuthorityContext = {}) {
    if (!ctx.queryable || ctx.queryable === this.pool) await ensureUnifiedPlanSchema(this.pool)
    const queryable = ctx.queryable ?? this.pool
    const appId = ctx.appId?.trim() || this.appId
    const { account, storeAccountId, autoPlatformOverflow } = await this.resolveAccountRow(queryable, subject, ctx.billingAccountId)
    const billingAccountId = account?.id ?? personalBillingAccountIdFor(subject)
    const walletSubject = account?.walletSubject ?? subject
    const payerType = account?.type ?? 'personal'
    const walletRes = await queryable.query(`SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1 LIMIT 1`, [walletSubject])
    const localBalancePoints = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0)) : 0
    const heldPoints = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].held_credits ?? 0)) : 0
    const subRes = await queryable.query(
      `SELECT * FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() ORDER BY period_end ASC, created_at ASC`,
      [billingAccountId],
    )
    const pools: BillingQuotaPool[] = []
    let activePlan: BillingSnapshot['activePlan'] = null
    let primaryRank = -1
    for (const row of subRes.rows) {
      const { pool, snapshot } = mapSubscriptionRowToQuotaPool(row, appId, this.catalogById)
      pools.push(pool)
      const cat = this.catalogById.get(pool.planId) ?? null
      const candidate: NonNullable<BillingSnapshot['activePlan']> = {
        subscriptionId: String(row.id), planId: pool.planId, planLabel: pool.planLabel, scope: pool.scope, planKind: pool.planKind,
        tierOrder: snapshot?.tierOrder ?? cat?.tierOrder ?? 0, periodStart: toIso(row.period_start), periodEnd: toIsoOrNull(row.period_end),
        workerFrozenReason: pool.workerFrozenReason ?? null, entitlementsSnapshot: snapshot?.entitlements ?? cat?.entitlements ?? {},
        laneQuotaPolicySnapshot: snapshot?.laneQuotaPolicy ?? cat?.laneQuotaPolicy ?? null,
      }
      const rank = rankActivePlan(candidate)
      if (rank >= primaryRank) { primaryRank = rank; activePlan = candidate }
    }
    return { appId, account, storeAccountId, autoPlatformOverflow, billingAccountId, walletSubject, payerType, localBalancePoints, heldPoints, pools: sortBillingPools(pools), activePlan }
  }

  protected buildNormalizedSnapshot(input: NormalizedSnapshotBuildInput): BillingSnapshot {
    return buildNormalizedBillingSnapshot(input)
  }

  async getSnapshotWithFreshness(subject: string, ctx: BillingAuthorityContext = {}): Promise<RemoteSnapshotWithFreshness> {
    const local = await this.readLocalLedgerState(subject, ctx)
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: ctx.isGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable: ctx.queryable ?? this.pool,
    })
    const nowMs = Date.now()
    const snapshot = this.buildNormalizedSnapshot({
      authorityMode: this.mode, appId: local.appId, subject, storeAccountId: local.storeAccountId,
      billingAccountId: local.billingAccountId, payerType: local.payerType, localBalancePoints: local.localBalancePoints,
      platformBalancePoints: 0, effectiveTotalBalancePoints: this.allowWalletDrawConfig ? local.localBalancePoints : 0, heldPoints: local.heldPoints,
      autoPlatformOverflow: this.allowWalletDrawConfig ? local.autoPlatformOverflow : false, allowWalletDraw: this.allowWalletDrawConfig, pools: local.pools, activePlan: local.activePlan, entitlements,
      fetchedAt: new Date(nowMs).toISOString(), staleAfterAt: new Date(nowMs + 15_000).toISOString(), degraded: false, authoritativeSource: 'local_pg',
    })
    return { snapshot, freshness: null, storeAccountId: local.storeAccountId }
  }

  async getBillingSnapshot(subject: string, ctx: BillingAuthorityContext = {}): Promise<BillingSnapshot> {
    return (await this.getSnapshotWithFreshness(subject, ctx)).snapshot
  }

  runWithPrefetchedProjectSnapshot<T>(_projectId: string, fn: () => Promise<T>): Promise<T> { return fn() }
  runWithPrefetchedSubjectSnapshot<T>(_subject: string, _billingAccountId: string | null, fn: () => Promise<T>): Promise<T> { return fn() }
  getCachedSnapshotForTx(_subject: string, _account: BillingAccountRow): RemoteSnapshotWithFreshness | null { return null }
  async hydrateSnapshotsForPairs(_pairs: ReadonlyArray<{ subject: string; billingAccountId?: string | null }>): Promise<Map<string, BillingSnapshot>> { return new Map() }

  evaluateResilienceForLane(_input: { snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; lane: string; lanePolicy: LaneQuotaPolicy; activeLeasedCredits?: number }): BillingResilienceDecision {
    return { allowed: true, degraded: false, window: 'local', reason: 'local_pg', workerQuotaState: 'available' }
  }

  getCheckoutLinks(_input?: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null }): StoreCheckoutLinks | null { return null }
  async getLiveStoreCatalog(_input?: { subject?: string | null; isGuest?: boolean; returnUrl?: string | null; creditsPerYuan?: number; bypassCache?: boolean }): Promise<MappedStoreCatalogResult | null> { return null }
  invalidateStoreAccountCache(_account: string): void { /* standalone has no Store cache */ }
  getStoreEntitlementWebhookConfig(): StoreEntitlementWebhookConfig {
    return resolveStoreEntitlementWebhookConfig(this.env ?? process.env, this.appId)
  }
  resolveStoreAccountId(_subject: string, explicitStoreAccountId?: string | null, _isGuest?: boolean): string | null {
    return explicitStoreAccountId && /^acc_.+$/.test(explicitStoreAccountId) ? explicitStoreAccountId : null
  }

  async prepareRemoteUsageDebitTx(_client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult> {
    return emptyRemoteDebitResult(this.mode, false, buildObjectiveMetersFromUsage({ ...input, emitTierMeters: this.storeTierMetersEnabled }))
  }

  async applyStandalonePointsUsageTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult> {
    const now = new Date()
    const subRes = await client.query(`SELECT * FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() ORDER BY period_end ASC, created_at ASC FOR UPDATE`, [input.billingAccount.id])
    const rowByPoolId = new Map<string, Record<string, unknown>>()
    const localPools = subRes.rows.map((r) => { const p = mapSubscriptionRowToQuotaPool(r, this.appId, this.catalogById, now).pool; rowByPoolId.set(p.poolId, r); return p }).filter((p) => p.unit === 'points')
    const walletRes = await client.query(`SELECT balance_credits FROM credit_accounts WHERE subject = $1 FOR UPDATE`, [input.walletSubject])
    let localBal = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0)) : 0
    let localPointsPoolDebited = 0, localWalletCharged = 0, localProtectedCharged = 0, localGatedCharged = 0, localWorkerArrearsDelta = 0
    let localLedgerEntryId: string | null = null
    for (const leg of buildSplitUsageLegs(input)) {
      if (leg.dueCredits <= 0) continue
      const res = await applyLocalPointsLegTx(client, {
        leg, localPools, rowByPoolId, now, localBal, platformBal: 0, canOverflow: false, billingAccountType: input.billingAccount.type,
        lanePolicy: input.lanePolicy, projectId: input.projectId, idempotencyKey: input.idempotencyKey,
        walletReason: `Points-pool wallet overage (${input.projectId})`, chargeLocalWalletTx: input.chargeLocalWalletTx,
      })
      localBal = res.localBalAfter
      localLedgerEntryId = res.ledgerEntryId ?? localLedgerEntryId
      localPointsPoolDebited += res.poolDebited
      localWalletCharged += res.walletCharged
      if (leg.isGatedLane) localGatedCharged += res.walletCharged
      else localProtectedCharged += res.walletCharged
      if (res.unsettledWorkerArrears > 0 && leg.isGatedLane) localWorkerArrearsDelta += res.unsettledWorkerArrears
    }
    return {
      handled: true, authorityMode: 'standalone', objectiveMeters: buildObjectiveMetersFromUsage({ ...input, emitTierMeters: this.storeTierMetersEnabled }), outboxId: null, outboxIds: [],
      storeQueuedCredits: 0, localPointsPoolDebited, localWalletCharged, localProtectedCharged, localGatedCharged,
      localWorkerArrearsDelta, localWalletBalanceAfter: localBal, localLedgerEntryId,
    }
  }

  async settleRemoteUsageDebitPostTx(_outboxIds: string | readonly string[] | null): Promise<BillingOutboxDeliveryResult | null> { return null }

  async settleRemoteWorkerArrears(_input: { projectId: string; subject: string; billingAccountId: string; storeAccountId?: string | null; arrearsCredits: number; lanePolicy: LaneQuotaPolicy; snapshot: BillingSnapshot }): Promise<{ settledPoints: number; receiptId: string | null }> {
    return { settledPoints: 0, receiptId: null }
  }

  claimTrialGrant(input: Omit<ClaimTrialGrantInput, 'appId'> & { appId?: string }): Promise<ClaimTrialGrantResult> {
    return claimTrialGrant(this.pool, { ...input, appId: input.appId?.trim() || this.appId, fingerprintSalt: input.fingerprintSalt ?? this.fingerprintSalt }, { env: this.env, catalogEntries: this.planCatalog })
  }

  async evaluateUsageDeduction(input: EvaluateUsageDeductionInput) {
    const snapshot = input.snapshot ?? (await this.getBillingSnapshot(input.subject, { billingAccountId: input.billingAccountId }))
    const laneQuotaPolicy = input.laneQuotaPolicy ?? resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: this.getUsageQuotaPolicy(), envOverride: this.laneQuotaEnvOverride,
      activePlanId: snapshot.activePlan?.planId ?? null, activePlanLaneQuotaPolicy: snapshot.activePlan?.laneQuotaPolicySnapshot ?? null,
    }).policy
    const isGatedLane = laneQuotaPolicy.enabled && classifyLane(input.lane, laneQuotaPolicy) === 'gated'
    const platformBal = input.platformWalletPointsOverride !== undefined ? Math.max(0, Math.floor(input.platformWalletPointsOverride)) : snapshot.wallet.platformBalancePoints
    const combinedWallet = snapshot.wallet.localBalancePoints + (snapshot.wallet.autoPlatformOverflow ? platformBal : 0)
    const protectedFloorPoints = computeWalletTargetReserveCredits(combinedWallet, snapshot.payerType, laneQuotaPolicy)
    const deduction = evaluateWaterfallDeduction({
      amountPoints: input.amountPoints, isGatedLane, pools: input.extraPools ? [...snapshot.pools, ...input.extraPools] : snapshot.pools,
      localWalletPoints: snapshot.wallet.localBalancePoints, platformWalletPoints: platformBal,
      autoPlatformOverflow: snapshot.wallet.autoPlatformOverflow, allowWalletDraw: snapshot.wallet.allowWalletDraw !== false, protectedFloorPoints, allowProtectedFloorDraw: !isGatedLane,
    })
    return { snapshot, deduction, laneQuotaPolicy, protectedFloorPoints }
  }

  async applyUsageDeductionTx(
    client: PoolClient,
    input: { subject: string; billingAccountId: string; walletSubject: string; amountPoints: number; lane: string; idempotencyKey: string; projectId?: string | null; laneQuotaPolicy: LaneQuotaPolicy; pools?: readonly BillingQuotaPool[] },
  ): Promise<WaterfallDeductionResult> {
    const now = new Date()
    const subRes = await client.query(`SELECT * FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() ORDER BY period_end ASC, created_at ASC FOR UPDATE`, [input.billingAccountId])
    const walletRes = await client.query(`SELECT balance_credits FROM credit_accounts WHERE subject = $1 FOR UPDATE`, [input.walletSubject])
    const localWalletPoints = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0)) : 0
    const accRes = await client.query(`SELECT type FROM billing_accounts WHERE id = $1`, [input.billingAccountId])
    const payerType = accRes.rows[0]?.type === 'organization' ? 'organization' : 'personal'
    const rowByPoolId = new Map<string, Record<string, unknown>>()
    const dbPools = subRes.rows.map((r) => { const p = mapSubscriptionRowToQuotaPool(r, this.appId, this.catalogById, now).pool; rowByPoolId.set(p.poolId, r); return p })
    const isGatedLane = input.laneQuotaPolicy.enabled && classifyLane(input.lane, input.laneQuotaPolicy) === 'gated'
    const protectedFloorPoints = computeWalletTargetReserveCredits(localWalletPoints, payerType, input.laneQuotaPolicy)
    const result = evaluateWaterfallDeduction({
      amountPoints: input.amountPoints, isGatedLane, pools: input.pools ? [...dbPools, ...input.pools] : dbPools,
      localWalletPoints, protectedFloorPoints, allowProtectedFloorDraw: !isGatedLane, nowMs: now.getTime(),
    })
    for (const line of result.lines) {
      if (line.tier === 'local_wallet' || line.tier === 'platform_wallet' || line.poolDebitedPoints <= 0) continue
      const poolRef = dbPools.find((p) => p.poolId === line.poolId) ?? null
      await persistLocalPoolDebitTx(client, { poolId: line.poolId, poolDebitedPoints: line.poolDebitedPoints, isGatedLane, row: rowByPoolId.get(line.poolId) ?? null, poolRef, now })
    }
    if (result.localWalletDebitedPoints > 0) {
      await client.query(`UPDATE credit_accounts SET balance_credits = balance_credits - $2, updated_at = NOW() WHERE subject = $1 AND balance_credits >= $2`, [input.walletSubject, result.localWalletDebitedPoints])
    }
    return result
  }

  recordWechatFingerprintBind(input: { ownerSubject: string; ilinkBotFingerprint: string | null | undefined; ilinkUserFingerprint?: string | null; additionalFingerprints?: readonly string[] }): Promise<WechatFingerprintCollisionResult> {
    return recordAndCheckIlinkBotFingerprintCollision(this.pool, {
      appId: this.appId, ownerSubject: input.ownerSubject, ilinkBotFingerprint: input.ilinkBotFingerprint,
      ilinkUserFingerprint: input.ilinkUserFingerprint, additionalFingerprints: input.additionalFingerprints, fingerprintSalt: this.fingerprintSalt,
    }, this.env)
  }
}
