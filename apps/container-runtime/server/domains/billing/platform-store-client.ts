// Authenticated HTTP client for `agentrouter-store` Non-NewAPI Metered Provider APIs
// (`GET /snapshot`, `POST /usage/debit`, Store `plan-orders` checkout link builder),
// 15s TTL in-memory snapshot cache, and SPEC §1.3 degraded resilience window evaluator.
// ZERO LLM/ASR/Gotenberg execution traffic ever passes through Store/NewAPI; ZERO secrets logged.
import type { BillingQuotaPool, BillingSnapshot, ObjectiveMeterObservation } from '@agentrouter-top/container-protocol'

export const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 15_000
export const DEFAULT_CATALOG_CACHE_TTL_MS = 60_000
const CATALOG_PROBE_ACCOUNT = 'acc_catalog_probe'
export const DEFAULT_DEGRADED_GRACE_MAX_AGE_MS = 60_000
export const DEFAULT_FRONTDESK_FLOOR_MAX_AGE_MS = 300_000
export const DEFAULT_DEBIT_TIMEOUT_MS = 2_000
export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 3_000

export type StoreResilienceWindow = 'live' | 'degraded_grace' | 'frontdesk_only_stale' | 'unavailable'

export interface StoreSnapshotFreshness {
  window: StoreResilienceWindow
  ageMs: number
  degraded: boolean
  authoritativeSource: 'store_live' | 'store_cache_stale'
  frontdeskAllowed: boolean
  workerPolicy: 'normal' | 'buffer_2x_lease' | 'fail_closed'
}

export interface StoreBillingSnapshotResponse {
  schemaVersion: '2.0'
  appId: string
  account: string
  accountOpened: boolean
  accountStatus: string
  currency: 'CNY'
  pointsPerYuan: 100
  quotaUnitsPerPoint: number
  wallet: { balancePoints: number; exactBalancePoints: number; quotaUnits: number; allowWalletDraw?: boolean; autoPlatformOverflow?: boolean; effectiveTotalBalancePoints?: number }
  pools: BillingQuotaPool[]
  activePlan: BillingSnapshot['activePlan']
  dailyAppBurn: { dayKey: string; timezone: string; chargedPoints: number; universalPlanPoints: number }
  catalog?: unknown[]
  fetchedAt: string
}

export interface StoreUsageDebitRequest {
  idempotencyKey: string
  account: string
  projectId: string
  lane: string
  occurredAt: string
  allowProtectedFloorDraw: boolean
  protectedFloorPoints: number
  localCoveredPoints?: number
  meters: ObjectiveMeterObservation[]
}

export interface StoreUsageDebitBreakdownLine {
  tier: 'trial' | 'app_scoped' | 'platform_universal' | 'platform_wallet'
  poolId: string
  planKind: string
  grossCoveredPoints: number
  poolDebitedPoints: number
  burnMultiplier: number
  softSpilled: boolean
  spillReason: string | null
  storeChargeOrderId: string | null
}

export interface StoreUsageDebitResponse {
  receiptId: string
  appId: string
  idempotencyKey: string
  account: string
  projectId: string
  lane: string
  deduplicated: boolean
  status: 'settled'
  grossPoints: number
  localCoveredPoints?: number
  chargedPoints: number
  unsettledWorkerArrearsPoints: number
  softSpillTriggered: boolean
  meterCharges: Array<{ meterKey: string; tariffId: number | string; modelPattern: string; quantity: number; grossPoints: number; quotaUnits: number }>
  breakdown: StoreUsageDebitBreakdownLine[]
  snapshot: StoreBillingSnapshotResponse
  settledAt: string
}

export interface StoreSnapshotLookupResult {
  ok: boolean
  snapshot: StoreBillingSnapshotResponse | null
  cacheHit: boolean
  cachedAtMs: number | null
  freshness: StoreSnapshotFreshness
  error?: string
}

export interface StoreCheckoutLinks {
  planOffersUrl: string
  planOrdersApiUrl: string
  topUpsOffersUrl: string | null
  checkoutUrl: string
  topUpUrl: string | null
}

export interface StoreEntitlementDeliveryResponse {
  deliveryId: string
  appId: string
  orderId: string
  idempotencyKey: string
  subscriptionSeq: number
  account: string
  grantKind: 'subscription_grant' | 'subscription_extend' | 'topup_pack'
  offerId: string
  revision: string
  status: 'pending' | 'delivered' | 'failed' | 'dead_letter'
  attemptCount: number
  maxAttempts: number
  nextAttemptAt: string
  lastHttpStatus: number | null
  lastError: string | null
  deliveredAt: string | null
  createdAt: string
  updatedAt: string
  payload: Record<string, unknown>
}

export interface PlatformStoreClientOptions {
  baseUrl: string
  appId: string
  appSecret: string
  checkoutOrigin?: string | null
  allowWalletDraw?: boolean
  snapshotCacheTtlMs?: number
  degradedGraceMaxAgeMs?: number
  frontdeskFloorMaxAgeMs?: number
  debitTimeoutMs?: number
  snapshotTimeoutMs?: number
  fetchImpl?: typeof fetch
  nowMs?: () => number
}

export class PlatformStoreClientError extends Error {
  readonly status: number | null
  readonly code: string
  readonly retryable: boolean
  readonly requestId: string | null

  constructor(input: { message: string; status?: number | null; code: string; retryable: boolean; requestId?: string | null }) {
    super(input.message)
    this.name = 'PlatformStoreClientError'
    this.status = input.status ?? null
    this.code = input.code
    this.retryable = input.retryable
    this.requestId = input.requestId ?? null
  }
}

const PRIVATE_IPV4_RE = /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/
export function isBrowserSafeStoreOrigin(rawOrigin: string): boolean {
  try {
    const u = new URL(rawOrigin)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const h = u.hostname.toLowerCase()
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1') return true
    return h.includes('.') && !h.endsWith('.internal') && !h.endsWith('.local') && !h.endsWith('.svc') && !PRIVATE_IPV4_RE.test(h)
  } catch { return false }
}

export function resolveStoreWalletDrawAllowed(w?: { allowWalletDraw?: boolean; autoPlatformOverflow?: boolean } | null, envAllowed = true): boolean {
  if (!envAllowed) return false
  return typeof w?.allowWalletDraw === 'boolean' ? w.allowWalletDraw : typeof w?.autoPlatformOverflow === 'boolean' ? w.autoPlatformOverflow : true
}
export function redactStoreSecret(text: string, secret: string | null | undefined): string {
  const s = secret?.trim()
  const clean = s && s.length >= 4 ? text.split(s).join('[REDACTED]') : text
  return clean.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]').slice(0, 500)
}

export function evaluateStoreSnapshotFreshness(
  ageMs: number,
  options: { snapshotCacheTtlMs?: number; degradedGraceMaxAgeMs?: number; frontdeskFloorMaxAgeMs?: number } = {},
): StoreSnapshotFreshness {
  const ttlMs = Math.max(0, Math.floor(options.snapshotCacheTtlMs ?? DEFAULT_SNAPSHOT_CACHE_TTL_MS))
  const graceMs = Math.max(ttlMs, Math.floor(options.degradedGraceMaxAgeMs ?? DEFAULT_DEGRADED_GRACE_MAX_AGE_MS))
  const floorMs = Math.max(graceMs, Math.floor(options.frontdeskFloorMaxAgeMs ?? DEFAULT_FRONTDESK_FLOOR_MAX_AGE_MS))
  const clamped = Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs)) : Number.POSITIVE_INFINITY
  if (clamped <= ttlMs) return { window: 'live', ageMs: clamped, degraded: false, authoritativeSource: 'store_live', frontdeskAllowed: true, workerPolicy: 'normal' }
  if (clamped <= graceMs) return { window: 'degraded_grace', ageMs: clamped, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: true, workerPolicy: 'buffer_2x_lease' }
  if (clamped <= floorMs) return { window: 'frontdesk_only_stale', ageMs: clamped, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: true, workerPolicy: 'fail_closed' }
  return { window: 'unavailable', ageMs: clamped, degraded: true, authoritativeSource: 'store_cache_stale', frontdeskAllowed: false, workerPolicy: 'fail_closed' }
}

interface CacheEntry { snapshot: StoreBillingSnapshotResponse; cachedAtMs: number }

export class PlatformStoreClient {
  readonly baseUrl: string
  readonly checkoutOrigin: string
  readonly appId: string
  readonly snapshotCacheTtlMs: number
  readonly degradedGraceMaxAgeMs: number
  readonly frontdeskFloorMaxAgeMs: number
  readonly debitTimeoutMs: number
  readonly snapshotTimeoutMs: number
  private readonly appSecret: string
  private readonly fetchImpl: typeof fetch
  private readonly nowMs: () => number
  private readonly allowWalletDrawConfig: boolean
  private observedAllowWalletDraw: boolean | null = null
  private readonly snapshotCache = new Map<string, CacheEntry>()
  private cachedCatalog: { offers: unknown[]; cachedAtMs: number } | null = null

  constructor(options: PlatformStoreClientOptions) {
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '')
    this.checkoutOrigin = (options.checkoutOrigin?.trim() || this.baseUrl).replace(/\/+$/, '')
    this.allowWalletDrawConfig = options.allowWalletDraw !== false
    this.appId = options.appId.trim()
    this.appSecret = options.appSecret.trim()
    this.snapshotCacheTtlMs = Math.max(0, Math.floor(options.snapshotCacheTtlMs ?? DEFAULT_SNAPSHOT_CACHE_TTL_MS))
    this.degradedGraceMaxAgeMs = Math.max(this.snapshotCacheTtlMs, Math.floor(options.degradedGraceMaxAgeMs ?? DEFAULT_DEGRADED_GRACE_MAX_AGE_MS))
    this.frontdeskFloorMaxAgeMs = Math.max(this.degradedGraceMaxAgeMs, Math.floor(options.frontdeskFloorMaxAgeMs ?? DEFAULT_FRONTDESK_FLOOR_MAX_AGE_MS))
    this.debitTimeoutMs = Math.max(100, Math.floor(options.debitTimeoutMs ?? DEFAULT_DEBIT_TIMEOUT_MS))
    this.snapshotTimeoutMs = Math.max(100, Math.floor(options.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS))
    this.fetchImpl = options.fetchImpl ?? fetch
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  private freshnessFor(ageMs: number): StoreSnapshotFreshness {
    return evaluateStoreSnapshotFreshness(ageMs, { snapshotCacheTtlMs: this.snapshotCacheTtlMs, degradedGraceMaxAgeMs: this.degradedGraceMaxAgeMs, frontdeskFloorMaxAgeMs: this.frontdeskFloorMaxAgeMs })
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.appSecret}`, 'X-Store-App-Id': this.appId, ...(extra ?? {}) }
  }

  private async parseStoreError(res: Response, fallbackCode: string): Promise<PlatformStoreClientError> {
    const rawText = (await res.text().catch(() => '')).trim()
    let parsed: Record<string, unknown> | null = null
    if (rawText) {
      try {
        const obj = JSON.parse(rawText)
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj as Record<string, unknown>
      } catch { /* non-JSON */ }
    }
    const code = typeof parsed?.error === 'string' && parsed.error.trim() ? parsed.error.trim() : fallbackCode
    const desc = typeof parsed?.error_description === 'string' && parsed.error_description.trim() ? parsed.error_description.trim() : rawText || `Store returned HTTP ${res.status}`
    const retryable = typeof parsed?.retryable === 'boolean' ? parsed.retryable : res.status >= 500 || res.status === 408 || res.status === 429
    return new PlatformStoreClientError({
      message: redactStoreSecret(`Store HTTP ${res.status} (${code}): ${desc}`, this.appSecret),
      status: res.status, code, retryable, requestId: typeof parsed?.request_id === 'string' ? parsed.request_id : null,
    })
  }

  private observeWalletDraw(snap?: StoreBillingSnapshotResponse | null): void {
    const w = snap?.wallet
    if (typeof w?.allowWalletDraw === 'boolean' || typeof w?.autoPlatformOverflow === 'boolean') {
      this.observedAllowWalletDraw = resolveStoreWalletDrawAllowed(w, true)
    }
  }
  isWalletDrawAllowed(w?: { allowWalletDraw?: boolean; autoPlatformOverflow?: boolean } | null): boolean {
    if (!this.allowWalletDrawConfig) return false
    if (typeof w?.allowWalletDraw === 'boolean' || typeof w?.autoPlatformOverflow === 'boolean') return resolveStoreWalletDrawAllowed(w, true)
    return this.observedAllowWalletDraw ?? true
  }
  invalidateAccount(account: string): boolean { return this.snapshotCache.delete(account.trim()) }
  clearCache(): void { this.snapshotCache.clear(); this.cachedCatalog = null; this.observedAllowWalletDraw = null }

  peekCachedSnapshot(account: string): { snapshot: StoreBillingSnapshotResponse; cachedAtMs: number; freshness: StoreSnapshotFreshness } | null {
    const entry = this.snapshotCache.get(account.trim())
    return entry ? { snapshot: entry.snapshot, cachedAtMs: entry.cachedAtMs, freshness: this.freshnessFor(Math.max(0, this.nowMs() - entry.cachedAtMs)) } : null
  }

  async getAccountSnapshot(
    account: string,
    options: { bypassCache?: boolean; includeCatalog?: boolean; requestId?: string } = {},
  ): Promise<StoreSnapshotLookupResult> {
    const cleanAccount = account.trim()
    const cached = this.snapshotCache.get(cleanAccount)
    if (!options.bypassCache && !options.includeCatalog && cached) {
      const ageMs = Math.max(0, this.nowMs() - cached.cachedAtMs)
      if (ageMs <= this.snapshotCacheTtlMs) {
        return { ok: true, snapshot: cached.snapshot, cacheHit: true, cachedAtMs: cached.cachedAtMs, freshness: this.freshnessFor(ageMs) }
      }
    }
    const catalogFresh = Boolean(this.cachedCatalog && Math.max(0, this.nowMs() - this.cachedCatalog.cachedAtMs) <= DEFAULT_CATALOG_CACHE_TTL_MS)
    const wantCatalog = Boolean(options.includeCatalog || !catalogFresh)
    const qs = wantCatalog ? '?includeCatalog=1' : ''
    const url = `${this.baseUrl}/api/agentrouter/v1/metered-apps/${encodeURIComponent(this.appId)}/accounts/${encodeURIComponent(cleanAccount)}/snapshot${qs}`
    let errText: string
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.authHeaders(options.requestId ? { 'AgentRouter-Request-Id': options.requestId } : undefined),
        signal: AbortSignal.timeout(this.snapshotTimeoutMs),
      })
      if (res.ok) {
        const snapshot = (await res.json()) as StoreBillingSnapshotResponse
        this.observeWalletDraw(snapshot)
        const fetchedAtMs = this.nowMs()
        if (cleanAccount !== CATALOG_PROBE_ACCOUNT) {
          this.snapshotCache.set(cleanAccount, { snapshot, cachedAtMs: fetchedAtMs })
        }
        if (wantCatalog) {
          this.cachedCatalog = { offers: Array.isArray(snapshot.catalog) ? snapshot.catalog : [], cachedAtMs: fetchedAtMs }
        }
        return { ok: true, snapshot, cacheHit: false, cachedAtMs: fetchedAtMs, freshness: this.freshnessFor(0) }
      }
      errText = (await this.parseStoreError(res, 'SNAPSHOT_FETCH_FAILED')).message
    } catch (err) {
      errText = redactStoreSecret(err instanceof Error ? err.message : String(err), this.appSecret)
    }

    if (cached) {
      const freshness = this.freshnessFor(Math.max(0, this.nowMs() - cached.cachedAtMs))
      if (freshness.window !== 'unavailable') {
        return { ok: true, snapshot: cached.snapshot, cacheHit: true, cachedAtMs: cached.cachedAtMs, freshness, error: errText }
      }
      return { ok: false, snapshot: null, cacheHit: false, cachedAtMs: cached.cachedAtMs, freshness, error: errText }
    }
    return { ok: false, snapshot: null, cacheHit: false, cachedAtMs: null, freshness: this.freshnessFor(Number.POSITIVE_INFINITY), error: errText }
  }

  async getLiveCatalog(account?: string | null, options: { bypassCache?: boolean; requestId?: string } = {}): Promise<unknown[] | null> {
    if (!options.bypassCache && this.cachedCatalog && Math.max(0, this.nowMs() - this.cachedCatalog.cachedAtMs) <= DEFAULT_CATALOG_CACHE_TTL_MS) return this.cachedCatalog.offers
    const clean = account?.trim()
    const targetAccount = clean && /^acc_[a-zA-Z0-9._-]+$/.test(clean) ? clean : CATALOG_PROBE_ACCOUNT
    const res = await this.getAccountSnapshot(targetAccount, { bypassCache: true, includeCatalog: true, requestId: options.requestId })
    return res.ok && Array.isArray(res.snapshot?.catalog) ? res.snapshot.catalog : (this.cachedCatalog?.offers ?? null)
  }

  async debitUsage(request: StoreUsageDebitRequest, options: { timeoutMs?: number; requestId?: string } = {}): Promise<StoreUsageDebitResponse> {
    const url = `${this.baseUrl}/api/agentrouter/v1/metered-apps/${encodeURIComponent(this.appId)}/usage/debit`
    const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? this.debitTimeoutMs))
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': 'application/json; charset=utf-8',
          'Idempotency-Key': request.idempotencyKey,
          ...(options.requestId ? { 'AgentRouter-Request-Id': options.requestId } : {}),
        }),
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw new PlatformStoreClientError({
        message: redactStoreSecret(`Store debit network/timeout error: ${err instanceof Error ? err.message : String(err)}`, this.appSecret),
        status: null, code: 'STORE_DEBIT_NETWORK_ERROR', retryable: true,
      })
    }
    if (!res.ok) throw await this.parseStoreError(res, 'STORE_DEBIT_FAILED')
    const receipt = (await res.json()) as StoreUsageDebitResponse
    if (receipt.snapshot) {
      this.observeWalletDraw(receipt.snapshot)
      this.snapshotCache.set(request.account.trim(), { snapshot: receipt.snapshot, cachedAtMs: this.nowMs() })
    } else {
      this.invalidateAccount(request.account)
    }
    return receipt
  }

  async getEntitlementDelivery(orderId: string, options: { timeoutMs?: number; requestId?: string } = {}): Promise<StoreEntitlementDeliveryResponse | null> {
    const cleanOrderId = orderId.trim()
    if (!cleanOrderId) {
      throw new PlatformStoreClientError({ message: 'orderId is required to fetch Store entitlement delivery', status: 400, code: 'INVALID_ORDER_ID', retryable: false })
    }
    const url = `${this.baseUrl}/api/agentrouter/v1/metered-apps/${encodeURIComponent(this.appId)}/entitlement-deliveries/${encodeURIComponent(cleanOrderId)}`
    const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? this.snapshotTimeoutMs))
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.authHeaders(options.requestId ? { 'AgentRouter-Request-Id': options.requestId } : undefined),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw new PlatformStoreClientError({ message: redactStoreSecret(`Store entitlement delivery fetch error: ${err instanceof Error ? err.message : String(err)}`, this.appSecret), status: null, code: 'STORE_DELIVERY_NETWORK_ERROR', retryable: true })
    }
    if (res.status === 404) { await res.body?.cancel().catch(() => {}); return null }
    if (!res.ok) throw await this.parseStoreError(res, 'STORE_DELIVERY_FETCH_FAILED')
    return (await res.json()) as StoreEntitlementDeliveryResponse
  }

  buildCheckoutLinks(input: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null; allowWalletDraw?: boolean } = {}): StoreCheckoutLinks {
    const allowTopUp = input.allowWalletDraw !== undefined ? input.allowWalletDraw : this.isWalletDrawAllowed()
    const checkout = new URL('/plans', this.checkoutOrigin)
    checkout.searchParams.set('appId', this.appId)
    if (input.offerId?.trim()) checkout.searchParams.set('offerId', input.offerId.trim())
    if (input.revision?.trim()) checkout.searchParams.set('revision', input.revision.trim())
    if (input.returnUrl?.trim()) checkout.searchParams.set('return_url', input.returnUrl.trim())
    let topUpUrl: string | null = null
    if (allowTopUp) {
      const topUp = new URL('/plans', this.checkoutOrigin)
      topUp.searchParams.set('term', 'usage')
      topUp.searchParams.set('appId', this.appId)
      if (typeof input.topUpAmountYuan === 'number' && Number.isFinite(input.topUpAmountYuan) && input.topUpAmountYuan > 0) topUp.searchParams.set('amount', String(Math.floor(input.topUpAmountYuan)))
      if (input.returnUrl?.trim()) topUp.searchParams.set('return_url', input.returnUrl.trim())
      topUpUrl = topUp.toString()
    }
    return {
      planOffersUrl: `${this.checkoutOrigin}/api/agentrouter/v1/plan-offers`,
      planOrdersApiUrl: `${this.checkoutOrigin}/api/agentrouter/v1/plan-orders`,
      topUpsOffersUrl: allowTopUp ? `${this.checkoutOrigin}/api/agentrouter/v1/top-up-offers` : null,
      checkoutUrl: checkout.toString(),
      topUpUrl,
    }
  }
  buildPublicCheckoutLinks(input: { offerId?: string | null; revision?: string | null; returnUrl?: string | null; topUpAmountYuan?: number | null; allowWalletDraw?: boolean } = {}): StoreCheckoutLinks | null {
    return isBrowserSafeStoreOrigin(this.checkoutOrigin) ? this.buildCheckoutLinks(input) : null
  }
}
