import { createHmac } from 'node:crypto'
import type { ContainerDefinition } from '@agentrouter-top/container-protocol'
import { parseCsvList } from './env-helpers.ts'
import type { AuthMode, EnvMap, ModelGatewayConfig, OidcConfig } from './types.ts'

export interface AuthRuntimeConfigSlice {
  bridgeToken: string
  operatorToken?: string
  adminToken?: string
  authMode: AuthMode
  allowDevSelfTopup: boolean
  allowDevSimulatedPayment: boolean
  sessionSecret: string
  cookieSecure: boolean
  corsAllowedOrigins: string[]
  publicBaseUrl?: string
  oidc?: OidcConfig
  modelGateway?: ModelGatewayConfig
  operatorSubjects: string[]
  autoReleaseSubjects: Set<string>
}

const DEV_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export function parseSigninInterfaceUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid SIGNIN_INTERFACE_URL "${trimmed}": must be a valid HTTPS or localhost URL`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Invalid SIGNIN_INTERFACE_URL: credentials, query strings, and fragments are not allowed')
  }
  const isHttps = parsed.protocol === 'https:'
  const isLocalHttp = parsed.protocol === 'http:' && DEV_HTTP_HOSTS.has(parsed.hostname.toLowerCase())
  if (!parsed.hostname || (!isHttps && !isLocalHttp)) {
    throw new Error(
      `Invalid SIGNIN_INTERFACE_URL "${trimmed}": must use https:// (or http://localhost / http://127.0.0.1 in development)`,
    )
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${cleanPath}`
}

export function loadAuthAndGatewayConfig(
  env: EnvMap,
  container: ContainerDefinition,
): AuthRuntimeConfigSlice {
  const bridgeToken = (env.BRIDGE_TOKEN ?? '').trim()
  if (!bridgeToken) {
    throw new Error('Missing required BRIDGE_TOKEN environment variable')
  }

  const operatorToken = env.OPERATOR_TOKEN?.trim() || undefined
  const adminToken = env.ADMIN_TOKEN?.trim() || undefined
  if (operatorToken && operatorToken === bridgeToken) {
    throw new Error(
      'SECURITY VIOLATION: OPERATOR_TOKEN must not equal BRIDGE_TOKEN (hard privilege separation required)',
    )
  }
  if (adminToken && adminToken === bridgeToken) {
    throw new Error(
      'SECURITY VIOLATION: ADMIN_TOKEN must not equal BRIDGE_TOKEN (hard privilege separation required)',
    )
  }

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

  const signinInterfaceUrl = parseSigninInterfaceUrl(env.SIGNIN_INTERFACE_URL)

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
      signinInterfaceUrl,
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

  const sessionSecret =
    env.SESSION_SECRET?.trim() ||
    createHmac('sha256', bridgeToken)
      .update('ar-container-session-secret-v1')
      .digest('hex')

  const cookieSecure =
    env.COOKIE_SECURE !== undefined
      ? env.COOKIE_SECURE === 'true' || env.COOKIE_SECURE === '1'
      : env.NODE_ENV === 'production'

  const operatorSubjects = parseCsvList(env.OPERATOR_SUBJECTS)
  const autoReleaseSubjects = new Set(parseCsvList(env.AUTO_RELEASE_SUBJECTS))

  return {
    bridgeToken,
    operatorToken,
    adminToken,
    authMode,
    allowDevSelfTopup,
    allowDevSimulatedPayment,
    sessionSecret,
    cookieSecure,
    corsAllowedOrigins: parseCsvList(env.CORS_ALLOWED_ORIGINS),
    publicBaseUrl,
    oidc,
    modelGateway,
    operatorSubjects,
    autoReleaseSubjects,
  }
}
