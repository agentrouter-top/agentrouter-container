import type {
  BillingAuthorityMode,
  BridgeAgentProfileResponse,
  CapabilityCatalog,
  ContainerDefinition,
  DelegationLevel,
  DeliveryReleaseMode,
  MeshSameTenantPolicy,
} from '@agentrouter-top/container-protocol'
import type { RuntimeEntitlementsConfig } from '../domains/billing/entitlements-service.ts'
import type { LaneQuotaPolicyOverride } from '../domains/billing/lane-quota-policy.ts'
import type { SwarmEntitlementDowngradeMode } from '../domains/billing/plan-catalog-repo.ts'
import type { ExternalIngestConfig } from '../domains/external-ingest/index.ts'
import type { EpayConfig } from '../payment.ts'

export type EnvMap = Record<string, string | undefined>

export type AuthMode = 'dev_header' | 'local_account' | 'oidc'

export type AsrProviderKind = 'openai_compat' | 'gemini'

export type VoiceLiveProviderKind = 'gemini' | 'moss_live'

export type ExecutionMode = 'local_bridge' | 'cloud_sandbox'

export interface OidcConfig {
  issuer: string
  audience?: string
  jwksUri?: string
  clientId?: string
  clientSecret?: string
  loginUrl?: string
  publicBaseUrl?: string
  signinInterfaceUrl?: string
}

export interface ModelGatewayConfig {
  baseUrl: string
  apiKey: string
  allowedModels: string[]
}

export interface SignalIntakeConfig {
  webhookSecret: string | null
  replayWindowSeconds: number
  defaultOwnerSubject: string
}

export type ApprovalCallbackMode = 'none' | 'webhook' | 'store_operator'

export interface ApprovalCallbackConfig {
  mode: ApprovalCallbackMode
  url: string | null
  /** Strictly APPROVAL_CALLBACK_SECRET; never falls back to SIGNAL_WEBHOOK_SECRET. */
  secret: string | null
  storeOperatorToken: string | null
  timeoutMs: number
  pollIntervalMs: number
}

export type AiAccessGateMode = 'open' | 'authenticated' | 'allowlist_or_invite'

export interface AiInviteCodeSeed {
  code: string
  maxUses: number
}

export interface AiAccessGateConfig {
  mode: AiAccessGateMode
  allowlistAccounts: string[]
  inviteCodes: AiInviteCodeSeed[]
  rateLimitTurnsPerMinute: number
  rateLimitIpTurnsPerMinute: number
  concurrentTurnLockEnabled: boolean
  inFlightTurnTtlSeconds: number
  dailyAccountTokenCap: number
  paidDailyAccountTokenCap?: number
  dailyProjectTurnCap: number
  paidDailyProjectTurnCap?: number
  globalDailyTokenCap: number
}

export const DEFAULT_MAX_PROJECT_STORAGE_BYTES = 20 * 1024 * 1024 * 1024 // 20 GB

export type StorageProviderKind = 'local' | 's3'

export interface S3StorageRuntimeConfig {
  endpoint: string
  publicEndpoint?: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  forcePathStyle: boolean
  keyPrefix?: string
  presignExpiresSeconds: number
}

export interface StorageRuntimeConfig {
  provider: StorageProviderKind
  localDir: string
  s3?: S3StorageRuntimeConfig
}

export interface StoreBillingConfig {
  baseUrl: string | null
  appId: string
  appSecret: string | null
  webhookSecret: string | null
  webhookReplayWindowSeconds: number
  entitlementWebhookSecret?: string | null
  entitlementWebhookMaxSkewSeconds?: number
  snapshotCacheTtlMs: number
  debitTimeoutMs: number
  snapshotTimeoutMs: number
  outboxPollIntervalMs: number
  checkoutOrigin: string | null
  tierMetersEnabled?: boolean
  allowWalletDraw?: boolean
}

export type PersonaStoreMode = 'auto' | 'local' | 'remote'

export interface PersonaStoreConfig {
  baseUrl: string | null
  token: string | null
  mode: PersonaStoreMode
  timeoutMs: number
  pathPrefix: string | null
  isPrivateControlUrl: boolean
}

export interface RuntimeConfig {
  port: number
  host: string
  databaseUrl: string
  storageDir: string
  storage: StorageRuntimeConfig
  bridgeToken: string
  operatorToken?: string
  adminToken?: string
  authMode: AuthMode
  allowDevSelfTopup: boolean
  allowDevSimulatedPayment: boolean
  autoGrantStarterCredits: boolean
  sessionSecret: string
  cookieSecure: boolean
  corsAllowedOrigins: string[]
  publicBaseUrl?: string
  oidc?: OidcConfig
  modelGateway?: ModelGatewayConfig
  epay?: EpayConfig
  container: ContainerDefinition
  catalog: CapabilityCatalog
  webDir: string
  maxUploadBytes: number
  maxProjectStorageBytes: number
  officePreviewGotenbergUrl: string | null
  officePreviewTimeoutMs: number
  officePreviewMaxBytes: number
  asrProvider: AsrProviderKind
  asrBaseUrl: string
  asrApiKey: string
  asrModel: string
  asrTimeoutMs: number
  asrMaxBytes: number
  asrMaxDurationSec: number
  asrEnabled: boolean
  voiceLiveProvider: VoiceLiveProviderKind
  voiceLiveBaseUrl: string
  voiceLiveApiKey: string
  voiceLiveModel: string
  voiceLiveEnabled: boolean
  voiceLiveMaxSessionSec: number
  voiceLiveIdleTimeoutMs: number
  ttsBaseUrl: string
  ttsApiKey: string
  ttsModel: string
  ttsVoice: string
  ttsTimeoutMs: number
  ttsEnabled: boolean
  imFriendCardSecret?: string
  meetingWorkerConcurrency: number
  meetingWorkerPollMs: number
  meetingAsrChunkTimeoutMs: number
  meetingAsrLongTimeoutMs: number
  ssePollIntervalMs: number
  sseKeepaliveIntervalMs: number
  shutdownPrestopDelayMs: number
  shutdownMaxDrainMs: number
  storeTelemetryUrl: string | null
  storeTelemetryToken: string | null
  storeProjectId: string | null
  containerAppId: string
  executionMode: ExecutionMode
  telemetryFlushIntervalMs: number
  businessSyncIntervalMs: number
  agentProfile: BridgeAgentProfileResponse
  signalIntake: SignalIntakeConfig
  approvalCallback: ApprovalCallbackConfig
  operatorSubjects: string[]
  autoReleaseSubjects: Set<string>
  maxActiveProjectsPerAccount: number
  entitlements: RuntimeEntitlementsConfig
  billingAuthorityMode: BillingAuthorityMode
  storeBilling: StoreBillingConfig
  personaStore: PersonaStoreConfig
  swarmEntitlementDowngradeMode: SwarmEntitlementDowngradeMode
  trialFingerprintSalt: string
  laneQuotaEnvOverride: LaneQuotaPolicyOverride | null
  delegationLevelOverride: DelegationLevel | null
  deliveryReleaseMode: DeliveryReleaseMode
  aiAccessGate: AiAccessGateConfig
  accessGateEventsRetentionDays: number
  accessGateEventsMaxRows: number
  accessGateEventCoalesceMs: number
  executorAffinityGraceMs: number
  executorOnlineTtlMs: number
  strictLeaseFencing: boolean
  minClaimHeadroomPct: number
  quotaYieldDeltaPct: number
  affinityMinHeadroomPct: number
  watchWorkerRoutingTtlMs: number
  meshSameTenantPolicy: MeshSameTenantPolicy
  meshRateLimitPairPerMin: number
  wechatAllowFundedPilotGuests: boolean
  externalIngest: ExternalIngestConfig
}
