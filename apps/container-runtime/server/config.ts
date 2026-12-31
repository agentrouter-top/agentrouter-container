import path from 'node:path'
import { PLATFORM_CAPABILITY_CATALOG } from '@agentrouter-top/container-protocol'
import { loadExternalIngestConfig } from './domains/external-ingest/index.ts'
import { loadAgentProfile } from './config/agent-profile.ts'
import {
  loadAccessGateConfig,
  loadExecutorAndShutdownConfig,
  loadImAndMeshConfig,
  loadSignalsAndCallbacksConfig,
} from './config/env-access-gate-im.ts'
import { loadAuthAndGatewayConfig } from './config/env-auth.ts'
import {
  loadBillingAndStoreConfig,
  loadStoreTelemetryConfig,
} from './config/env-billing-store.ts'
import {
  loadPreviewAndVoiceConfig,
  loadStorageCapsConfig,
  loadStorageConfig,
} from './config/env-storage-preview.ts'
import { loadContainerDefinition } from './config/recipe-loader.ts'
import type { RuntimeConfig } from './config/types.ts'

export {
  DEFAULT_GENERIC_CONTAINER,
  loadContainerDefinition,
} from './config/recipe-loader.ts'

export {
  resolveEffectiveReleaseMode,
  resolveProjectEffectiveReleaseMode,
} from './config/env-helpers.ts'

export {
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  type AiAccessGateConfig,
  type AiAccessGateMode,
  type AiInviteCodeSeed,
  type ApprovalCallbackConfig,
  type ApprovalCallbackMode,
  type AuthMode,
  type ExecutionMode,
  type ModelGatewayConfig,
  type OidcConfig,
  type PersonaStoreConfig,
  type PersonaStoreMode,
  type RuntimeConfig,
  type S3StorageRuntimeConfig,
  type SignalIntakeConfig,
  type StorageProviderKind,
  type StorageRuntimeConfig,
  type StoreBillingConfig,
} from './config/types.ts'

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

  const storageSlice = loadStorageConfig(env)
  const authSlice = loadAuthAndGatewayConfig(env, container)
  const storageCapsSlice = loadStorageCapsConfig(env, container)
  const webDirOverride = (env.WEB_DIR ?? '').trim()
  const webDir = webDirOverride
    ? path.resolve(webDirOverride)
    : path.resolve(import.meta.dirname, '../web')

  const telemetrySlice = loadStoreTelemetryConfig(env, authSlice.publicBaseUrl, container.id)
  const agentProfile = loadAgentProfile(env, container, telemetrySlice.executionMode)
  const signalsSlice = loadSignalsAndCallbacksConfig(env, container)
  const billingSlice = loadBillingAndStoreConfig(env, {
    container,
    containerAppId: telemetrySlice.containerAppId,
    sessionSecret: authSlice.sessionSecret,
  })
  const accessGateSlice = loadAccessGateConfig(env)
  const executorSlice = loadExecutorAndShutdownConfig(env)
  const previewVoiceSlice = loadPreviewAndVoiceConfig(env)
  const imMeshSlice = loadImAndMeshConfig(env)

  const externalIngest = loadExternalIngestConfig(env, {
    authMode: authSlice.authMode,
    sessionSecret: authSlice.sessionSecret,
    isProduction: env.NODE_ENV === 'production',
  })

  return {
    port,
    host,
    databaseUrl,
    ...storageSlice,
    bridgeToken: authSlice.bridgeToken,
    operatorToken: authSlice.operatorToken,
    adminToken: authSlice.adminToken,
    authMode: authSlice.authMode,
    allowDevSelfTopup: authSlice.allowDevSelfTopup,
    allowDevSimulatedPayment: authSlice.allowDevSimulatedPayment,
    autoGrantStarterCredits: billingSlice.autoGrantStarterCredits,
    sessionSecret: authSlice.sessionSecret,
    cookieSecure: authSlice.cookieSecure,
    corsAllowedOrigins: authSlice.corsAllowedOrigins,
    publicBaseUrl: authSlice.publicBaseUrl,
    oidc: authSlice.oidc,
    modelGateway: authSlice.modelGateway,
    epay: billingSlice.epay,
    container,
    catalog: PLATFORM_CAPABILITY_CATALOG,
    webDir,
    ...storageCapsSlice,
    ...previewVoiceSlice,
    ...imMeshSlice,
    ...executorSlice,
    ...telemetrySlice,
    businessSyncIntervalMs: billingSlice.businessSyncIntervalMs,
    agentProfile,
    ...signalsSlice,
    operatorSubjects: authSlice.operatorSubjects,
    autoReleaseSubjects: authSlice.autoReleaseSubjects,
    maxActiveProjectsPerAccount: billingSlice.maxActiveProjectsPerAccount,
    entitlements: billingSlice.entitlements,
    billingAuthorityMode: billingSlice.billingAuthorityMode,
    storeBilling: billingSlice.storeBilling,
    personaStore: billingSlice.personaStore,
    swarmEntitlementDowngradeMode: billingSlice.swarmEntitlementDowngradeMode,
    trialFingerprintSalt: billingSlice.trialFingerprintSalt,
    laneQuotaEnvOverride: billingSlice.laneQuotaEnvOverride,
    ...accessGateSlice,
    externalIngest,
  }
}
