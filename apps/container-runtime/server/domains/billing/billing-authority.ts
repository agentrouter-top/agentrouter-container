// Three-Mode BillingAuthority (`standalone` | `platform_shared` | `hybrid`):
// - `StandaloneBillingAuthority`: 100% local PG/PGlite ledger (ZERO network calls — default!).
// - `PlatformSharedBillingAuthority`: Store Non-NewAPI Metered Provider + 15s cache + SPEC §1.3 resilience + durable outbox.
// - `HybridBillingAuthority`: Local app pools & wallet burn FIRST, seamless overflow to Store universal plans & wallet via outbox.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Pool, PoolClient } from 'pg'
import {
  BillingSnapshotSchema,
  classifyLane,
  computeEffectiveWindowUsage,
  computeTotalPoolWorkerAllowance,
  computeWalletTargetReserveCredits,
  evaluateWaterfallDeduction,
  type BillingAuthorityMode,
  type BillingQuotaPool,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type ObjectiveMeterObservation,
  type PlanCatalogEntry,
  type Soft5hPaceAdvisoryConfig,
  type UsageQuotaPolicy,
  type WaterfallDeductionResult,
  type WorkerQuotaState,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { mapBillingAccountRow, toIso, toIsoOrNull } from '../shared/mappers.ts'
import { personalBillingAccountIdFor, type BillingAccountRow } from '../shared/types.ts'
import {
  advanceLocalResetIfDue,
  applyLocalPointsLegTx,
  buildObjectiveMetersFromUsage,
  buildSplitUsageLegs,
  computeCachedWorkerBufferPoints,
  computeInitialNextResetAt,
  emptyRemoteDebitResult,
  mapSubscriptionRowToQuotaPool,
  normalizeStoreQuotaPool,
  persistLocalPoolDebitTx,
  rankActivePlan,
  sortBillingPools,
  type PrepareRemoteUsageDebitInput,
  type PrepareRemoteUsageDebitResult,
} from './billing-authority-helpers.ts'
import {
  BillingDebitOutboxService,
  enqueueBillingDebitTx,
  type BillingOutboxDeliveryResult,
} from './billing-debit-outbox.ts'
import type { EntitlementsService, ResolvedAccountEntitlementsSnapshot } from './entitlements-service.ts'
import { resolveEffectiveLaneQuotaPolicy, type LaneQuotaPolicyOverride } from './lane-quota-policy.ts'
import { parseStoreTierMetersEnabledEnv } from './model-tier-metering.ts'
import { parseBillingAuthorityMode } from './plan-catalog-repo.ts'
import { loadSoft5hPaceConfig } from './soft-5h-pace.ts'
import {
  resolveStoreEntitlementWebhookConfig,
  type StoreEntitlementWebhookConfig,
} from './store-entitlement-receiver.ts'
import {
  PlatformStoreClient,
  type StoreCheckoutLinks,
  type StoreResilienceWindow,
  type StoreSnapshotFreshness,
} from './platform-store-client.ts'
import {
  claimTrialGrant,
  recordAndCheckIlinkBotFingerprintCollision,
  type ClaimTrialGrantInput,
  type ClaimTrialGrantResult,
  type WechatFingerprintCollisionResult,
} from './trial-grants-repo.ts'
import { ensureUnifiedPlanSchema } from './unified-plan-schemas.ts'

export {
  advanceLocalResetIfDue,
  buildObjectiveMetersFromUsage,
  computeCachedWorkerBufferPoints,
  computeInitialNextResetAt,
  mapSubscriptionRowToQuotaPool,
  normalizeStoreQuotaPool,
  type PrepareRemoteUsageDebitInput,
  type PrepareRemoteUsageDebitResult,
}

export interface BillingAuthorityContext { appId?: string; displayName?: string | null; isGuest?: boolean; isExplicitOperator?: boolean; billingAccountId?: string | null; queryable?: Pool | PoolClient; bypassCache?: boolean }
export interface EvaluateUsageDeductionInput { subject: string; amountPoints: number; lane: string; billingAccountId?: string | null; snapshot?: BillingSnapshot; laneQuotaPolicy?: LaneQuotaPolicy; extraPools?: readonly BillingQuotaPool[]; platformWalletPointsOverride?: number }
export interface BillingResilienceDecision { allowed: boolean; degraded: boolean; window: StoreResilienceWindow | 'local'; reason: string; workerQuotaState: WorkerQuotaState }
export type RemoteSnapshotWithFreshness = { snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; storeAccountId: string | null }

export interface BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
  readonly storeTierMetersEnabled: boolean
  readonly soft5hPaceConfig: Soft5hPaceAdvisoryConfig
  getBillingSnapshot(subject: string, ctx?: BillingAuthorityContext): Promise<BillingSnapshot>
  getSnapshotWithFreshness(subject: string, ctx?: BillingAuthorityContext): Promise<RemoteSnapshotWithFreshness>
  runWithPrefetchedProjectSnapshot<T>(projectId: string, fn: () => Promise<T>): Promise<T>
  runWithPrefetchedSubjectSnapshot<T>(subject: string, billingAccountId: string | null, fn: () => Promise<T>): Promise<T>
  getCachedSnapshotForTx(subject: string, account: BillingAccountRow): RemoteSnapshotWithFreshness | null
  hydrateSnapshotsForPairs(
    pairs: ReadonlyArray<{ subject: string; billingAccountId?: string | null }>,
    queryable?: Pool | PoolClient,
  ): Promise<Map<string, BillingSnapshot>>
  evaluateResilienceForLane(input: {
    snapshot: BillingSnapshot
    freshness: StoreSnapshotFreshness | null
    lane: string
    lanePolicy: LaneQuotaPolicy
    activeLeasedCredits?: number
  }): BillingResilienceDecision
  getCheckoutLinks(input?: {
    offerId?: string | null
    revision?: string | null
    returnUrl?: string | null
    topUpAmountYuan?: number | null
  }): StoreCheckoutLinks | null
  invalidateStoreAccountCache(account: string): void
  getStoreEntitlementWebhookConfig(): StoreEntitlementWebhookConfig
  resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null, isGuest?: boolean): string | null
  prepareRemoteUsageDebitTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult>
  applyStandalonePointsUsageTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult>
  settleRemoteUsageDebitPostTx(outboxIds: string | readonly string[] | null): Promise<BillingOutboxDeliveryResult | null>
  settleRemoteWorkerArrears(input: { projectId: string; subject: string; billingAccountId: string; storeAccountId?: string | null; arrearsCredits: number; lanePolicy: LaneQuotaPolicy; snapshot: BillingSnapshot }): Promise<{ settledPoints: number; receiptId: string | null }>
  claimTrialGrant(input: Omit<ClaimTrialGrantInput, 'appId'> & { appId?: string }): Promise<ClaimTrialGrantResult>
  evaluateUsageDeduction(input: EvaluateUsageDeductionInput): Promise<{
    snapshot: BillingSnapshot
    deduction: WaterfallDeductionResult
    laneQuotaPolicy: LaneQuotaPolicy
    protectedFloorPoints: number
  }>
  applyUsageDeductionTx(
    client: PoolClient,
    input: {
      subject: string
      billingAccountId: string
      walletSubject: string
      amountPoints: number
      lane: string
      idempotencyKey: string
      projectId?: string | null
      laneQuotaPolicy: LaneQuotaPolicy
      pools?: readonly BillingQuotaPool[]
    },
  ): Promise<WaterfallDeductionResult>
  recordWechatFingerprintBind(input: {
    ownerSubject: string
    ilinkBotFingerprint: string | null | undefined
    ilinkUserFingerprint?: string | null
    additionalFingerprints?: readonly string[]
  }): Promise<WechatFingerprintCollisionResult>
}

export interface StandaloneBillingAuthorityOptions {
  pool: Pool
  appId: string
  mode?: BillingAuthorityMode
  entitlementsService: EntitlementsService
  planCatalog?: readonly PlanCatalogEntry[]
  usageQuotaPolicy?: () => UsageQuotaPolicy | null
  laneQuotaEnvOverride?: LaneQuotaPolicyOverride | null
  fingerprintSalt?: string
  env?: Record<string, string | undefined>
  storeClient?: PlatformStoreClient | null
  debitOutbox?: BillingDebitOutboxService | null
  autoLinkOidcSubjects?: boolean
  storeTierMetersEnabled?: boolean
}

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
  }

  protected extractAccountMeta(row: Record<string, unknown> | undefined) {
    if (!row) return { account: null as BillingAccountRow | null, storeAccountId: null as string | null, autoPlatformOverflow: true }
    return {
      account: mapBillingAccountRow(row),
      storeAccountId: typeof row.store_account_id === 'string' && /^acc_.+$/.test(row.store_account_id) ? row.store_account_id : null,
      autoPlatformOverflow: row.auto_platform_overflow !== false,
    }
  }

  protected async resolveAccountRow(queryable: Pool | PoolClient, subject: string, billingAccountIdOverride?: string | null) {
    if (billingAccountIdOverride) {
      const ov = await queryable.query(
        `SELECT a.* FROM billing_accounts a LEFT JOIN billing_account_members m ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1 AND ((a.type = 'personal' AND a.wallet_subject = $2) OR (a.type = 'organization' AND m.status = 'active')) LIMIT 1`,
        [billingAccountIdOverride, subject],
      )
      if (ov.rows[0]) return this.extractAccountMeta(ov.rows[0])
    }
    const ctx = await queryable.query(
      `SELECT a.* FROM user_billing_context u INNER JOIN billing_accounts a ON a.id = u.active_billing_account_id
       LEFT JOIN billing_account_members m ON m.billing_account_id = a.id AND m.subject = $1
       WHERE u.subject = $1 AND ((a.type = 'personal' AND a.wallet_subject = $1) OR (a.type = 'organization' AND m.status = 'active')) LIMIT 1`,
      [subject],
    )
    if (ctx.rows[0]) return this.extractAccountMeta(ctx.rows[0])
    const pers = await queryable.query(
      `SELECT * FROM billing_accounts
       WHERE type = 'personal' AND (wallet_subject = $1 OR store_account_id = $1)
       ORDER BY CASE WHEN wallet_subject = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [subject],
    )
    return this.extractAccountMeta(pers.rows[0])
  }

  protected async resolveEffectiveIsGuest(queryable: Pool | PoolClient, subject: string, explicitIsGuest?: boolean): Promise<boolean> {
    if (explicitIsGuest !== undefined) return explicitIsGuest
    if (!subject.startsWith('gst_')) return false
    try {
      const r = await queryable.query(`SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`, [subject])
      return r.rows.length === 0
    } catch { return true }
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

  protected buildNormalizedSnapshot(input: {
    authorityMode: BillingAuthorityMode; appId: string; subject: string; storeAccountId: string | null
    billingAccountId: string; payerType: 'personal' | 'organization'; localBalancePoints: number
    platformBalancePoints: number; effectiveTotalBalancePoints: number; heldPoints: number
    autoPlatformOverflow: boolean; pools: BillingQuotaPool[]; activePlan: BillingSnapshot['activePlan']
    entitlements: ResolvedAccountEntitlementsSnapshot; fetchedAt: string; staleAfterAt: string
    degraded: boolean; authoritativeSource: BillingSnapshot['syncMeta']['authoritativeSource']
  }): BillingSnapshot {
    return BillingSnapshotSchema.parse({
      schemaVersion: '2.0', authorityMode: input.authorityMode, appId: input.appId, subject: input.subject,
      storeAccountId: input.storeAccountId, billingAccountId: input.billingAccountId, payerType: input.payerType,
      currency: 'CNY', pointsPerYuan: 100,
      wallet: {
        localBalancePoints: input.localBalancePoints, platformBalancePoints: input.platformBalancePoints,
        effectiveTotalBalancePoints: input.effectiveTotalBalancePoints, heldPoints: input.heldPoints, autoPlatformOverflow: input.autoPlatformOverflow,
      },
      pools: input.pools, activePlan: input.activePlan,
      entitlements: {
        planId: input.entitlements.planId, planName: input.entitlements.planName, isOperator: input.entitlements.isOperator,
        values: input.entitlements.values, sources: input.entitlements.sources, upgradePathByFeature: input.entitlements.upgradePathByFeature,
      },
      syncMeta: { fetchedAt: input.fetchedAt, staleAfterAt: input.staleAfterAt, degraded: input.degraded, authoritativeSource: input.authoritativeSource },
    })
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
      platformBalancePoints: 0, effectiveTotalBalancePoints: local.localBalancePoints, heldPoints: local.heldPoints,
      autoPlatformOverflow: local.autoPlatformOverflow, pools: local.pools, activePlan: local.activePlan, entitlements,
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
      autoPlatformOverflow: snapshot.wallet.autoPlatformOverflow, protectedFloorPoints, allowProtectedFloorDraw: !isGatedLane,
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
    const storeAccountId = this.resolveStoreAccountId(subject, account.storeAccountId, false)
    if (!storeAccountId || !this.storeClient) return null
    const cached = this.storeClient.peekCachedSnapshot(storeAccountId)
    const storeSnap = cached?.snapshot ?? null
    const freshness: StoreSnapshotFreshness = cached?.freshness ?? {
      window: 'unavailable', ageMs: Number.POSITIVE_INFINITY, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: false, workerPolicy: 'fail_closed',
    }
    const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
    const pools = storeSnap ? sortBillingPools((storeSnap.pools ?? []).map((p) => normalizeStoreQuotaPool(p))) : []
    const activePlan = storeSnap?.activePlan ?? null
    const fetchedMs = cached?.cachedAtMs ?? Date.now()
    const snapshot = BillingSnapshotSchema.parse({
      schemaVersion: '2.0', authorityMode: this.mode, appId: this.appId, subject, storeAccountId,
      billingAccountId: account.id, payerType: account.type, currency: 'CNY', pointsPerYuan: 100,
      wallet: { localBalancePoints: 0, platformBalancePoints, effectiveTotalBalancePoints: platformBalancePoints, heldPoints: 0, autoPlatformOverflow: account.autoPlatformOverflow !== false },
      pools, activePlan,
      entitlements: { planId: activePlan?.planId ?? null, planName: activePlan?.planLabel ?? null, isOperator: false, values: {}, sources: {}, upgradePathByFeature: {} },
      syncMeta: { fetchedAt: storeSnap?.fetchedAt ?? new Date(fetchedMs).toISOString(), staleAfterAt: new Date(fetchedMs + this.storeClient.snapshotCacheTtlMs).toISOString(), degraded: freshness.degraded, authoritativeSource: freshness.authoritativeSource },
    })
    return { snapshot, freshness, storeAccountId }
  }

  override async hydrateSnapshotsForPairs(
    pairs: ReadonlyArray<{ subject: string; billingAccountId?: string | null }>,
    queryable: Pool | PoolClient = this.pool,
  ): Promise<Map<string, BillingSnapshot>> {
    const out = new Map<string, BillingSnapshot>()
    if (!this.storeClient || pairs.length === 0) return out
    const seen = new Set<string>()
    for (const pair of pairs) {
      const key = `${pair.subject}::${pair.billingAccountId ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      try {
        const res = await this.getSnapshotWithFreshness(pair.subject, { billingAccountId: pair.billingAccountId ?? null, queryable })
        out.set(key, res.snapshot)
      } catch { /* non-fatal enrichment fallback */ }
    }
    return out
  }

  override getCheckoutLinks(input?: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null }): StoreCheckoutLinks | null {
    return this.storeClient ? this.storeClient.buildCheckoutLinks(input) : null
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
    const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
    const pools = storeSnap ? sortBillingPools((storeSnap.pools ?? []).map((p) => normalizeStoreQuotaPool(p))) : []
    const activePlan = storeSnap?.activePlan ?? null
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: effectiveIsGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable,
      activePlanOverride: activePlan ? { planId: activePlan.planId, planLabel: activePlan.planLabel, tierOrder: activePlan.tierOrder, entitlementsSnapshot: activePlan.entitlementsSnapshot } : null,
    })
    const fetchedMs = lookup?.cachedAtMs ?? Date.now()
    const snapshot = this.buildNormalizedSnapshot({
      authorityMode: 'platform_shared', appId: local.appId, subject, storeAccountId, billingAccountId: local.billingAccountId, payerType: local.payerType,
      localBalancePoints: 0, platformBalancePoints, effectiveTotalBalancePoints: platformBalancePoints, heldPoints: 0, autoPlatformOverflow: true,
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
    const cachedBal = this.storeClient?.peekCachedSnapshot(storeAccountId)?.snapshot.wallet.balancePoints ?? 0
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
    if (owed <= 0 || !this.storeClient || input.snapshot.wallet.autoPlatformOverflow === false) return { settledPoints: 0, receiptId: null }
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
    const storeBal = Math.max(0, Math.floor(input.snapshot.wallet.platformBalancePoints))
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
    const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
    const storePools = storeSnap ? (storeSnap.pools ?? []).map((p) => normalizeStoreQuotaPool(p)) : []
    const localIds = new Set(local.pools.map((p) => p.poolId))
    const mergedPools = sortBillingPools([...local.pools, ...storePools.filter((p) => !localIds.has(p.poolId))])
    const remotePlan = storeSnap?.activePlan ?? null
    const activePlan = remotePlan && (!local.activePlan || rankActivePlan(remotePlan) > rankActivePlan(local.activePlan)) ? remotePlan : local.activePlan
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: effectiveIsGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable,
      activePlanOverride: activePlan && activePlan === remotePlan
        ? { planId: activePlan.planId, planLabel: activePlan.planLabel, tierOrder: activePlan.tierOrder, entitlementsSnapshot: activePlan.entitlementsSnapshot }
        : null,
    })
    const fetchedMs = lookup?.cachedAtMs ?? Date.now()
    const snapshot = this.buildNormalizedSnapshot({
      authorityMode: 'hybrid', appId: local.appId, subject, storeAccountId, billingAccountId: local.billingAccountId, payerType: local.payerType,
      localBalancePoints: local.localBalancePoints, platformBalancePoints,
      effectiveTotalBalancePoints: local.localBalancePoints + (local.autoPlatformOverflow ? platformBalancePoints : 0),
      heldPoints: local.heldPoints, autoPlatformOverflow: local.autoPlatformOverflow, pools: mergedPools, activePlan, entitlements,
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

export function createBillingAuthority(options: StandaloneBillingAuthorityOptions): BillingAuthority {
  const mode = options.mode ?? parseBillingAuthorityMode(options.env)
  if (mode === 'platform_shared') return new PlatformSharedBillingAuthority({ ...options, mode })
  if (mode === 'hybrid') return new HybridBillingAuthority({ ...options, mode })
  return new StandaloneBillingAuthority({ ...options, mode: 'standalone' })
}

export async function runStandaloneUsageDeduction(
  pool: Pool,
  authority: BillingAuthority,
  input: Parameters<BillingAuthority['applyUsageDeductionTx']>[1],
): Promise<WaterfallDeductionResult> {
  return withTransaction(pool, (client) => authority.applyUsageDeductionTx(client, input))
}
