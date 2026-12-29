// Shared interfaces, normalized snapshot builder, account/guest lookup helpers,
// and bounded-concurrency utility for the three-mode BillingAuthority family.
import type { Pool, PoolClient } from 'pg'
import {
  BillingSnapshotSchema,
  type BillingAuthorityMode,
  type BillingQuotaPool,
  type BillingSnapshot,
  type LaneQuotaPolicy,
  type PlanCatalogEntry,
  type Soft5hPaceAdvisoryConfig,
  type UsageQuotaPolicy,
  type WaterfallDeductionResult,
  type WorkerQuotaState,
} from '@agentrouter-top/container-protocol'
import { mapBillingAccountRow } from '../../shared/mappers.ts'
import type { BillingAccountRow } from '../../shared/types.ts'
import type { PrepareRemoteUsageDebitInput, PrepareRemoteUsageDebitResult } from '../billing-authority-helpers.ts'
import type { BillingDebitOutboxService, BillingOutboxDeliveryResult } from '../billing-debit-outbox.ts'
import type { EntitlementsService, ResolvedAccountEntitlementsSnapshot } from '../entitlements-service.ts'
import type { LaneQuotaPolicyOverride } from '../lane-quota-policy.ts'
import type {
  PlatformStoreClient,
  StoreCheckoutLinks,
  StoreResilienceWindow,
  StoreSnapshotFreshness,
} from '../platform-store-client.ts'
import type { MappedStoreCatalogResult } from '../store-catalog-mapper.ts'
import type { StoreEntitlementWebhookConfig } from '../store-entitlement-receiver.ts'
import type {
  ClaimTrialGrantInput,
  ClaimTrialGrantResult,
  WechatFingerprintCollisionResult,
} from '../trial-grants-repo.ts'

export const DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY = 4

export async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  const normalized = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1
  const limit = Math.max(1, Math.min(normalized || 1, items.length))
  let nextIndex = 0
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) return
      await worker(items[idx]!)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
}

export interface BillingAuthorityContext {
  appId?: string; displayName?: string | null; isGuest?: boolean; isExplicitOperator?: boolean
  billingAccountId?: string | null; queryable?: Pool | PoolClient; bypassCache?: boolean
}
export interface EvaluateUsageDeductionInput {
  subject: string; amountPoints: number; lane: string; billingAccountId?: string | null
  snapshot?: BillingSnapshot; laneQuotaPolicy?: LaneQuotaPolicy
  extraPools?: readonly BillingQuotaPool[]; platformWalletPointsOverride?: number
}
export interface BillingResilienceDecision {
  allowed: boolean; degraded: boolean; window: StoreResilienceWindow | 'local'
  reason: string; workerQuotaState: WorkerQuotaState
}
export type RemoteSnapshotWithFreshness = {
  snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null; storeAccountId: string | null
}

export interface BillingAuthority {
  readonly mode: BillingAuthorityMode
  readonly appId: string
  readonly storeTierMetersEnabled: boolean
  readonly soft5hPaceConfig: Soft5hPaceAdvisoryConfig
  isWalletDrawAllowed(): boolean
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
    snapshot: BillingSnapshot; freshness: StoreSnapshotFreshness | null
    lane: string; lanePolicy: LaneQuotaPolicy; activeLeasedCredits?: number
  }): BillingResilienceDecision
  getCheckoutLinks(input?: {
    offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null; allowWalletDraw?: boolean
  }): StoreCheckoutLinks | null
  getLiveStoreCatalog?(input?: {
    subject?: string | null; isGuest?: boolean; returnUrl?: string | null; creditsPerYuan?: number; bypassCache?: boolean
  }): Promise<MappedStoreCatalogResult | null>
  invalidateStoreAccountCache(account: string): void
  getStoreEntitlementWebhookConfig(): StoreEntitlementWebhookConfig
  resolveStoreAccountId(subject: string, explicitStoreAccountId?: string | null, isGuest?: boolean): string | null
  prepareRemoteUsageDebitTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult>
  applyStandalonePointsUsageTx(client: PoolClient, input: PrepareRemoteUsageDebitInput): Promise<PrepareRemoteUsageDebitResult>
  settleRemoteUsageDebitPostTx(outboxIds: string | readonly string[] | null): Promise<BillingOutboxDeliveryResult | null>
  settleRemoteWorkerArrears(input: {
    projectId: string; subject: string; billingAccountId: string; storeAccountId?: string | null
    arrearsCredits: number; lanePolicy: LaneQuotaPolicy; snapshot: BillingSnapshot
  }): Promise<{ settledPoints: number; receiptId: string | null }>
  claimTrialGrant(input: Omit<ClaimTrialGrantInput, 'appId'> & { appId?: string }): Promise<ClaimTrialGrantResult>
  evaluateUsageDeduction(input: EvaluateUsageDeductionInput): Promise<{
    snapshot: BillingSnapshot; deduction: WaterfallDeductionResult
    laneQuotaPolicy: LaneQuotaPolicy; protectedFloorPoints: number
  }>
  applyUsageDeductionTx(
    client: PoolClient,
    input: {
      subject: string; billingAccountId: string; walletSubject: string; amountPoints: number
      lane: string; idempotencyKey: string; projectId?: string | null
      laneQuotaPolicy: LaneQuotaPolicy; pools?: readonly BillingQuotaPool[]
    },
  ): Promise<WaterfallDeductionResult>
  recordWechatFingerprintBind(input: {
    ownerSubject: string; ilinkBotFingerprint: string | null | undefined
    ilinkUserFingerprint?: string | null; additionalFingerprints?: readonly string[]
  }): Promise<WechatFingerprintCollisionResult>
}

export interface StandaloneBillingAuthorityOptions {
  pool: Pool; appId: string; mode?: BillingAuthorityMode
  entitlementsService: EntitlementsService; planCatalog?: readonly PlanCatalogEntry[]
  usageQuotaPolicy?: () => UsageQuotaPolicy | null; laneQuotaEnvOverride?: LaneQuotaPolicyOverride | null
  fingerprintSalt?: string; env?: Record<string, string | undefined>
  storeClient?: PlatformStoreClient | null; debitOutbox?: BillingDebitOutboxService | null
  autoLinkOidcSubjects?: boolean; storeTierMetersEnabled?: boolean; allowWalletDraw?: boolean
}

export interface NormalizedSnapshotBuildInput {
  authorityMode: BillingAuthorityMode; appId: string; subject: string; storeAccountId: string | null
  billingAccountId: string; payerType: 'personal' | 'organization'; localBalancePoints: number
  platformBalancePoints: number; effectiveTotalBalancePoints: number; heldPoints: number
  autoPlatformOverflow: boolean; allowWalletDraw?: boolean; pools: BillingQuotaPool[]; activePlan: BillingSnapshot['activePlan']
  entitlements: ResolvedAccountEntitlementsSnapshot; fetchedAt: string; staleAfterAt: string
  degraded: boolean; authoritativeSource: BillingSnapshot['syncMeta']['authoritativeSource']
}

export function buildNormalizedBillingSnapshot(input: NormalizedSnapshotBuildInput): BillingSnapshot {
  return BillingSnapshotSchema.parse({
    schemaVersion: '2.0', authorityMode: input.authorityMode, appId: input.appId, subject: input.subject,
    storeAccountId: input.storeAccountId, billingAccountId: input.billingAccountId, payerType: input.payerType,
    currency: 'CNY', pointsPerYuan: 100,
    wallet: {
      localBalancePoints: input.localBalancePoints, platformBalancePoints: input.platformBalancePoints,
      effectiveTotalBalancePoints: input.effectiveTotalBalancePoints, heldPoints: input.heldPoints, autoPlatformOverflow: input.autoPlatformOverflow,
      allowWalletDraw: input.allowWalletDraw !== false,
    },
    pools: input.pools, activePlan: input.activePlan,
    entitlements: {
      planId: input.entitlements.planId, planName: input.entitlements.planName, isOperator: input.entitlements.isOperator,
      values: input.entitlements.values, sources: input.entitlements.sources, upgradePathByFeature: input.entitlements.upgradePathByFeature,
    },
    syncMeta: { fetchedAt: input.fetchedAt, staleAfterAt: input.staleAfterAt, degraded: input.degraded, authoritativeSource: input.authoritativeSource },
  })
}

export function extractBillingAccountMeta(row: Record<string, unknown> | undefined) {
  if (!row) return { account: null as BillingAccountRow | null, storeAccountId: null as string | null, autoPlatformOverflow: true }
  return {
    account: mapBillingAccountRow(row),
    storeAccountId: typeof row.store_account_id === 'string' && /^acc_.+$/.test(row.store_account_id) ? row.store_account_id : null,
    autoPlatformOverflow: row.auto_platform_overflow !== false,
  }
}

export async function resolveBillingAccountRow(queryable: Pool | PoolClient, subject: string, billingAccountIdOverride?: string | null) {
  if (billingAccountIdOverride) {
    const ov = await queryable.query(
      `SELECT a.* FROM billing_accounts a LEFT JOIN billing_account_members m ON m.billing_account_id = a.id AND m.subject = $2
       WHERE a.id = $1 AND ((a.type = 'personal' AND a.wallet_subject = $2) OR (a.type = 'organization' AND m.status = 'active')) LIMIT 1`,
      [billingAccountIdOverride, subject],
    )
    if (ov.rows[0]) return extractBillingAccountMeta(ov.rows[0])
  }
  const ctx = await queryable.query(
    `SELECT a.* FROM user_billing_context u INNER JOIN billing_accounts a ON a.id = u.active_billing_account_id
     LEFT JOIN billing_account_members m ON m.billing_account_id = a.id AND m.subject = $1
     WHERE u.subject = $1 AND ((a.type = 'personal' AND a.wallet_subject = $1) OR (a.type = 'organization' AND m.status = 'active')) LIMIT 1`,
    [subject],
  )
  if (ctx.rows[0]) return extractBillingAccountMeta(ctx.rows[0])
  const pers = await queryable.query(
    `SELECT * FROM billing_accounts
     WHERE type = 'personal' AND (wallet_subject = $1 OR store_account_id = $1)
     ORDER BY CASE WHEN wallet_subject = $1 THEN 0 ELSE 1 END
     LIMIT 1`,
    [subject],
  )
  return extractBillingAccountMeta(pers.rows[0])
}

export async function resolveEffectiveIsGuestRow(queryable: Pool | PoolClient, subject: string, explicitIsGuest?: boolean): Promise<boolean> {
  if (explicitIsGuest !== undefined) return explicitIsGuest
  if (!subject.startsWith('gst_')) return false
  try {
    const r = await queryable.query(`SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`, [subject])
    return r.rows.length === 0
  } catch { return true }
}
