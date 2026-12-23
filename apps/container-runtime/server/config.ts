import { createHmac } from 'node:crypto'
import path from 'node:path'
import {
  ContainerDefinitionSchema,
  PLATFORM_CAPABILITY_CATALOG,
  validateContainerManifest,
  type CapabilityCatalog,
  type ContainerDefinition,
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
