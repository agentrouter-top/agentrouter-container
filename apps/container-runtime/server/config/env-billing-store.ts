import type { BillingAuthorityMode, ContainerDefinition } from '@agentrouter-top/container-protocol'
import {
  buildRuntimeEntitlementsConfig,
  getAttachedRuntimeEntitlementsConfig,
  type RuntimeEntitlementsConfig,
} from '../domains/billing/entitlements-service.ts'
import {
  parseLaneQuotaEnvOverrides,
  type LaneQuotaPolicyOverride,
} from '../domains/billing/lane-quota-policy.ts'
import {
  parseBillingAuthorityMode,
  parseSwarmEntitlementDowngradeMode,
  type SwarmEntitlementDowngradeMode,
} from '../domains/billing/plan-catalog-repo.ts'
import { resolveTrialFingerprintSalt } from '../domains/billing/trial-grants-repo.ts'
import { loadEpayConfig, type EpayConfig } from '../payment.ts'
import {
  deriveContainerAppId,
  parseOptionalEnvBoolean,
  parseOptionalEnvInt,
  parseOptionalHttpUrl,
} from './env-helpers.ts'
import type {
  EnvMap,
  ExecutionMode,
  PersonaStoreConfig,
  PersonaStoreMode,
  StoreBillingConfig,
} from './types.ts'

export interface StoreTelemetryConfigSlice {
  storeTelemetryUrl: string | null
  storeTelemetryToken: string | null
  storeProjectId: string | null
  containerAppId: string
  executionMode: ExecutionMode
  telemetryFlushIntervalMs: number
}

export interface BillingAndStoreConfigSlice {
  epay?: EpayConfig
  autoGrantStarterCredits: boolean
  maxActiveProjectsPerAccount: number
  entitlements: RuntimeEntitlementsConfig
  billingAuthorityMode: BillingAuthorityMode
  storeBilling: StoreBillingConfig
  personaStore: PersonaStoreConfig
  swarmEntitlementDowngradeMode: SwarmEntitlementDowngradeMode
  trialFingerprintSalt: string
  laneQuotaEnvOverride: LaneQuotaPolicyOverride | null
  businessSyncIntervalMs: number
}

export function loadStoreTelemetryConfig(
  env: EnvMap,
  publicBaseUrl: string | undefined,
  containerId: string,
): StoreTelemetryConfigSlice {
  const storeTelemetryUrl = env.STORE_TELEMETRY_URL?.trim().replace(/\/+$/, '') || null
  const storeTelemetryToken = env.STORE_TELEMETRY_TOKEN?.trim() || null
  const storeProjectId = env.STORE_PROJECT_ID?.trim() || null
  const containerAppId =
    env.CONTAINER_APP_ID?.trim() ||
    env.APP_ID?.trim() ||
    deriveContainerAppId(publicBaseUrl, containerId)

  const rawExecutionMode = env.EXECUTION_MODE?.trim()
  let executionMode: ExecutionMode = 'local_bridge'
  if (rawExecutionMode) {
    if (rawExecutionMode !== 'local_bridge' && rawExecutionMode !== 'cloud_sandbox') {
      throw new Error(
        `Invalid EXECUTION_MODE "${rawExecutionMode}": expected "local_bridge" or "cloud_sandbox"`,
      )
    }
    executionMode = rawExecutionMode
  }

  let telemetryFlushIntervalMs = 15_000
  const rawFlushInterval = env.TELEMETRY_FLUSH_INTERVAL_MS?.trim()
  if (rawFlushInterval !== undefined && rawFlushInterval.length > 0) {
    const parsedFlush = Number(rawFlushInterval)
    if (!Number.isInteger(parsedFlush) || parsedFlush < 0) {
      throw new Error(
        `Invalid TELEMETRY_FLUSH_INTERVAL_MS "${rawFlushInterval}": expected a non-negative integer`,
      )
    }
    telemetryFlushIntervalMs = parsedFlush
  }

  return {
    storeTelemetryUrl,
    storeTelemetryToken,
    storeProjectId,
    containerAppId,
    executionMode,
    telemetryFlushIntervalMs,
  }
}

function loadPersonaStoreConfig(
  env: EnvMap,
  storeBillingBaseUrl: string | null,
): PersonaStoreConfig {
  const rawPersonaMode = env.STORE_PERSONAS_MODE?.trim() || 'auto'
  if (rawPersonaMode !== 'auto' && rawPersonaMode !== 'local' && rawPersonaMode !== 'remote') {
    throw new Error(
      `Invalid STORE_PERSONAS_MODE "${rawPersonaMode}": expected "auto", "local", or "remote"`,
    )
  }
  const personaStoreMode: PersonaStoreMode = rawPersonaMode

  const explicitPersonaUrl = env.STORE_PERSONAS_BASE_URL?.trim().replace(/\/+$/, '') || null
  const fallbackControlUrl = env.STORE_CONTROL_URL?.trim().replace(/\/+$/, '') || null
  const rawPersonaBaseUrl = parseOptionalHttpUrl(
    explicitPersonaUrl ?? fallbackControlUrl ?? storeBillingBaseUrl ?? null,
    'STORE_PERSONAS_BASE_URL',
  )

  const explicitPersonaToken = env.STORE_PERSONAS_TOKEN?.trim() || null
  if (explicitPersonaToken && /^art_/i.test(explicitPersonaToken)) {
    throw new Error(
      'SECURITY VIOLATION: STORE_PERSONAS_TOKEN must never use an art_* telemetry token',
    )
  }
  const fallbackPersonaToken =
    env.STORE_CONTROL_KEY?.trim() || env.STORE_OPERATOR_API_TOKEN?.trim() || null
  const safeFallbackPersonaToken =
    fallbackPersonaToken && !/^art_/i.test(fallbackPersonaToken) ? fallbackPersonaToken : null
  const personaStoreToken = explicitPersonaToken ?? safeFallbackPersonaToken

  const rawPersonaTimeoutMs = parseOptionalEnvInt(env, 'STORE_PERSONAS_TIMEOUT_MS')
  const personaStoreTimeoutMs = rawPersonaTimeoutMs ?? 3_000
  if (personaStoreTimeoutMs < 100 || personaStoreTimeoutMs > 30_000) {
    throw new Error(
      `Invalid STORE_PERSONAS_TIMEOUT_MS="${personaStoreTimeoutMs}" (expected integer 100..30000)`,
    )
  }

  return {
    baseUrl: rawPersonaBaseUrl,
    token: personaStoreToken,
    mode: personaStoreMode,
    timeoutMs: personaStoreTimeoutMs,
    pathPrefix: env.STORE_PERSONAS_PATH_PREFIX?.trim() || null,
    isPrivateControlUrl: Boolean(!explicitPersonaUrl && fallbackControlUrl),
  }
}


export interface ValidatedStoreEntitlementWebhookEnv {
  entitlementWebhookSecret: string | null
  entitlementWebhookMaxSkewSeconds: number
  warnings: string[]
}

const MIN_RECOMMENDED_WEBHOOK_SECRET_LEN = 16

/**
 * Load and validate `STORE_ENTITLEMENT_WEBHOOK_SECRET` and `STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS`.
 * - Never falls back to `STORE_BILLING_WEBHOOK_SECRET` (distinct trust boundary; fails closed 503 if unset).
 * - Emits a loud startup warning in `platform_shared` / `hybrid` mode when the secret is missing or weak.
 * - Throws immediately on malformed `STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS`.
 */
export function validateStoreEntitlementWebhookEnv(
  env: EnvMap,
  billingAuthorityMode: BillingAuthorityMode,
  warn: (msg: string) => void = console.warn,
): ValidatedStoreEntitlementWebhookEnv {
  const entitlementWebhookSecret = env.STORE_ENTITLEMENT_WEBHOOK_SECRET?.trim() || null
  const rawMaxSkew = env.STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS?.trim()
  let entitlementWebhookMaxSkewSeconds = 300
  if (rawMaxSkew !== undefined && rawMaxSkew.length > 0) {
    const parsed = Number(rawMaxSkew)
    if (!Number.isInteger(parsed) || parsed < 10 || parsed > 86_400) {
      throw new Error(
        `Invalid STORE_ENTITLEMENT_WEBHOOK_MAX_SKEW_SECONDS="${rawMaxSkew}": expected integer 10..86400`,
      )
    }
    entitlementWebhookMaxSkewSeconds = parsed
  }

  const warnings: string[] = []
  if (billingAuthorityMode !== 'standalone') {
    if (!entitlementWebhookSecret) {
      const msg = `[billing-config] WARNING: STORE_ENTITLEMENT_WEBHOOK_SECRET is unset while BILLING_AUTHORITY_MODE="${billingAuthorityMode}". Store entitlement webhooks will fail closed with 503 (STORE_BILLING_WEBHOOK_SECRET is intentionally not reused).`
      warnings.push(msg)
      warn(msg)
    } else if (entitlementWebhookSecret.length < MIN_RECOMMENDED_WEBHOOK_SECRET_LEN) {
      const msg = `[billing-config] WARNING: STORE_ENTITLEMENT_WEBHOOK_SECRET is shorter than ${MIN_RECOMMENDED_WEBHOOK_SECRET_LEN} characters in BILLING_AUTHORITY_MODE="${billingAuthorityMode}". Use a >=32-byte random secret in production.`
      warnings.push(msg)
      warn(msg)
    }
  }

  return {
    entitlementWebhookSecret,
    entitlementWebhookMaxSkewSeconds,
    warnings,
  }
}

export function loadBillingAndStoreConfig(
  env: EnvMap,
  ctx: {
    container: ContainerDefinition
    containerAppId: string
    sessionSecret: string
  },
): BillingAndStoreConfigSlice {
  const { container, containerAppId, sessionSecret } = ctx
  const epay = loadEpayConfig(env)

  const explicitStarterGrant = parseOptionalEnvInt(env, 'STARTER_GRANT_CREDITS')
  const autoGrantStarterCredits = Boolean(
    (container.pricingPolicy?.starterGrantCredits ?? 0) > 0 &&
      (container.pricingPolicy?.billingMode === 'payg' ||
        (explicitStarterGrant !== undefined && explicitStarterGrant > 0)),
  )

  const maxActiveProjectsRaw = parseOptionalEnvInt(env, 'MAX_ACTIVE_PROJECTS_PER_ACCOUNT')
  if (maxActiveProjectsRaw !== undefined && maxActiveProjectsRaw < 0) {
    throw new Error(
      `Invalid MAX_ACTIVE_PROJECTS_PER_ACCOUNT="${maxActiveProjectsRaw}" (must be >= 0)`,
    )
  }
  const maxActiveProjectsPerAccount = maxActiveProjectsRaw ?? 0

  const entitlements =
    getAttachedRuntimeEntitlementsConfig(container) ??
    buildRuntimeEntitlementsConfig({
      container,
      env,
      maxActiveProjectsPerAccount,
    })

  const laneQuotaEnvOverride = parseLaneQuotaEnvOverrides(env)
  const billingAuthorityMode = parseBillingAuthorityMode(env)

  const rawStoreBillingBaseUrl = parseOptionalHttpUrl(
    env.STORE_BILLING_BASE_URL?.trim().replace(/\/+$/, '') || null,
    'STORE_BILLING_BASE_URL',
  )

  const rawStoreCheckoutOrigin =
    env.STORE_BILLING_CHECKOUT_ORIGIN?.trim().replace(/\/+$/, '') || null
  if (rawStoreCheckoutOrigin) {
    const parsedCo = new URL(rawStoreCheckoutOrigin)
    if (parsedCo.protocol !== 'http:' && parsedCo.protocol !== 'https:') {
      throw new Error(`Invalid STORE_BILLING_CHECKOUT_ORIGIN protocol "${parsedCo.protocol}"`)
    }
  }

  const entitlementWebhookEnv = validateStoreEntitlementWebhookEnv(env, billingAuthorityMode)

  const storeBilling: StoreBillingConfig = {
    baseUrl: rawStoreBillingBaseUrl,
    appId: env.STORE_BILLING_APP_ID?.trim() || containerAppId,
    appSecret: env.STORE_BILLING_APP_SECRET?.trim() || null,
    webhookSecret: env.STORE_BILLING_WEBHOOK_SECRET?.trim() || null,
    entitlementWebhookSecret: entitlementWebhookEnv.entitlementWebhookSecret,
    entitlementWebhookMaxSkewSeconds: entitlementWebhookEnv.entitlementWebhookMaxSkewSeconds,
    webhookReplayWindowSeconds: Math.max(
      10,
      Math.min(
        86_400,
        parseOptionalEnvInt(env, 'STORE_BILLING_WEBHOOK_REPLAY_WINDOW_SECONDS') ?? 300,
      ),
    ),
    snapshotCacheTtlMs: Math.max(
      0,
      parseOptionalEnvInt(env, 'BILLING_SNAPSHOT_CACHE_TTL_MS') ?? 15_000,
    ),
    debitTimeoutMs: Math.max(
      100,
      parseOptionalEnvInt(env, 'STORE_BILLING_DEBIT_TIMEOUT_MS') ?? 2_000,
    ),
    snapshotTimeoutMs: Math.max(
      100,
      parseOptionalEnvInt(env, 'STORE_BILLING_SNAPSHOT_TIMEOUT_MS') ?? 3_000,
    ),
    outboxPollIntervalMs: Math.max(
      0,
      parseOptionalEnvInt(env, 'BILLING_DEBIT_OUTBOX_POLL_MS') ?? 2_000,
    ),
    checkoutOrigin: rawStoreCheckoutOrigin,
    tierMetersEnabled: parseOptionalEnvBoolean(env, 'STORE_BILLING_TIER_METERS_ENABLED') ?? false,
    allowWalletDraw: parseOptionalEnvBoolean(env, 'BILLING_ALLOW_WALLET_DRAW') ?? true,
  }

  const personaStore = loadPersonaStoreConfig(env, rawStoreBillingBaseUrl)
  const swarmEntitlementDowngradeMode = parseSwarmEntitlementDowngradeMode(env)
  const trialFingerprintSalt = resolveTrialFingerprintSalt(env, sessionSecret)

  let businessSyncIntervalMs = 60_000
  const rawBusinessSyncInterval = env.BUSINESS_SYNC_INTERVAL_MS?.trim()
  if (rawBusinessSyncInterval !== undefined && rawBusinessSyncInterval.length > 0) {
    const parsedSync = Number(rawBusinessSyncInterval)
    if (!Number.isInteger(parsedSync) || parsedSync < 0) {
      throw new Error(
        `Invalid BUSINESS_SYNC_INTERVAL_MS "${rawBusinessSyncInterval}": expected a non-negative integer`,
      )
    }
    businessSyncIntervalMs = parsedSync
  }

  return {
    epay,
    autoGrantStarterCredits,
    maxActiveProjectsPerAccount,
    entitlements,
    billingAuthorityMode,
    storeBilling,
    personaStore,
    swarmEntitlementDowngradeMode,
    trialFingerprintSalt,
    laneQuotaEnvOverride,
    businessSyncIntervalMs,
  }
}
