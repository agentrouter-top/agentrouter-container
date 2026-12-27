// Three-Mode BillingAuthority (`standalone` | `platform_shared` | `hybrid`):
// - `StandaloneBillingAuthority`: 100% local PG/PGlite ledger (ZERO network calls — default!).
// - `PlatformSharedBillingAuthority`: Store Non-NewAPI Metered Provider + 15s cache + SPEC §1.3 resilience + durable outbox.
// - `HybridBillingAuthority`: Local app pools & wallet burn FIRST, seamless overflow to Store universal plans & wallet via outbox.
import type { Pool, PoolClient } from 'pg'
import {
  BillingQuotaPoolSchema,
  BillingSnapshotSchema,
  PlanKindSchema,
  PlanScopeSchema,
  PoolResetPolicySchema,
  classifyLane,
  computeWalletTargetReserveCredits,
  evaluateWaterfallDeduction,
  resolvePoolPriority,
  type BillingAuthorityMode,
  type BillingQuotaPool,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type ObjectiveMeterObservation,
  type PlanCatalogEntry,
  type PlanKind,
  type PlanScope,
  type PlanSnapshot,
  type PoolResetPolicy,
  type UsageQuotaPolicy,
  type WaterfallDeductionResult,
  type WorkerQuotaState,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { mapBillingAccountRow, toIso, toIsoOrNull } from '../shared/mappers.ts'
import { personalBillingAccountIdFor, type BillingAccountRow } from '../shared/types.ts'
import { BillingDebitOutboxService, enqueueBillingDebitTx, type BillingOutboxDeliveryResult } from './billing-debit-outbox.ts'
import type { EntitlementsService, ResolvedAccountEntitlementsSnapshot } from './entitlements-service.ts'
import { resolveEffectiveLaneQuotaPolicy, type LaneQuotaPolicyOverride } from './lane-quota-policy.ts'
import { parseBillingAuthorityMode, parseStoredPlanSnapshot } from './plan-catalog-repo.ts'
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

export interface BillingAuthorityContext { appId?: string; displayName?: string | null; isGuest?: boolean; isExplicitOperator?: boolean; billingAccountId?: string | null; queryable?: Pool | PoolClient; bypassCache?: boolean }

export interface EvaluateUsageDeductionInput { subject: string; amountPoints: number; lane: string; billingAccountId?: string | null; snapshot?: BillingSnapshot; laneQuotaPolicy?: LaneQuotaPolicy; extraPools?: readonly BillingQuotaPool[]; platformWalletPointsOverride?: number }

export interface BillingResilienceDecision { allowed: boolean; degraded: boolean; window: StoreResilienceWindow | 'local'; reason: string; workerQuotaState: WorkerQuotaState }

export interface PrepareRemoteUsageDebitInput {
  projectId: string; subject: string; billingAccount: BillingAccountRow; walletSubject: string; lane: string; isGatedLane: boolean
  idempotencyKey: string; occurredAt: string; deltaInput: number; deltaCacheRead: number; deltaOutput: number; deltaBillableTokens: number
  effectiveModel: string | null; turnDueCredits: number; protectedDueCredits: number; gatedDueCredits: number; lanePolicy: LaneQuotaPolicy
  metadata?: Record<string, unknown>
  chargeLocalWalletTx: (amountCredits: number, reason: string, idemKey: string) => Promise<{ balanceAfter: number; entryId: string | null }>
}

export interface PrepareRemoteUsageDebitResult {
  handled: boolean; authorityMode: BillingAuthorityMode; objectiveMeters: ObjectiveMeterObservation[]; outboxId: string | null
  localPointsPoolDebited: number; localWalletCharged: number; localProtectedCharged: number; localGatedCharged: number
  localWorkerArrearsDelta: number; localWalletBalanceAfter?: number; localLedgerEntryId: string | null
}

export interface BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
  getBillingSnapshot(subject: string, ctx?: BillingAuthorityContext): Promise<BillingSnapshot>
  getSnapshotWithFreshness(subject: string, ctx?: BillingAuthorityContext): Promise<{ snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; storeAccountId: string | null }>
  evaluateResilienceForLane(input: { snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; lane: string; lanePolicy: LaneQuotaPolicy; activeLeasedCredits?: number }): BillingResilienceDecision
  getCheckoutLinks(input?: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null }): StoreCheckoutLinks | null
  invalidateStoreAccountCache(account: string): void
  resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null): string | null
  prepareRemoteUsageDebitTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult>
  settleRemoteUsageDebitPostTx(outboxId: string | null): Promise<BillingOutboxDeliveryResult | null>
  claimTrialGrant(input: Omit<ClaimTrialGrantInput, 'appId'> & { appId?: string }): Promise<ClaimTrialGrantResult>
  evaluateUsageDeduction(input: EvaluateUsageDeductionInput): Promise<{ snapshot: BillingSnapshot; deduction: WaterfallDeductionResult; laneQuotaPolicy: LaneQuotaPolicy; protectedFloorPoints: number }>
  applyUsageDeductionTx(client: PoolClient, input: { subject: string; billingAccountId: string; walletSubject: string; amountPoints: number; lane: string; idempotencyKey: string; projectId?: string | null; laneQuotaPolicy: LaneQuotaPolicy; pools?: readonly BillingQuotaPool[] }): Promise<WaterfallDeductionResult>
  recordWechatFingerprintBind(input: { ownerSubject: string; ilinkBotFingerprint: string | null | undefined }): Promise<WechatFingerprintCollisionResult>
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
}

const parsePlanScope = (raw: unknown): PlanScope => (PlanScopeSchema.safeParse(raw).success ? (raw as PlanScope) : 'app_scoped')
const parsePlanKind = (raw: unknown): PlanKind => (PlanKindSchema.safeParse(raw).success ? (raw as PlanKind) : 'monthly_pool')
const parseResetPolicy = (raw: unknown): PoolResetPolicy => (PoolResetPolicySchema.safeParse(raw).success ? (raw as PoolResetPolicy) : 'monthly_cycle')

const sortBillingPools = (pools: BillingQuotaPool[]): BillingQuotaPool[] =>
  [...pools].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    const expA = a.expiresAt ? Date.parse(a.expiresAt) : Number.MAX_SAFE_INTEGER
    const expB = b.expiresAt ? Date.parse(b.expiresAt) : Number.MAX_SAFE_INTEGER
    return expA !== expB ? expA - expB : a.poolId.localeCompare(b.poolId)
  })

const rankActivePlan = (plan: NonNullable<BillingSnapshot['activePlan']>): number =>
  (plan.planKind === 'trial_welcome' || plan.planKind === 'referral_trial' ? 0 : 1000) + (plan.tierOrder ?? 0)

function emptyRemoteDebitResult(authorityMode: BillingAuthorityMode, handled: boolean, objectiveMeters: ObjectiveMeterObservation[], outboxId: string | null = null): PrepareRemoteUsageDebitResult {
  return { handled, authorityMode, objectiveMeters, outboxId, localPointsPoolDebited: 0, localWalletCharged: 0, localProtectedCharged: 0, localGatedCharged: 0, localWorkerArrearsDelta: 0, localLedgerEntryId: null }
}

export function buildObjectiveMetersFromUsage(input: {
  lane: string
  deltaInput: number
  deltaCacheRead: number
  deltaOutput: number
  deltaBillableTokens: number
  effectiveModel: string | null
  metadata?: Record<string, unknown>
}): ObjectiveMeterObservation[] {
  const meters: ObjectiveMeterObservation[] = []
  const durationSec = typeof input.metadata?.durationSeconds === 'number' ? Math.ceil(input.metadata.durationSeconds) : 0
  if (input.lane === 'meeting_asr' && durationSec > 0) {
    meters.push({ meterKey: 'moss_asr_seconds', quantity: durationSec, breakdown: { durationSeconds: durationSec, ...(input.effectiveModel ? { model: input.effectiveModel } : {}) } })
  }
  const totalRaw = Math.max(0, input.deltaInput) + Math.max(0, input.deltaCacheRead) + Math.max(0, input.deltaOutput)
  if (totalRaw > 0 || input.deltaBillableTokens > 0) {
    const collab = typeof input.metadata?.collaborationMode === 'string' ? input.metadata.collaborationMode : ''
    const meterKey = collab === 'swarm' ? 'ag_swarm_tokens' : input.lane === 'frontdesk' ? 'ag_frontdesk_tokens' : 'ag_worker_tokens'
    meters.push({
      meterKey,
      quantity: totalRaw > 0 ? totalRaw : input.deltaBillableTokens,
      breakdown: {
        inputTokens: Math.max(0, input.deltaInput), cacheReadTokens: Math.max(0, input.deltaCacheRead),
        outputTokens: Math.max(0, input.deltaOutput), billableTokens: Math.max(0, input.deltaBillableTokens),
        ...(input.effectiveModel ? { model: input.effectiveModel } : {}),
      },
    })
  }
  return meters
}

export function normalizeStoreQuotaPool(raw: BillingQuotaPool): BillingQuotaPool {
  const scope = parsePlanScope(raw.scope)
  const planKind = parsePlanKind(raw.planKind)
  return BillingQuotaPoolSchema.parse({
    poolId: String(raw.poolId), sourceAuthority: 'platform_store', scope, planKind, planId: String(raw.planId), planLabel: String(raw.planLabel || raw.planId),
    priority: Number.isInteger(raw.priority) ? raw.priority : resolvePoolPriority(scope, planKind),
    unit: raw.unit === 'billable_tokens' ? 'billable_tokens' : 'points',
    totalAmount: Math.max(0, Math.floor(Number(raw.totalAmount ?? 0))),
    usedAmount: Math.max(0, Math.ceil(Number(raw.usedAmount ?? 0))),
    remainingAmount: Math.max(0, Math.floor(Number(raw.remainingAmount ?? 0))),
    resetPolicy: parseResetPolicy(raw.resetPolicy), nextResetAt: raw.nextResetAt ?? null, expiresAt: raw.expiresAt ?? null,
    appBurnMultiplier: Number.isFinite(raw.appBurnMultiplier) && raw.appBurnMultiplier > 0 ? raw.appBurnMultiplier : 1.0,
    dailyAppCapPoints: raw.dailyAppCapPoints !== null && raw.dailyAppCapPoints !== undefined ? Math.max(0, Math.floor(Number(raw.dailyAppCapPoints))) : null,
    dailyAppUsedPoints: Math.max(0, Math.ceil(Number(raw.dailyAppUsedPoints ?? 0))),
    softSpillOnLimit: raw.softSpillOnLimit !== false,
    workerPoolCapAmount: raw.workerPoolCapAmount !== null && raw.workerPoolCapAmount !== undefined ? Math.max(0, Math.floor(Number(raw.workerPoolCapAmount))) : null,
    workerPoolUsedAmount: Math.max(0, Math.ceil(Number(raw.workerPoolUsedAmount ?? 0))),
    workerFrozenReason: raw.workerFrozenReason ?? null,
  })
}

export function computeCachedWorkerBufferPoints(snapshot: BillingSnapshot, lanePolicy: LaneQuotaPolicy, activeLeasedCredits = 0): number {
  let poolWorkerPoints = 0
  for (const pool of snapshot.pools) {
    if (pool.unit !== 'points' || pool.remainingAmount <= 0 || pool.workerFrozenReason) continue
    let avail = pool.remainingAmount
    if (pool.workerPoolCapAmount !== null && pool.workerPoolCapAmount !== undefined) avail = Math.min(avail, Math.max(0, pool.workerPoolCapAmount - pool.workerPoolUsedAmount))
    if (pool.dailyAppCapPoints !== null && pool.dailyAppCapPoints !== undefined) avail = Math.min(avail, Math.max(0, pool.dailyAppCapPoints - pool.dailyAppUsedPoints))
    poolWorkerPoints += Math.max(0, avail)
  }
  const walletTotal = snapshot.wallet.effectiveTotalBalancePoints
  const floor = computeWalletTargetReserveCredits(walletTotal, snapshot.payerType, lanePolicy)
  return Math.max(0, poolWorkerPoints + Math.max(0, walletTotal - floor) - Math.max(0, activeLeasedCredits))
}

export function mapSubscriptionRowToQuotaPool(
  row: Record<string, unknown>,
  appId: string,
  catalogById?: ReadonlyMap<string, PlanCatalogEntry>,
): { pool: BillingQuotaPool; snapshot: PlanSnapshot | null } {
  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const planId = String(row.plan_id)
  const cat = catalogById?.get(planId) ?? null
  const scope = snapshot?.scope ?? parsePlanScope(row.scope ?? cat?.scope)
  const planKind = snapshot?.planKind ?? parsePlanKind(row.plan_kind ?? cat?.planKind)
  const resetPolicy = snapshot?.resetPolicy ?? parseResetPolicy(row.reset_policy ?? cat?.resetPolicy)
  const poolPointsTotal = Math.max(0, Number(row.pool_points_total ?? snapshot?.poolPoints ?? 0))
  const unit: 'points' | 'billable_tokens' = String(row.pool_unit ?? '') === 'points' || poolPointsTotal > 0 ? 'points' : 'billable_tokens'
  const totalAmount = unit === 'points' ? poolPointsTotal : Math.max(0, Number(row.monthly_tokens_total ?? snapshot?.monthlyTokens ?? 0))
  const usedAmount = unit === 'points' ? Math.max(0, Number(row.pool_points_used ?? 0)) : Math.max(0, Number(row.monthly_tokens_used ?? 0))
  const rawWorkerCap = row.worker_pool_cap_points !== null && row.worker_pool_cap_points !== undefined
    ? Number(row.worker_pool_cap_points) : (snapshot?.workerPoolCapPoints ?? cat?.workerPoolCapPoints ?? null)
  const workerFrozenReason = typeof row.worker_frozen_reason === 'string' && row.worker_frozen_reason.trim()
    ? row.worker_frozen_reason.trim() : typeof row.abuse_flag === 'string' && row.abuse_flag.trim() ? row.abuse_flag.trim() : null
  const dailyCapByApp = snapshot?.dailyCapByApp ?? cat?.dailyCapByApp ?? {}
  const appBurnMap = snapshot?.appBurnMultiplier ?? cat?.appBurnMultiplier ?? {}
  return {
    snapshot,
    pool: {
      poolId: String(row.id), sourceAuthority: 'local', scope, planKind, planId, planLabel: String(row.plan_label ?? snapshot?.label ?? planId),
      priority: resolvePoolPriority(scope, planKind), unit, totalAmount, usedAmount, remainingAmount: Math.max(0, totalAmount - usedAmount),
      resetPolicy, nextResetAt: toIsoOrNull(row.next_reset_at), expiresAt: toIsoOrNull(row.period_end),
      appBurnMultiplier: Object.prototype.hasOwnProperty.call(appBurnMap, appId) ? appBurnMap[appId]! : 1.0,
      dailyAppCapPoints: Object.prototype.hasOwnProperty.call(dailyCapByApp, appId) ? Math.max(0, Math.floor(dailyCapByApp[appId]!)) : null,
      dailyAppUsedPoints: 0, softSpillOnLimit: true,
      workerPoolCapAmount: rawWorkerCap !== null && Number.isFinite(rawWorkerCap) && rawWorkerCap >= 0 ? Math.floor(rawWorkerCap) : null,
      workerPoolUsedAmount: Math.max(0, Number(row.worker_pool_used_points ?? 0)), workerFrozenReason,
    },
  }
}

export class StandaloneBillingAuthority implements BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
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
    const pers = await queryable.query(`SELECT * FROM billing_accounts WHERE type = 'personal' AND wallet_subject = $1 LIMIT 1`, [subject])
    return this.extractAccountMeta(pers.rows[0])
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
    authorityMode: BillingAuthorityMode
    appId: string
    subject: string
    storeAccountId: string | null
    billingAccountId: string
    payerType: 'personal' | 'organization'
    localBalancePoints: number
    platformBalancePoints: number
    effectiveTotalBalancePoints: number
    heldPoints: number
    autoPlatformOverflow: boolean
    pools: BillingQuotaPool[]
    activePlan: BillingSnapshot['activePlan']
    entitlements: ResolvedAccountEntitlementsSnapshot
    fetchedAt: string
    staleAfterAt: string
    degraded: boolean
    authoritativeSource: BillingSnapshot['syncMeta']['authoritativeSource']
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

  async getSnapshotWithFreshness(
    subject: string,
    ctx: BillingAuthorityContext = {},
  ): Promise<{ snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; storeAccountId: string | null }> {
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

  evaluateResilienceForLane(_input: { snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; lane: string; lanePolicy: LaneQuotaPolicy; activeLeasedCredits?: number }): BillingResilienceDecision {
    return { allowed: true, degraded: false, window: 'local', reason: 'local_pg', workerQuotaState: 'available' }
  }

  getCheckoutLinks(_input?: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null }): StoreCheckoutLinks | null { return null }
  invalidateStoreAccountCache(_account: string): void { /* standalone has no Store cache */ }
  resolveStoreAccountId(_subject: string, explicitStoreAccountId?: string | null): string | null {
    return explicitStoreAccountId && /^acc_.+$/.test(explicitStoreAccountId) ? explicitStoreAccountId : null
  }

  async prepareRemoteUsageDebitTx(_client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult> {
    return emptyRemoteDebitResult(this.mode, false, buildObjectiveMetersFromUsage(input))
  }

  async settleRemoteUsageDebitPostTx(_outboxId: string | null): Promise<BillingOutboxDeliveryResult | null> { return null }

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
    const subRes = await client.query(`SELECT * FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() ORDER BY period_end ASC, created_at ASC FOR UPDATE`, [input.billingAccountId])
    const walletRes = await client.query(`SELECT balance_credits FROM credit_accounts WHERE subject = $1 FOR UPDATE`, [input.walletSubject])
    const localWalletPoints = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0)) : 0
    const accRes = await client.query(`SELECT type FROM billing_accounts WHERE id = $1`, [input.billingAccountId])
    const payerType = accRes.rows[0]?.type === 'organization' ? 'organization' : 'personal'
    const dbPools = subRes.rows.map((r) => mapSubscriptionRowToQuotaPool(r, this.appId, this.catalogById).pool)
    const isGatedLane = input.laneQuotaPolicy.enabled && classifyLane(input.lane, input.laneQuotaPolicy) === 'gated'
    const protectedFloorPoints = computeWalletTargetReserveCredits(localWalletPoints, payerType, input.laneQuotaPolicy)
    const result = evaluateWaterfallDeduction({
      amountPoints: input.amountPoints, isGatedLane, pools: input.pools ? [...dbPools, ...input.pools] : dbPools,
      localWalletPoints, protectedFloorPoints, allowProtectedFloorDraw: !isGatedLane,
    })
    for (const line of result.lines) {
      if (line.tier === 'local_wallet' || line.tier === 'platform_wallet' || line.poolDebitedPoints <= 0) continue
      await client.query(`UPDATE billing_subscriptions SET pool_points_used = pool_points_used + $2, worker_pool_used_points = worker_pool_used_points + $3, updated_at = NOW() WHERE id = $1`, [line.poolId, line.poolDebitedPoints, isGatedLane ? line.poolDebitedPoints : 0])
    }
    if (result.localWalletDebitedPoints > 0) {
      await client.query(`UPDATE credit_accounts SET balance_credits = balance_credits - $2, updated_at = NOW() WHERE subject = $1 AND balance_credits >= $2`, [input.walletSubject, result.localWalletDebitedPoints])
    }
    return result
  }

  recordWechatFingerprintBind(input: { ownerSubject: string; ilinkBotFingerprint: string | null | undefined }): Promise<WechatFingerprintCollisionResult> {
    return recordAndCheckIlinkBotFingerprintCollision(this.pool, { appId: this.appId, ownerSubject: input.ownerSubject, ilinkBotFingerprint: input.ilinkBotFingerprint, fingerprintSalt: this.fingerprintSalt }, this.env)
  }
}

export class PlatformSharedBillingAuthority extends StandaloneBillingAuthority {
  protected readonly storeClient: PlatformStoreClient | null
  protected readonly debitOutbox: BillingDebitOutboxService | null

  constructor(options: StandaloneBillingAuthorityOptions) {
    super({ ...options, mode: options.mode ?? 'platform_shared' })
    this.storeClient = options.storeClient ?? null
    this.debitOutbox = options.debitOutbox ?? null
  }

  override resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null): string | null {
    if (explicitStoreAccountId && /^acc_.+$/.test(explicitStoreAccountId)) return explicitStoreAccountId
    if (/^acc_.+$/.test(subject)) return subject
    return subject && !subject.startsWith('gst_') ? `acc_${subject}` : null
  }

  override getCheckoutLinks(input?: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null }): StoreCheckoutLinks | null {
    return this.storeClient ? this.storeClient.buildCheckoutLinks(input) : null
  }

  override invalidateStoreAccountCache(account: string): void { this.storeClient?.invalidateAccount(account) }

  protected async enqueueStoreUsageDebitTx(
    client: PoolClient,
    input: PrepareRemoteUsageDebitInput,
    storeAccountId: string,
    meters: ObjectiveMeterObservation[],
    protectedFloorPoints: number,
    localCoveredPoints?: number,
  ): Promise<string> {
    const idemKey = `usage:${input.projectId}:${input.idempotencyKey}`
    const enq = await enqueueBillingDebitTx(client, {
      idempotencyKey: idemKey, appId: this.appId, subject: input.subject, storeAccountId,
      billingAccountId: input.billingAccount.id, projectId: input.projectId, lane: input.lane,
      payload: {
        idempotencyKey: idemKey, account: storeAccountId, projectId: input.projectId, lane: input.lane,
        occurredAt: input.occurredAt, allowProtectedFloorDraw: !input.isGatedLane, protectedFloorPoints,
        ...(localCoveredPoints !== undefined ? { localCoveredPoints } : {}), meters,
      },
    })
    return enq.id
  }

  override async getSnapshotWithFreshness(
    subject: string,
    ctx: BillingAuthorityContext = {},
  ): Promise<{ snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; storeAccountId: string | null }> {
    const local = await this.readLocalLedgerState(subject, ctx)
    const storeAccountId = this.resolveStoreAccountId(subject, local.storeAccountId)
    const lookup = storeAccountId && this.storeClient ? await this.storeClient.getAccountSnapshot(storeAccountId, { bypassCache: ctx.bypassCache }) : null
    const storeSnap = lookup?.snapshot ?? null
    const freshness: StoreSnapshotFreshness = lookup?.freshness ?? {
      window: 'unavailable', ageMs: Number.POSITIVE_INFINITY, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: false, workerPolicy: 'fail_closed',
    }
    const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
    const pools = storeSnap ? sortBillingPools((storeSnap.pools ?? []).map(normalizeStoreQuotaPool)) : []
    const activePlan = storeSnap?.activePlan ?? null
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: ctx.isGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable: ctx.queryable ?? this.pool,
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
    const meters = buildObjectiveMetersFromUsage(input)
    const storeAccountId = this.resolveStoreAccountId(input.subject, input.billingAccount.storeAccountId)
    if (!storeAccountId || meters.length === 0) return emptyRemoteDebitResult('platform_shared', true, meters)
    const cachedBal = this.storeClient?.peekCachedSnapshot(storeAccountId)?.snapshot.wallet.balancePoints ?? 0
    const floor = computeWalletTargetReserveCredits(Math.max(0, Math.floor(cachedBal)), input.billingAccount.type, input.lanePolicy)
    const outboxId = await this.enqueueStoreUsageDebitTx(client, input, storeAccountId, meters, floor)
    return emptyRemoteDebitResult('platform_shared', true, meters, outboxId)
  }

  override async settleRemoteUsageDebitPostTx(outboxId: string | null): Promise<BillingOutboxDeliveryResult | null> {
    return outboxId && this.debitOutbox ? this.debitOutbox.deliverById(outboxId) : null
  }
}

export class HybridBillingAuthority extends PlatformSharedBillingAuthority {
  private readonly autoLinkOidcSubjects: boolean

  constructor(options: StandaloneBillingAuthorityOptions) {
    super({ ...options, mode: 'hybrid' })
    this.autoLinkOidcSubjects = Boolean(options.autoLinkOidcSubjects)
  }

  override resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null): string | null {
    if (explicitStoreAccountId && /^acc_.+$/.test(explicitStoreAccountId)) return explicitStoreAccountId
    if (/^acc_.+$/.test(subject)) return subject
    return this.autoLinkOidcSubjects && subject && !subject.startsWith('gst_') && !subject.startsWith('loc_') ? `acc_${subject}` : null
  }

  override async getSnapshotWithFreshness(
    subject: string,
    ctx: BillingAuthorityContext = {},
  ): Promise<{ snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; storeAccountId: string | null }> {
    const local = await this.readLocalLedgerState(subject, ctx)
    const storeAccountId = this.resolveStoreAccountId(subject, local.storeAccountId)
    const lookup = storeAccountId && this.storeClient ? await this.storeClient.getAccountSnapshot(storeAccountId, { bypassCache: ctx.bypassCache }) : null
    const storeSnap = lookup?.snapshot ?? null
    const freshness = lookup?.freshness ?? null
    const platformBalancePoints = storeSnap ? Math.max(0, Math.floor(Number(storeSnap.wallet?.balancePoints ?? 0))) : 0
    const storePools = storeSnap ? (storeSnap.pools ?? []).map(normalizeStoreQuotaPool) : []
    const localIds = new Set(local.pools.map((p) => p.poolId))
    const mergedPools = sortBillingPools([...local.pools, ...storePools.filter((p) => !localIds.has(p.poolId))])
    const remotePlan = storeSnap?.activePlan ?? null
    const activePlan = remotePlan && (!local.activePlan || rankActivePlan(remotePlan) > rankActivePlan(local.activePlan)) ? remotePlan : local.activePlan
    const entitlements = await this.entitlementsService.resolveForSubject({
      subject, isGuest: ctx.isGuest, isExplicitOperator: ctx.isExplicitOperator, billingAccountId: local.account?.id ?? null, queryable: ctx.queryable ?? this.pool,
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
    const isGated = input.lanePolicy.enabled && classifyLane(input.lane, input.lanePolicy) === 'gated'
    const localPoolRem = input.snapshot.pools.filter((p) => p.sourceAuthority === 'local' && p.unit === 'points' && !p.workerFrozenReason).reduce((s, p) => s + p.remainingAmount, 0)
    const localFloor = computeWalletTargetReserveCredits(input.snapshot.wallet.localBalancePoints, input.snapshot.payerType, input.lanePolicy)
    const localOk = isGated ? localPoolRem > 0 || input.snapshot.wallet.localBalancePoints - localFloor >= Math.max(1, input.lanePolicy.workerLeaseCredits) : localPoolRem > 0 || input.snapshot.wallet.localBalancePoints > 0
    if (localOk && input.freshness.window !== 'unavailable') {
      return { allowed: true, degraded: true, window: input.freshness.window, reason: 'hybrid_local_covered', workerQuotaState: 'available' }
    }
    return super.evaluateResilienceForLane(input)
  }

  override async prepareRemoteUsageDebitTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult> {
    const meters = buildObjectiveMetersFromUsage(input)
    const storeAccountId = this.resolveStoreAccountId(input.subject, input.billingAccount.storeAccountId)
    const canOverflow = Boolean(storeAccountId && this.storeClient && input.billingAccount.autoPlatformOverflow !== false)
    const subRes = await client.query(`SELECT * FROM billing_subscriptions WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW() ORDER BY period_end ASC, created_at ASC FOR UPDATE`, [input.billingAccount.id])
    const localPools = subRes.rows.map((r) => mapSubscriptionRowToQuotaPool(r, this.appId, this.catalogById).pool).filter((p) => p.unit === 'points')
    const walletRes = await client.query(`SELECT balance_credits FROM credit_accounts WHERE subject = $1 FOR UPDATE`, [input.walletSubject])
    const localBal = walletRes.rows[0] ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0)) : 0
    const cachedPlatformBal = canOverflow && storeAccountId ? Math.max(0, Math.floor(this.storeClient!.peekCachedSnapshot(storeAccountId)?.snapshot.wallet.balancePoints ?? 0)) : 0
    const protectedFloorPoints = computeWalletTargetReserveCredits(localBal + cachedPlatformBal, input.billingAccount.type, input.lanePolicy)
    const turnDue = Math.max(0, Math.floor(input.turnDueCredits))
    const localWf = evaluateWaterfallDeduction({
      amountPoints: turnDue, isGatedLane: input.isGatedLane, pools: localPools, localWalletPoints: localBal,
      platformWalletPoints: cachedPlatformBal, autoPlatformOverflow: canOverflow, protectedFloorPoints, allowProtectedFloorDraw: !input.isGatedLane,
    })

    let localPointsPoolDebited = 0
    for (const line of localWf.lines) {
      if (line.tier === 'local_wallet' || line.tier === 'platform_wallet' || line.poolDebitedPoints <= 0) continue
      await client.query(`UPDATE billing_subscriptions SET pool_points_used = pool_points_used + $2, worker_pool_used_points = worker_pool_used_points + $3, updated_at = NOW() WHERE id = $1`, [line.poolId, line.poolDebitedPoints, input.isGatedLane ? line.poolDebitedPoints : 0])
      localPointsPoolDebited += line.grossCoveredPoints
    }
    let localWalletCharged = 0
    let localWalletBalanceAfter = localBal
    let localLedgerEntryId: string | null = null
    if (localWf.localWalletDebitedPoints > 0) {
      const charged = await input.chargeLocalWalletTx(localWf.localWalletDebitedPoints, `Hybrid local wallet deduction (${input.projectId})`, `usage:${input.projectId}:${input.idempotencyKey}`)
      localWalletCharged = localWf.localWalletDebitedPoints
      localWalletBalanceAfter = charged.balanceAfter
      localLedgerEntryId = charged.entryId
    }
    const localCoveredPoints = localPointsPoolDebited + localWalletCharged
    const localRemainder = Math.max(0, turnDue - localCoveredPoints)
    const needsStoreOverflow = canOverflow && meters.length > 0 && (localRemainder > 0 || (turnDue === 0 && localCoveredPoints === 0))
    let outboxId: string | null = null
    let localWorkerArrearsDelta = 0
    if (needsStoreOverflow && storeAccountId) {
      outboxId = await this.enqueueStoreUsageDebitTx(client, input, storeAccountId, meters, Math.max(0, protectedFloorPoints - localWalletBalanceAfter), localCoveredPoints)
    } else if (localRemainder > 0 && input.isGatedLane) {
      localWorkerArrearsDelta = localRemainder
    }
    return {
      handled: true, authorityMode: 'hybrid', objectiveMeters: meters, outboxId, localPointsPoolDebited, localWalletCharged,
      localProtectedCharged: input.isGatedLane ? 0 : localWalletCharged, localGatedCharged: input.isGatedLane ? localWalletCharged : 0,
      localWorkerArrearsDelta, localWalletBalanceAfter, localLedgerEntryId,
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
