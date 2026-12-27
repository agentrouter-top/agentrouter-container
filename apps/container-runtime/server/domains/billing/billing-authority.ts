// Three-Mode BillingAuthority Seam (`standalone` | `platform_shared` | `hybrid`)
// + `StandaloneBillingAuthority` implemented cleanly on the local PostgreSQL/PGlite ledger.
// Produces one normalized `BillingSnapshot` v2.0 DTO consumed identically by PR #94 Dual-Pool,
// EntitlementsService v2, Watch enforcement, and V5 UI — with 4-tier priority deduction waterfall.
import type { Pool, PoolClient } from 'pg'
import {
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
  type PlanCatalogEntry,
  type PlanKind,
  type PlanScope,
  type PlanSnapshot,
  type PoolResetPolicy,
  type WaterfallDeductionResult,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { mapBillingAccountRow, toIso, toIsoOrNull } from '../shared/mappers.ts'
import { personalBillingAccountIdFor, type BillingAccountRow } from '../shared/types.ts'
import type { EntitlementsService } from './entitlements-service.ts'
import {
  resolveEffectiveLaneQuotaPolicy,
  type LaneQuotaPolicyOverride,
} from './lane-quota-policy.ts'
import { parseStoredPlanSnapshot } from './plan-catalog-repo.ts'
import {
  claimTrialGrant,
  recordAndCheckIlinkBotFingerprintCollision,
  type ClaimTrialGrantInput,
  type ClaimTrialGrantResult,
  type WechatFingerprintCollisionResult,
} from './trial-grants-repo.ts'
import { ensureUnifiedPlanSchema } from './unified-plan-schemas.ts'

export interface BillingAuthorityContext {
  appId?: string
  displayName?: string | null
  isGuest?: boolean
  isExplicitOperator?: boolean
  billingAccountId?: string | null
  queryable?: Pool | PoolClient
}

export interface EvaluateUsageDeductionInput {
  subject: string
  amountPoints: number
  lane: string
  billingAccountId?: string | null
  /** Optional pre-loaded snapshot (avoids duplicate DB round-trips inside callers). */
  snapshot?: BillingSnapshot
  /** Optional lane quota policy override (defaults to 5-tier resolved policy). */
  laneQuotaPolicy?: LaneQuotaPolicy
  /** Optional explicit extra pools (e.g. Store remote pools in `hybrid` / unit tests). */
  extraPools?: readonly BillingQuotaPool[]
  platformWalletPointsOverride?: number
}

export interface BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
  getBillingSnapshot(
    subject: string,
    ctx?: BillingAuthorityContext,
  ): Promise<BillingSnapshot>
  claimTrialGrant(
    input: Omit<ClaimTrialGrantInput, 'appId'> & { appId?: string },
  ): Promise<ClaimTrialGrantResult>
  evaluateUsageDeduction(
    input: EvaluateUsageDeductionInput,
  ): Promise<{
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
  }): Promise<WechatFingerprintCollisionResult>
}

export interface StandaloneBillingAuthorityOptions {
  pool: Pool
  appId: string
  mode?: BillingAuthorityMode
  entitlementsService: EntitlementsService
  planCatalog?: readonly PlanCatalogEntry[]
  usageQuotaPolicy?: () => import('@agentrouter-top/container-protocol').UsageQuotaPolicy | null
  laneQuotaEnvOverride?: LaneQuotaPolicyOverride | null
  fingerprintSalt?: string
  env?: Record<string, string | undefined>
}

function parsePlanScope(raw: unknown): PlanScope {
  const parsed = PlanScopeSchema.safeParse(raw)
  return parsed.success ? parsed.data : 'app_scoped'
}

function parsePlanKind(raw: unknown): PlanKind {
  const parsed = PlanKindSchema.safeParse(raw)
  return parsed.success ? parsed.data : 'monthly_pool'
}

function parseResetPolicy(raw: unknown): PoolResetPolicy {
  const parsed = PoolResetPolicySchema.safeParse(raw)
  return parsed.success ? parsed.data : 'monthly_cycle'
}

export function mapSubscriptionRowToQuotaPool(
  row: Record<string, unknown>,
  appId: string,
  catalogById?: ReadonlyMap<string, PlanCatalogEntry>,
): { pool: BillingQuotaPool; snapshot: PlanSnapshot | null } {
  const snapshot = parseStoredPlanSnapshot(row.plan_snapshot)
  const planId = String(row.plan_id)
  const catalogEntry = catalogById?.get(planId) ?? null

  const scope = snapshot?.scope ?? parsePlanScope(row.scope ?? catalogEntry?.scope)
  const planKind = snapshot?.planKind ?? parsePlanKind(row.plan_kind ?? catalogEntry?.planKind)
  const resetPolicy =
    snapshot?.resetPolicy ?? parseResetPolicy(row.reset_policy ?? catalogEntry?.resetPolicy)
  const poolUnitRaw = String(row.pool_unit ?? '')
  const poolPointsTotal = Math.max(0, Number(row.pool_points_total ?? snapshot?.poolPoints ?? 0))
  const poolPointsUsed = Math.max(0, Number(row.pool_points_used ?? 0))
  const unit: 'points' | 'billable_tokens' =
    poolUnitRaw === 'points' || poolPointsTotal > 0 ? 'points' : 'billable_tokens'

  const totalAmount =
    unit === 'points'
      ? poolPointsTotal
      : Math.max(0, Number(row.monthly_tokens_total ?? snapshot?.monthlyTokens ?? 0))
  const usedAmount =
    unit === 'points' ? poolPointsUsed : Math.max(0, Number(row.monthly_tokens_used ?? 0))
  const remainingAmount = Math.max(0, totalAmount - usedAmount)

  const rawWorkerCap =
    row.worker_pool_cap_points !== null && row.worker_pool_cap_points !== undefined
      ? Number(row.worker_pool_cap_points)
      : (snapshot?.workerPoolCapPoints ?? catalogEntry?.workerPoolCapPoints ?? null)
  const workerPoolCapAmount =
    rawWorkerCap !== null && Number.isFinite(rawWorkerCap) && rawWorkerCap >= 0
      ? Math.floor(rawWorkerCap)
      : null
  const workerPoolUsedAmount = Math.max(0, Number(row.worker_pool_used_points ?? 0))
  const workerFrozenReason =
    typeof row.worker_frozen_reason === 'string' && row.worker_frozen_reason.trim()
      ? row.worker_frozen_reason.trim()
      : typeof row.abuse_flag === 'string' && row.abuse_flag.trim()
        ? row.abuse_flag.trim()
        : null

  const dailyCapByApp = snapshot?.dailyCapByApp ?? catalogEntry?.dailyCapByApp ?? {}
  const appBurnMultiplierMap = snapshot?.appBurnMultiplier ?? catalogEntry?.appBurnMultiplier ?? {}
  const dailyAppCapPoints =
    Object.prototype.hasOwnProperty.call(dailyCapByApp, appId)
      ? Math.max(0, Math.floor(dailyCapByApp[appId]!))
      : null
  const appBurnMultiplier =
    Object.prototype.hasOwnProperty.call(appBurnMultiplierMap, appId)
      ? appBurnMultiplierMap[appId]!
      : 1.0

  const pool: BillingQuotaPool = {
    poolId: String(row.id),
    sourceAuthority: 'local',
    scope,
    planKind,
    planId,
    planLabel: String(row.plan_label ?? snapshot?.label ?? planId),
    priority: resolvePoolPriority(scope, planKind),
    unit,
    totalAmount,
    usedAmount,
    remainingAmount,
    resetPolicy,
    nextResetAt: toIsoOrNull(row.next_reset_at),
    expiresAt: toIsoOrNull(row.period_end),
    appBurnMultiplier,
    dailyAppCapPoints,
    dailyAppUsedPoints: 0,
    softSpillOnLimit: planKind === 'daily_pass_compat' || resetPolicy === 'daily_soft_spill' || true,
    workerPoolCapAmount,
    workerPoolUsedAmount,
    workerFrozenReason,
  }
  return { pool, snapshot }
}

export class StandaloneBillingAuthority implements BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
  private readonly pool: Pool
  private readonly entitlementsService: EntitlementsService
  private readonly planCatalog: readonly PlanCatalogEntry[]
  private readonly catalogById: Map<string, PlanCatalogEntry>
  private readonly getUsageQuotaPolicy: () =>
    | import('@agentrouter-top/container-protocol').UsageQuotaPolicy
    | null
  private readonly laneQuotaEnvOverride: LaneQuotaPolicyOverride | null
  private readonly fingerprintSalt?: string
  private readonly env?: Record<string, string | undefined>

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

  private async resolveAccountRow(
    queryable: Pool | PoolClient,
    subject: string,
    billingAccountIdOverride?: string | null,
  ): Promise<{
    account: BillingAccountRow | null
    storeAccountId: string | null
    autoPlatformOverflow: boolean
  }> {
    if (billingAccountIdOverride) {
      const ovRes = await queryable.query(
        `SELECT a.*
         FROM billing_accounts a
         LEFT JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1
           AND (
             (a.type = 'personal' AND a.wallet_subject = $2)
             OR (a.type = 'organization' AND m.status = 'active')
           )
         LIMIT 1`,
        [billingAccountIdOverride, subject],
      )
      if (ovRes.rows[0]) {
        const r = ovRes.rows[0]
        return {
          account: mapBillingAccountRow(r),
          storeAccountId: typeof r.store_account_id === 'string' ? r.store_account_id : null,
          autoPlatformOverflow: r.auto_platform_overflow !== false,
        }
      }
    }

    const ctxRes = await queryable.query(
      `SELECT a.*
       FROM user_billing_context u
       INNER JOIN billing_accounts a ON a.id = u.active_billing_account_id
       LEFT JOIN billing_account_members m
         ON m.billing_account_id = a.id AND m.subject = $1
       WHERE u.subject = $1
         AND (
           (a.type = 'personal' AND a.wallet_subject = $1)
           OR (a.type = 'organization' AND m.status = 'active')
         )
       LIMIT 1`,
      [subject],
    )
    if (ctxRes.rows[0]) {
      const r = ctxRes.rows[0]
      return {
        account: mapBillingAccountRow(r),
        storeAccountId: typeof r.store_account_id === 'string' ? r.store_account_id : null,
        autoPlatformOverflow: r.auto_platform_overflow !== false,
      }
    }

    const persRes = await queryable.query(
      `SELECT * FROM billing_accounts WHERE type = 'personal' AND wallet_subject = $1 LIMIT 1`,
      [subject],
    )
    if (persRes.rows[0]) {
      const r = persRes.rows[0]
      return {
        account: mapBillingAccountRow(r),
        storeAccountId: typeof r.store_account_id === 'string' ? r.store_account_id : null,
        autoPlatformOverflow: r.auto_platform_overflow !== false,
      }
    }
    return { account: null, storeAccountId: null, autoPlatformOverflow: true }
  }

  async getBillingSnapshot(
    subject: string,
    ctx: BillingAuthorityContext = {},
  ): Promise<BillingSnapshot> {
    await ensureUnifiedPlanSchema(this.pool)
    const queryable = ctx.queryable ?? this.pool
    const appId = ctx.appId?.trim() || this.appId
    const { account, storeAccountId, autoPlatformOverflow } = await this.resolveAccountRow(
      queryable,
      subject,
      ctx.billingAccountId,
    )
    const billingAccountId = account?.id ?? personalBillingAccountIdFor(subject)
    const walletSubject = account?.walletSubject ?? subject
    const payerType = account?.type ?? 'personal'

    const walletRes = await queryable.query(
      `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1 LIMIT 1`,
      [walletSubject],
    )
    const localBalancePoints = walletRes.rows[0]
      ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0))
      : 0
    const heldPoints = walletRes.rows[0]
      ? Math.max(0, Number(walletRes.rows[0].held_credits ?? 0))
      : 0

    const subRes = await queryable.query(
      `SELECT *
       FROM billing_subscriptions
       WHERE billing_account_id = $1
         AND status = 'active'
         AND period_end > NOW()
       ORDER BY period_end ASC, created_at ASC`,
      [billingAccountId],
    )

    const pools: BillingQuotaPool[] = []
    let primarySubRow: Record<string, unknown> | null = null
    let primarySnapshot: PlanSnapshot | null = null
    let primaryRank = -1

    for (const row of subRes.rows) {
      const mapped = mapSubscriptionRowToQuotaPool(row, appId, this.catalogById)
      pools.push(mapped.pool)

      const isTrial =
        mapped.pool.planKind === 'trial_welcome' || mapped.pool.planKind === 'referral_trial'
      const tierOrder = mapped.snapshot?.tierOrder ?? this.catalogById.get(mapped.pool.planId)?.tierOrder ?? 0
      const rank = (isTrial ? 0 : 1000) + tierOrder
      if (rank >= primaryRank) {
        primaryRank = rank
        primarySubRow = row
        primarySnapshot = mapped.snapshot
      }
    }

    pools.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority
      const expA = a.expiresAt ? Date.parse(a.expiresAt) : Number.MAX_SAFE_INTEGER
      const expB = b.expiresAt ? Date.parse(b.expiresAt) : Number.MAX_SAFE_INTEGER
      if (expA !== expB) return expA - expB
      return a.poolId.localeCompare(b.poolId)
    })

    const resolvedEntitlements = await this.entitlementsService.resolveForSubject({
      subject,
      isGuest: ctx.isGuest,
      isExplicitOperator: ctx.isExplicitOperator,
      billingAccountId: account?.id ?? null,
      queryable,
    })

    let activePlan: BillingSnapshot['activePlan'] = null
    if (primarySubRow) {
      const planId = String(primarySubRow.plan_id)
      const catalogEntry = this.catalogById.get(planId) ?? null
      const scope = primarySnapshot?.scope ?? parsePlanScope(primarySubRow.scope ?? catalogEntry?.scope)
      const planKind =
        primarySnapshot?.planKind ?? parsePlanKind(primarySubRow.plan_kind ?? catalogEntry?.planKind)
      activePlan = {
        subscriptionId: String(primarySubRow.id),
        planId,
        planLabel: String(primarySubRow.plan_label ?? primarySnapshot?.label ?? planId),
        scope,
        planKind,
        tierOrder: primarySnapshot?.tierOrder ?? catalogEntry?.tierOrder ?? 0,
        periodStart: toIso(primarySubRow.period_start),
        periodEnd: toIsoOrNull(primarySubRow.period_end),
        workerFrozenReason:
          typeof primarySubRow.worker_frozen_reason === 'string' &&
          primarySubRow.worker_frozen_reason.trim()
            ? primarySubRow.worker_frozen_reason.trim()
            : null,
        entitlementsSnapshot: primarySnapshot?.entitlements ?? catalogEntry?.entitlements ?? {},
        laneQuotaPolicySnapshot:
          primarySnapshot?.laneQuotaPolicy ?? catalogEntry?.laneQuotaPolicy ?? null,
      }
    }

    const nowMs = Date.now()
    const fetchedAt = new Date(nowMs).toISOString()
    const staleAfterAt = new Date(nowMs + 15_000).toISOString()

    return BillingSnapshotSchema.parse({
      schemaVersion: '2.0',
      authorityMode: this.mode,
      appId,
      subject,
      storeAccountId: storeAccountId && /^acc_.+$/.test(storeAccountId) ? storeAccountId : null,
      billingAccountId,
      payerType,
      currency: 'CNY',
      pointsPerYuan: 100,
      wallet: {
        localBalancePoints,
        platformBalancePoints: 0,
        effectiveTotalBalancePoints: localBalancePoints,
        heldPoints,
        autoPlatformOverflow,
      },
      pools,
      activePlan,
      entitlements: {
        planId: resolvedEntitlements.planId,
        planName: resolvedEntitlements.planName,
        isOperator: resolvedEntitlements.isOperator,
        values: resolvedEntitlements.values,
        sources: resolvedEntitlements.sources,
        upgradePathByFeature: resolvedEntitlements.upgradePathByFeature,
      },
      syncMeta: {
        fetchedAt,
        staleAfterAt,
        degraded: false,
        authoritativeSource: this.mode === 'hybrid' ? 'hybrid_merged' : 'local_pg',
      },
    })
  }

  claimTrialGrant(
    input: Omit<ClaimTrialGrantInput, 'appId'> & { appId?: string },
  ): Promise<ClaimTrialGrantResult> {
    return claimTrialGrant(
      this.pool,
      {
        ...input,
        appId: input.appId?.trim() || this.appId,
        fingerprintSalt: input.fingerprintSalt ?? this.fingerprintSalt,
      },
      { env: this.env, catalogEntries: this.planCatalog },
    )
  }

  async evaluateUsageDeduction(input: EvaluateUsageDeductionInput): Promise<{
    snapshot: BillingSnapshot
    deduction: WaterfallDeductionResult
    laneQuotaPolicy: LaneQuotaPolicy
    protectedFloorPoints: number
  }> {
    const snapshot =
      input.snapshot ??
      (await this.getBillingSnapshot(input.subject, {
        billingAccountId: input.billingAccountId,
      }))

    const laneQuotaPolicy =
      input.laneQuotaPolicy ??
      resolveEffectiveLaneQuotaPolicy({
        usageQuotaPolicy: this.getUsageQuotaPolicy(),
        envOverride: this.laneQuotaEnvOverride,
        activePlanId: snapshot.activePlan?.planId ?? null,
        activePlanLaneQuotaPolicy: snapshot.activePlan?.laneQuotaPolicySnapshot ?? null,
      }).policy

    const laneClass = classifyLane(input.lane, laneQuotaPolicy)
    const isGatedLane = laneQuotaPolicy.enabled && laneClass === 'gated'
    const platformBal =
      input.platformWalletPointsOverride !== undefined
        ? Math.max(0, Math.floor(input.platformWalletPointsOverride))
        : snapshot.wallet.platformBalancePoints
    const combinedWallet = snapshot.wallet.localBalancePoints + (snapshot.wallet.autoPlatformOverflow ? platformBal : 0)
    const protectedFloorPoints = computeWalletTargetReserveCredits(
      combinedWallet,
      snapshot.payerType,
      laneQuotaPolicy,
    )

    const mergedPools = input.extraPools
      ? [...snapshot.pools, ...input.extraPools]
      : snapshot.pools

    const deduction = evaluateWaterfallDeduction({
      amountPoints: input.amountPoints,
      isGatedLane,
      pools: mergedPools,
      localWalletPoints: snapshot.wallet.localBalancePoints,
      platformWalletPoints: platformBal,
      autoPlatformOverflow: snapshot.wallet.autoPlatformOverflow,
      protectedFloorPoints,
      allowProtectedFloorDraw: !isGatedLane,
    })

    return {
      snapshot,
      deduction,
      laneQuotaPolicy,
      protectedFloorPoints,
    }
  }

  /**
   * Transactionally applies the 4-tier points waterfall onto local `billing_subscriptions`
   * (updating `pool_points_used` & `worker_pool_used_points`) and local `credit_accounts`.
   */
  async applyUsageDeductionTx(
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
  ): Promise<WaterfallDeductionResult> {
    const subRes = await client.query(
      `SELECT *
       FROM billing_subscriptions
       WHERE billing_account_id = $1 AND status = 'active' AND period_end > NOW()
       ORDER BY period_end ASC, created_at ASC
       FOR UPDATE`,
      [input.billingAccountId],
    )
    const walletRes = await client.query(
      `SELECT balance_credits FROM credit_accounts WHERE subject = $1 FOR UPDATE`,
      [input.walletSubject],
    )
    const localWalletPoints = walletRes.rows[0]
      ? Math.max(0, Number(walletRes.rows[0].balance_credits ?? 0))
      : 0
    const accRes = await client.query(`SELECT type FROM billing_accounts WHERE id = $1`, [
      input.billingAccountId,
    ])
    const payerType = accRes.rows[0]?.type === 'organization' ? 'organization' : 'personal'

    const dbPools = subRes.rows.map(
      (r) => mapSubscriptionRowToQuotaPool(r, this.appId, this.catalogById).pool,
    )
    const pools = input.pools ? [...dbPools, ...input.pools] : dbPools
    const isGatedLane =
      input.laneQuotaPolicy.enabled && classifyLane(input.lane, input.laneQuotaPolicy) === 'gated'
    const protectedFloorPoints = computeWalletTargetReserveCredits(
      localWalletPoints,
      payerType,
      input.laneQuotaPolicy,
    )

    const result = evaluateWaterfallDeduction({
      amountPoints: input.amountPoints,
      isGatedLane,
      pools,
      localWalletPoints,
      protectedFloorPoints,
      allowProtectedFloorDraw: !isGatedLane,
    })

    for (const line of result.lines) {
      if (line.tier === 'local_wallet' || line.tier === 'platform_wallet') continue
      if (line.poolDebitedPoints <= 0) continue
      await client.query(
        `UPDATE billing_subscriptions
         SET pool_points_used = pool_points_used + $2,
             worker_pool_used_points = worker_pool_used_points + $3,
             updated_at = NOW()
         WHERE id = $1`,
        [line.poolId, line.poolDebitedPoints, isGatedLane ? line.poolDebitedPoints : 0],
      )
    }

    if (result.localWalletDebitedPoints > 0) {
      await client.query(
        `UPDATE credit_accounts
         SET balance_credits = balance_credits - $2,
             updated_at = NOW()
         WHERE subject = $1 AND balance_credits >= $2`,
        [input.walletSubject, result.localWalletDebitedPoints],
      )
    }

    return result
  }

  recordWechatFingerprintBind(input: {
    ownerSubject: string
    ilinkBotFingerprint: string | null | undefined
  }): Promise<WechatFingerprintCollisionResult> {
    return recordAndCheckIlinkBotFingerprintCollision(
      this.pool,
      {
        appId: this.appId,
        ownerSubject: input.ownerSubject,
        ilinkBotFingerprint: input.ilinkBotFingerprint,
        fingerprintSalt: this.fingerprintSalt,
      },
      this.env,
    )
  }
}

export function createBillingAuthority(
  options: StandaloneBillingAuthorityOptions,
): BillingAuthority {
  return new StandaloneBillingAuthority({
    ...options,
    mode: options.mode ?? 'standalone',
  })
}

export async function runStandaloneUsageDeduction(
  pool: Pool,
  authority: BillingAuthority,
  input: Parameters<BillingAuthority['applyUsageDeductionTx']>[1],
): Promise<WaterfallDeductionResult> {
  return withTransaction(pool, (client) => authority.applyUsageDeductionTx(client, input))
}
