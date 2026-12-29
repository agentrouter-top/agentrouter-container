// Maps live `agentrouter-store` `?includeCatalog=1` FulfillableOffer DTOs into
// NormalizedMonthlyPlan and PlanCatalogEntry records with ZERO hardcoded prices.
import type {
  EntitlementMap,
  PlanCatalogEntry,
  PlanKind,
  PlanScope,
  PoolResetPolicy,
} from '@agentrouter-top/container-protocol'
import type { NormalizedMonthlyPlan } from './entitlements/types-and-presets.ts'
import type { PlatformStoreClient } from './platform-store-client.ts'

export interface StoreLiveCatalogOffer {
  offerId: string
  revision?: string
  title: string
  amountFen: number
  points: number
  days: number
  reset?: string
  scope?: string
  planKind?: string
  workerPoolCapPoints?: number | null
  windowSeconds?: number | null
  windowCapPoints?: number | null
  walletOverflow?: boolean
  entitlements?: Record<string, unknown>
  allowedApps?: '*' | string[]
  dailyCapByApp?: Record<string, number>
  appBurnMultiplier?: Record<string, number>
}

export interface StoreLiveCatalogPlan extends NormalizedMonthlyPlan {
  offerId: string
  revision: string
  monthlyPrice: number
  checkoutUrl?: string | null
  source: 'store_live'
}

export interface MappedStoreCatalogResult {
  plans: StoreLiveCatalogPlan[]
  planCatalog: PlanCatalogEntry[]
  source: 'store_live'
}

const VALID_PLAN_KINDS = new Set<PlanKind>([
  'trial_welcome',
  'referral_trial',
  'monthly_pool',
  'weekly_rolling',
  'project_pack',
  'daily_pass_compat',
])

function mapStoreResetToPolicy(reset: string | undefined): PoolResetPolicy {
  switch ((reset ?? '').trim().toLowerCase()) {
    case 'weekly':
    case 'weekly_rolling':
      return 'weekly_rolling'
    case 'monthly':
    case 'monthly_cycle':
      return 'monthly_cycle'
    case 'daily':
    case 'daily_soft_spill':
      return 'daily_soft_spill'
    case 'never':
      return 'never'
    default:
      return 'monthly_cycle'
  }
}

function formatResetLabel(policy: PoolResetPolicy): string {
  switch (policy) {
    case 'weekly_rolling':
      return '按周滚动重置'
    case 'daily_soft_spill':
      return '按日滚动刷新'
    case 'monthly_cycle':
      return '按周期刷新'
    case 'never':
      return '有效期内一次可用'
  }
}

function sanitizeEntitlementMap(raw: unknown): EntitlementMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: EntitlementMap = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean' || typeof v === 'string') {
      out[k] = v
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    } else if (Array.isArray(v) && v.every((item) => typeof item === 'string')) {
      out[k] = [...v]
    }
  }
  return out
}

function parseRawOffer(raw: unknown): StoreLiveCatalogOffer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const offerId = typeof r.offerId === 'string' ? r.offerId.trim() : ''
  const title = typeof r.title === 'string' ? r.title.trim() : ''
  const amountFen = Number(r.amountFen)
  const points = Number(r.points)
  const days = Number(r.days)
  if (!offerId || !title || !Number.isFinite(amountFen) || amountFen < 0) return null
  if (!Number.isFinite(points) || points < 0 || !Number.isFinite(days) || days < 1) return null
  return {
    offerId,
    revision: typeof r.revision === 'string' && r.revision.trim() ? r.revision.trim() : 'r1',
    title,
    amountFen: Math.round(amountFen),
    points: Math.floor(points),
    days: Math.floor(days),
    reset: typeof r.reset === 'string' ? r.reset : undefined,
    scope: typeof r.scope === 'string' ? r.scope : undefined,
    planKind: typeof r.planKind === 'string' ? r.planKind : undefined,
    workerPoolCapPoints:
      r.workerPoolCapPoints !== null && r.workerPoolCapPoints !== undefined && Number.isFinite(Number(r.workerPoolCapPoints))
        ? Math.max(0, Math.floor(Number(r.workerPoolCapPoints)))
        : null,
    windowSeconds:
      r.windowSeconds !== null && r.windowSeconds !== undefined && Number.isFinite(Number(r.windowSeconds))
        ? Math.max(1, Math.floor(Number(r.windowSeconds)))
        : null,
    windowCapPoints:
      r.windowCapPoints !== null && r.windowCapPoints !== undefined && Number.isFinite(Number(r.windowCapPoints))
        ? Math.max(0, Math.floor(Number(r.windowCapPoints)))
        : null,
    walletOverflow: r.walletOverflow !== false,
    entitlements:
      r.entitlements && typeof r.entitlements === 'object' && !Array.isArray(r.entitlements)
        ? (r.entitlements as Record<string, unknown>)
        : undefined,
    allowedApps:
      r.allowedApps === '*'
        ? '*'
        : Array.isArray(r.allowedApps) && r.allowedApps.every((item) => typeof item === 'string')
          ? (r.allowedApps as string[])
          : undefined,
    dailyCapByApp:
      r.dailyCapByApp && typeof r.dailyCapByApp === 'object' && !Array.isArray(r.dailyCapByApp)
        ? (r.dailyCapByApp as Record<string, number>)
        : undefined,
    appBurnMultiplier:
      r.appBurnMultiplier && typeof r.appBurnMultiplier === 'object' && !Array.isArray(r.appBurnMultiplier)
        ? (r.appBurnMultiplier as Record<string, number>)
        : undefined,
  }
}

export function mapStoreCatalogToPlansAndEntries(
  rawCatalog: readonly unknown[],
  options: {
    creditsPerYuan?: number
    checkoutBuilder?: (offerId: string, revision: string) => string | null
  } = {},
): MappedStoreCatalogResult {
  const creditsPerYuan = Math.max(1, Math.floor(options.creditsPerYuan ?? 100))
  const parsed = rawCatalog
    .map(parseRawOffer)
    .filter((item): item is StoreLiveCatalogOffer => item !== null)
    .sort((a, b) => a.amountFen - b.amountFen || a.points - b.points || a.offerId.localeCompare(b.offerId))

  const plans: StoreLiveCatalogPlan[] = []
  const planCatalog: PlanCatalogEntry[] = []

  for (let i = 0; i < parsed.length; i += 1) {
    const offer = parsed[i]!
    const revision = offer.revision ?? 'r1'
    const resetPolicy = mapStoreResetToPolicy(offer.reset)
    const scope: PlanScope = offer.scope === 'app_scoped' ? 'app_scoped' : 'platform_universal'
    const rawKind = offer.planKind as PlanKind | undefined
    const planKind: PlanKind =
      rawKind && VALID_PLAN_KINDS.has(rawKind)
        ? rawKind
        : resetPolicy === 'never'
          ? 'project_pack'
          : resetPolicy === 'weekly_rolling'
            ? 'weekly_rolling'
            : resetPolicy === 'daily_soft_spill'
              ? 'daily_pass_compat'
              : 'monthly_pool'
    const tierOrder = (i + 1) * 10
    const priceYuan = Math.round(offer.amountFen / 100)
    const priceCredits = Math.max(0, Math.round((offer.amountFen / 100) * creditsPerYuan))
    const monthlyTokens = Math.max(1, offer.points > 0 ? offer.points * 100 : 1_000)
    const entitlements = sanitizeEntitlementMap(offer.entitlements)
    const resetLabel = formatResetLabel(resetPolicy)
    const scopeLabel = scope === 'app_scoped' ? '专属应用套餐' : '全平台通用套餐'
    const summary = `${offer.days} 天有效 · ${offer.points.toLocaleString('en-US')} 协同点 · ${resetLabel}`
    const featureHighlights = [
      `${offer.points.toLocaleString('en-US')} 协同点额度（${resetLabel}）`,
      `${offer.days} 天有效期 · ${scopeLabel}`,
      offer.walletOverflow !== false ? '额度用尽后可由平台余额平滑续接' : '独立配额池隔离计费',
    ]
    if (offer.windowCapPoints && offer.windowCapPoints > 0) {
      const hours = Math.max(1, Math.round((offer.windowSeconds ?? 18_000) / 3600))
      featureHighlights.push(`${hours} 小时滚动窗口上限 ${offer.windowCapPoints.toLocaleString('en-US')} 点`)
    }
    const checkoutUrl = options.checkoutBuilder ? options.checkoutBuilder(offer.offerId, revision) : null

    plans.push({
      id: offer.offerId,
      offerId: offer.offerId,
      revision,
      label: offer.title,
      priceCredits,
      priceFen: offer.amountFen,
      monthlyPrice: priceYuan,
      monthlyTokens,
      poolPoints: offer.points,
      workerPoolCapPoints: offer.workerPoolCapPoints ?? null,
      billingCycleDays: offer.days,
      scope,
      planKind,
      resetPolicy,
      tierOrder,
      waiveOutcomeFee: true,
      allowImmediateUpload: true,
      summary,
      entitlements,
      featureHighlights,
      visibleOnPricingPage: true,
      ...(checkoutUrl ? { checkoutUrl } : {}),
      source: 'store_live',
    })

    planCatalog.push({
      planId: offer.offerId,
      revision,
      label: offer.title,
      summary,
      tierOrder,
      scope,
      planKind,
      priceFen: offer.amountFen,
      priceCredits,
      billingCycleDays: offer.days,
      resetPolicy,
      poolPoints: offer.points,
      monthlyTokens,
      workerPoolCapPoints: offer.workerPoolCapPoints ?? null,
      windowSeconds: offer.windowSeconds ?? null,
      windowCapPoints: offer.windowCapPoints ?? null,
      carryOverUnusedOnRenew: false,
      walletOverflow: offer.walletOverflow !== false,
      waiveOutcomeFee: true,
      allowImmediateUpload: true,
      entitlements,
      featureHighlights,
      allowedApps: offer.allowedApps ?? '*',
      dailyCapByApp: offer.dailyCapByApp ?? {},
      appBurnMultiplier: offer.appBurnMultiplier ?? {},
      visibleOnPricingPage: true,
    })
  }

  return { plans, planCatalog, source: 'store_live' }
}

export async function fetchMappedStoreCatalog(
  storeClient: PlatformStoreClient | null | undefined,
  options: {
    storeAccountId?: string | null
    returnUrl?: string | null
    creditsPerYuan?: number
    bypassCache?: boolean
  } = {},
): Promise<MappedStoreCatalogResult | null> {
  if (!storeClient) return null
  const offers = await storeClient.getLiveCatalog(options.storeAccountId, { bypassCache: options.bypassCache })
  if (!offers || offers.length === 0) return null
  const mapped = mapStoreCatalogToPlansAndEntries(offers, {
    creditsPerYuan: options.creditsPerYuan,
    checkoutBuilder: (offerId, revision) =>
      storeClient.buildPublicCheckoutLinks({ offerId, revision, returnUrl: options.returnUrl })?.checkoutUrl ?? null,
  })
  return mapped.plans.length > 0 ? mapped : null
}
