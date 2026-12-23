import { createHmac } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import {
  BillingModeSchema,
  ContainerDefinitionSchema,
  MonthlyPlanDefinitionSchema,
  PLATFORM_CAPABILITY_CATALOG,
  UsageQuotaPolicySchema,
  validateContainerManifest,
  type CapabilityCatalog,
  type ContainerDefinition,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'
import * as builtInRecipes from '@agentrouter-top/container-protocol/recipes'
import { loadEpayConfig, type EpayConfig } from './payment.ts'

export const DEFAULT_GENERIC_CONTAINER: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'generic-workspace-v1',
  version: '1.0.0',
  name: 'Generic Business Container',
  description: 'Domain-agnostic Business Container with frontdoor, sandbox, collab channel, and credit billing.',
  branding: {
    title: 'Business Container',
    subtitle: 'Declarative customer workspace & Agent Bridge runtime',
    accentColor: '#2563eb',
    locale: 'en-US',
  },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: true, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: true,
    settleOnDeliverablePublish: true,
    starterGrantCredits: 0,
    tiers: [],
  },
})

export type AuthMode = 'dev_header' | 'local_account' | 'oidc'

export interface OidcConfig {
  issuer: string
  audience?: string
  jwksUri?: string
  clientId?: string
  clientSecret?: string
  loginUrl?: string
  publicBaseUrl?: string
}

export interface ModelGatewayConfig {
  baseUrl: string
  apiKey: string
  allowedModels: string[]
}

export interface RuntimeConfig {
  port: number
  host: string
  databaseUrl: string
  storageDir: string
  bridgeToken: string
  adminToken?: string
  authMode: AuthMode
  allowDevSelfTopup: boolean
  allowDevSimulatedPayment: boolean
  autoGrantStarterCredits: boolean
  sessionSecret: string
  cookieSecure: boolean
  publicBaseUrl?: string
  oidc?: OidcConfig
  modelGateway?: ModelGatewayConfig
  epay?: EpayConfig
  container: ContainerDefinition
  catalog: CapabilityCatalog
  webDir: string
  maxUploadBytes: number
  ssePollIntervalMs: number
  sseKeepaliveIntervalMs: number
}

function getBuiltInRecipeMap(): Map<string, ContainerDefinition> {
  const map = new Map<string, ContainerDefinition>()
  map.set(DEFAULT_GENERIC_CONTAINER.id, DEFAULT_GENERIC_CONTAINER)
  map.set('generic', DEFAULT_GENERIC_CONTAINER)
  map.set('default', DEFAULT_GENERIC_CONTAINER)

  for (const candidate of Object.values(builtInRecipes)) {
    const parsed = ContainerDefinitionSchema.safeParse(candidate)
    if (parsed.success) {
      map.set(parsed.data.id, parsed.data)
    }
  }
  return map
}

function parseOptionalEnvBoolean(
  env: Record<string, string | undefined>,
  key: string,
): boolean | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new Error(`Invalid boolean env ${key}="${raw}" (expected true/false/1/0)`)
}

function parseOptionalEnvInt(
  env: Record<string, string | undefined>,
  key: string,
): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isInteger(num)) {
    throw new Error(`Invalid integer env ${key}="${raw}"`)
  }
  return num
}

function applyBillingAndQuotaEnvOverrides(
  definition: ContainerDefinition,
  env: Record<string, string | undefined>,
): ContainerDefinition {
  const quotaKeys = [
    'USAGE_QUOTA_ENABLED',
    'USAGE_QUOTA_INCLUDED_TOKENS',
    'USAGE_QUOTA_WARN_PERCENT',
    'USAGE_QUOTA_OVERAGE_MODE',
    'USAGE_QUOTA_HARD_CAP_TOKENS',
    'USAGE_QUOTA_OVERAGE_UNIT_TOKENS',
    'USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT',
    'USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE',
    'USAGE_QUOTA_CACHE_READ_WEIGHT_BPS',
    'USAGE_QUOTA_OUTPUT_WEIGHT_BPS',
    'USAGE_QUOTA_WAIVE_FLAT_REVISION_FEE',
    'USAGE_QUOTA_HARD_CAP_MESSAGE',
  ] as const

  const billingKeys = [
    'BILLING_MODE',
    'MONTHLY_PLANS_JSON',
    'STARTER_GRANT_CREDITS',
    'ALLOW_ORGANIZATION_BILLING',
  ] as const

  const hasQuotaOverride = quotaKeys.some((k) => env[k] !== undefined && env[k]!.trim().length > 0)
  const hasBillingOverride = billingKeys.some(
    (k) => env[k] !== undefined && env[k]!.trim().length > 0,
  )
  if (!hasQuotaOverride && !hasBillingOverride) return definition

  const billingEnabled = definition.primitives.some((p) => p.id === 'billing_credits' && p.enabled)
  const nextPricingPolicy: Record<string, unknown> = {
    ...(definition.pricingPolicy ?? {
      holdOnApprovalGate: billingEnabled,
      settleOnDeliverablePublish: billingEnabled,
    }),
  }

  const billingModeRaw = env.BILLING_MODE?.trim()
  if (billingModeRaw) {
    nextPricingPolicy.billingMode = BillingModeSchema.parse(billingModeRaw)
  }

  const starterGrantOverride = parseOptionalEnvInt(env, 'STARTER_GRANT_CREDITS')
  if (starterGrantOverride !== undefined) {
    if (starterGrantOverride < 0) {
      throw new Error(`Invalid STARTER_GRANT_CREDITS="${starterGrantOverride}" (must be >= 0)`)
    }
    nextPricingPolicy.starterGrantCredits = starterGrantOverride
  }

  const allowOrgOverride = parseOptionalEnvBoolean(env, 'ALLOW_ORGANIZATION_BILLING')
  if (allowOrgOverride !== undefined) {
    nextPricingPolicy.allowOrganizationBilling = allowOrgOverride
  }

  const monthlyPlansRaw = env.MONTHLY_PLANS_JSON?.trim()
  if (monthlyPlansRaw) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(monthlyPlansRaw)
    } catch (err) {
      throw new Error(
        `Invalid MONTHLY_PLANS_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    nextPricingPolicy.monthlyPlans = z.array(MonthlyPlanDefinitionSchema).parse(parsedJson)
  }

  if (hasQuotaOverride) {
    const enabledOverride = parseOptionalEnvBoolean(env, 'USAGE_QUOTA_ENABLED')
    const baseQuota = definition.pricingPolicy?.usageQuota

    if (!(enabledOverride === false && !baseQuota)) {
      const includedOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_INCLUDED_TOKENS')
      const warnPercentOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_WARN_PERCENT')
      const overageModeOverride = env.USAGE_QUOTA_OVERAGE_MODE?.trim() || undefined
      const rawHardCap = env.USAGE_QUOTA_HARD_CAP_TOKENS?.trim()
      let hardCapOverride: number | null | undefined = undefined
      if (rawHardCap) {
        if (rawHardCap === 'none' || rawHardCap === 'null') {
          hardCapOverride = null
        } else {
          hardCapOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_HARD_CAP_TOKENS')
        }
      }
      const overageUnitOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_OVERAGE_UNIT_TOKENS')
      const overageCreditsOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT')
      const minCreditsOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE')
      const cacheWeightOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_CACHE_READ_WEIGHT_BPS')
      const outputWeightOverride = parseOptionalEnvInt(env, 'USAGE_QUOTA_OUTPUT_WEIGHT_BPS')
      const waiveFlatOverride = parseOptionalEnvBoolean(env, 'USAGE_QUOTA_WAIVE_FLAT_REVISION_FEE')
      const hardCapMessageOverride = env.USAGE_QUOTA_HARD_CAP_MESSAGE?.trim()

      const nextOverageMode = overageModeOverride ?? baseQuota?.overageMode ?? 'hard_stop'

      const mergedRaw: Record<string, unknown> = {
        ...(baseQuota ?? {}),
        ...(enabledOverride !== undefined ? { enabled: enabledOverride } : {}),
        ...(includedOverride !== undefined ? { includedTokensPerProject: includedOverride } : {}),
        ...(warnPercentOverride !== undefined ? { warnAtPercent: warnPercentOverride } : {}),
        ...(overageModeOverride !== undefined ? { overageMode: overageModeOverride } : {}),
        ...(overageUnitOverride !== undefined ? { overageUnitTokens: overageUnitOverride } : {}),
        ...(overageCreditsOverride !== undefined
          ? { overageCreditsPerUnit: overageCreditsOverride }
          : {}),
        ...(minCreditsOverride !== undefined ? { minCreditsToContinue: minCreditsOverride } : {}),
        ...(cacheWeightOverride !== undefined ? { cacheReadWeightBps: cacheWeightOverride } : {}),
        ...(outputWeightOverride !== undefined ? { outputWeightBps: outputWeightOverride } : {}),
        ...(waiveFlatOverride !== undefined
          ? { waiveFlatRevisionFeeInOverage: waiveFlatOverride }
          : {}),
        ...(hardCapMessageOverride ? { hardCapMessage: hardCapMessageOverride } : {}),
      }

      if (hardCapOverride === null) {
        delete mergedRaw.hardCapTokensPerProject
      } else if (hardCapOverride !== undefined) {
        mergedRaw.hardCapTokensPerProject = hardCapOverride
      } else if (nextOverageMode === 'hard_stop' && overageModeOverride === 'hard_stop') {
        // Switching an existing metered_overage recipe to hard_stop via env clears stale metered hardCap
        delete mergedRaw.hardCapTokensPerProject
      }

      const parsedQuota: UsageQuotaPolicy = UsageQuotaPolicySchema.parse(mergedRaw)
      nextPricingPolicy.usageQuota = parsedQuota
    }
  }

  return ContainerDefinitionSchema.parse({
    ...definition,
    pricingPolicy: nextPricingPolicy,
  })
}

export function loadContainerDefinition(
  env: Record<string, string | undefined> = process.env,
  catalog: CapabilityCatalog = PLATFORM_CAPABILITY_CATALOG,
): ContainerDefinition {
  let definition: ContainerDefinition
  const recipeId = env.CONTAINER_RECIPE?.trim()

  if (env.CONTAINER_DEFINITION_JSON && env.CONTAINER_DEFINITION_JSON.trim().length > 0) {
    let raw: unknown
    try {
      raw = JSON.parse(env.CONTAINER_DEFINITION_JSON)
    } catch (err) {
      throw new Error(
        `Invalid CONTAINER_DEFINITION_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    definition = ContainerDefinitionSchema.parse(raw)
  } else if (!recipeId || recipeId === 'default' || recipeId === 'generic') {
    definition = DEFAULT_GENERIC_CONTAINER
  } else {
    const registry = getBuiltInRecipeMap()
    const found = registry.get(recipeId)
    if (!found) {
      const available = [...registry.keys()].sort().join(', ')
      throw new Error(`Unknown CONTAINER_RECIPE "${recipeId}". Available built-in recipes: ${available}`)
    }
    definition = found
  }

  definition = applyBillingAndQuotaEnvOverrides(definition, env)

  const validation = validateContainerManifest(definition, catalog)
  if (!validation.valid) {
    throw new Error(`Invalid ContainerDefinition "${definition.id}": ${validation.errors.join('; ')}`)
  }
  return definition
}

export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const container = loadContainerDefinition(env, PLATFORM_CAPABILITY_CATALOG)
  const port = Number(env.PORT ?? '3000')
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`)
  }

  const host = (env.HOST ?? '0.0.0.0').trim() || '0.0.0.0'
  const databaseUrl = (env.DATABASE_URL ?? '').trim()
  if (!databaseUrl) {
    throw new Error('Missing required DATABASE_URL environment variable')
  }

  const storageDir = path.resolve((env.STORAGE_DIR ?? '/data/sandbox').trim() || '/data/sandbox')
  const bridgeToken = (env.BRIDGE_TOKEN ?? '').trim()
  if (!bridgeToken) {
    throw new Error('Missing required BRIDGE_TOKEN environment variable')
  }

  const adminToken = env.ADMIN_TOKEN?.trim() || undefined
  const allowDevSelfTopup = env.ALLOW_DEV_SELF_TOPUP === 'true'
  const publicBaseUrl =
    (env.PUBLIC_BASE_URL ?? env.PUBLIC_ORIGIN)?.trim()?.replace(/\/+$/, '') || undefined

  const explicitAuthMode = env.AUTH_MODE?.trim()
  let authMode: AuthMode
  if (explicitAuthMode) {
    if (
      explicitAuthMode !== 'dev_header' &&
      explicitAuthMode !== 'local_account' &&
      explicitAuthMode !== 'oidc'
    ) {
      throw new Error(
        `Invalid AUTH_MODE "${explicitAuthMode}": expected "dev_header", "local_account", or "oidc"`,
      )
    }
    authMode = explicitAuthMode
  } else {
    authMode = publicBaseUrl?.startsWith('https://') ? 'local_account' : 'dev_header'
  }

  const allowDevSimulatedPayment = env.ALLOW_DEV_SIMULATED_PAYMENT === 'true' && authMode !== 'oidc'
  const explicitStarterGrant = parseOptionalEnvInt(env, 'STARTER_GRANT_CREDITS')
  const autoGrantStarterCredits = Boolean(
    (container.pricingPolicy?.starterGrantCredits ?? 0) > 0 &&
      (container.pricingPolicy?.billingMode === 'payg' ||
        (explicitStarterGrant !== undefined && explicitStarterGrant > 0)),
  )

  let oidc: OidcConfig | undefined
  if (authMode === 'oidc') {
    const issuer = (env.OIDC_ISSUER ?? '').trim()
    if (!issuer) {
      throw new Error('AUTH_MODE=oidc requires OIDC_ISSUER')
    }
    oidc = {
      issuer: issuer.replace(/\/+$/, ''),
      audience: env.OIDC_AUDIENCE?.trim() || undefined,
      jwksUri: env.OIDC_JWKS_URI?.trim() || undefined,
      clientId: env.OIDC_CLIENT_ID?.trim() || undefined,
      clientSecret: env.OIDC_CLIENT_SECRET?.trim() || undefined,
      loginUrl: env.OIDC_LOGIN_URL?.trim() || undefined,
      publicBaseUrl,
    }
  }

  const modelGatewayUrl = env.MODEL_GATEWAY_URL?.trim().replace(/\/+$/, '')
  const modelApiKey = env.MODEL_API_KEY?.trim()
  let modelGateway: ModelGatewayConfig | undefined
  if (modelGatewayUrl && modelApiKey) {
    const envModels = env.MODEL_ALLOWED_MODELS?.split(',')
      .map((m) => m.trim())
      .filter(Boolean)
    const primitiveCfgModels = container.primitives.find((p) => p.id === 'model_compute')?.config
      ?.allowedModels
    const manifestModels = Array.isArray(primitiveCfgModels)
      ? primitiveCfgModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : []
    modelGateway = {
      baseUrl: modelGatewayUrl,
      apiKey: modelApiKey,
      allowedModels: envModels && envModels.length > 0 ? envModels : manifestModels,
    }
  }

  const epay = loadEpayConfig(env)

  const sessionSecret =
    env.SESSION_SECRET?.trim() ||
    createHmac('sha256', bridgeToken)
      .update('ar-container-session-secret-v1')
      .digest('hex')

  const cookieSecure =
    env.COOKIE_SECURE !== undefined
      ? env.COOKIE_SECURE === 'true' || env.COOKIE_SECURE === '1'
      : env.NODE_ENV === 'production'

  const maxUploadBytes = Number(env.MAX_UPLOAD_BYTES ?? String(container.bridgePolicy.maxFileBytes))
  const webDir = path.resolve(import.meta.dirname, '../web')

  return {
    port,
    host,
    databaseUrl,
    storageDir,
    bridgeToken,
    adminToken,
    authMode,
    allowDevSelfTopup,
    allowDevSimulatedPayment,
    autoGrantStarterCredits,
    sessionSecret,
    cookieSecure,
    publicBaseUrl,
    oidc,
    modelGateway,
    epay,
    container,
    catalog: PLATFORM_CAPABILITY_CATALOG,
    webDir,
    maxUploadBytes: Number.isFinite(maxUploadBytes) && maxUploadBytes > 0 ? maxUploadBytes : 52_428_800,
    ssePollIntervalMs: Math.max(100, Number(env.SSE_POLL_INTERVAL_MS ?? '1000')),
    sseKeepaliveIntervalMs: Math.max(1000, Number(env.SSE_KEEPALIVE_INTERVAL_MS ?? '15000')),
  }
}
