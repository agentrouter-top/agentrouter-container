import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  BillingModeSchema,
  BridgeAgentProfileResponseSchema,
  CliStreamProfileInputSchema,
  CliStreamTierSchema,
  ContainerDefinitionSchema,
  DelegationLevelSchema,
  DeliveryReleaseModeSchema,
  MeshSameTenantPolicySchema,
  MonthlyPlanDefinitionSchema,
  PLATFORM_CAPABILITY_CATALOG,
  UsageQuotaPolicySchema,
  resolveCliStreamProfile,
  validateContainerManifest,
  type BillingAuthorityMode,
  type BridgeAgentProfileResponse,
  type CapabilityCatalog,
  type CliStreamProfile,
  type CliStreamProfileInput,
  type ContainerDefinition,
  type DelegationLevel,
  type DeliveryReleaseMode,
  type MeshSameTenantPolicy,
  type UsageQuotaPolicy,
} from '@agentrouter-top/container-protocol'
import * as builtInRecipes from '@agentrouter-top/container-protocol/recipes'
import {
  attachRuntimeEntitlementsConfig,
  buildRuntimeEntitlementsConfig,
  extractRawPlanEntitlementOverlays,
  getAttachedRuntimeEntitlementsConfig,
  type RawMonthlyPlanOverlay,
  type RuntimeEntitlementsConfig,
} from './domains/billing/entitlements-service.ts'
import {
  parseBillingAuthorityMode,
  parseSwarmEntitlementDowngradeMode,
  type SwarmEntitlementDowngradeMode,
} from './domains/billing/plan-catalog-repo.ts'
import { resolveTrialFingerprintSalt } from './domains/billing/trial-grants-repo.ts'
import {
  parseLaneQuotaEnvOverrides,
  type LaneQuotaPolicyOverride,
} from './domains/billing/lane-quota-policy.ts'
import {
  parseModelTierOverridesEnv,
  parseModelTierWeightsEnv,
} from './domains/billing/model-tier-metering.ts'
import {
  loadExternalIngestConfig,
  type ExternalIngestConfig,
} from './domains/external-ingest/index.ts'
import { loadEpayConfig, type EpayConfig } from './payment.ts'
import { FINANCE_AGENT_INSTRUCTIONS_MD } from './recipes/finance-copilot.ts'
import { DEFAULT_S3_PRESIGN_EXPIRES_SECONDS } from './storage/s3-provider.ts'
import {
  MAX_PRESIGN_EXPIRES_SECONDS,
  parseEndpointUrl,
  sanitizeBucketName,
  sanitizeKeyPrefix,
  sanitizeRegion,
} from './storage/s3-sigv4.ts'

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

export type ExecutionMode = 'local_bridge' | 'cloud_sandbox'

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
  snapshotCacheTtlMs: number
  debitTimeoutMs: number
  snapshotTimeoutMs: number
  outboxPollIntervalMs: number
  checkoutOrigin: string | null
  tierMetersEnabled?: boolean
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
  asrBaseUrl: string
  asrApiKey: string
  asrModel: string
  asrTimeoutMs: number
  asrMaxBytes: number
  asrMaxDurationSec: number
  asrEnabled: boolean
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

export function resolveEffectiveReleaseMode(
  config: {
    deliveryReleaseMode: DeliveryReleaseMode
    autoReleaseSubjects: ReadonlySet<string>
  },
  projectOwnerSubject: string | null | undefined,
): DeliveryReleaseMode {
  if (config.deliveryReleaseMode !== 'manual_release') {
    return 'auto'
  }
  const owner = typeof projectOwnerSubject === 'string' ? projectOwnerSubject.trim() : ''
  if (owner && config.autoReleaseSubjects.has(owner)) {
    return 'auto'
  }
  return 'manual_release'
}

export function resolveProjectEffectiveReleaseMode(
  projectDeliveryReleaseMode: DeliveryReleaseMode | string | null | undefined,
  projectOwnerSubject: string | null | undefined,
  autoReleaseSubjects?: ReadonlySet<string> | null,
): DeliveryReleaseMode {
  const storedMode: DeliveryReleaseMode =
    projectDeliveryReleaseMode === 'manual_release' ? 'manual_release' : 'auto'
  if (storedMode !== 'manual_release') {
    return 'auto'
  }
  const owner = typeof projectOwnerSubject === 'string' ? projectOwnerSubject.trim() : ''
  if (owner && autoReleaseSubjects?.has(owner)) {
    return 'auto'
  }
  return 'manual_release'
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
  planOverlaysById?: Map<string, RawMonthlyPlanOverlay>,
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
    'USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON',
    'USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON',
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
    const { plansForSchema, overlaysByPlanId } = extractRawPlanEntitlementOverlays(parsedJson)
    nextPricingPolicy.monthlyPlans = z.array(MonthlyPlanDefinitionSchema).parse(plansForSchema)
    if (planOverlaysById) {
      planOverlaysById.clear()
      for (const [planId, overlay] of overlaysByPlanId.entries()) {
        planOverlaysById.set(planId, overlay)
      }
    }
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
      const modelTierWeightsOverride = parseModelTierWeightsEnv(
        env.USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON,
      )
      const modelTierOverridesEnv = parseModelTierOverridesEnv(
        env.USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON,
      )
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
        ...(modelTierWeightsOverride !== undefined
          ? {
              modelTierWeightsBps: {
                ...(baseQuota?.modelTierWeightsBps ?? {}),
                ...modelTierWeightsOverride,
              },
            }
          : {}),
        ...(modelTierOverridesEnv !== undefined
          ? {
              modelTierOverrides: {
                ...(baseQuota?.modelTierOverrides ?? {}),
                ...modelTierOverridesEnv,
              },
            }
          : {}),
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
  const planOverlaysById = new Map<string, RawMonthlyPlanOverlay>()
  let rawDefinitionEntitlementDefinitions: unknown = undefined
  let rawDefinitionDefaultEntitlements: unknown = undefined

  if (env.CONTAINER_DEFINITION_JSON && env.CONTAINER_DEFINITION_JSON.trim().length > 0) {
    let raw: unknown
    try {
      raw = JSON.parse(env.CONTAINER_DEFINITION_JSON)
    } catch (err) {
      throw new Error(
        `Invalid CONTAINER_DEFINITION_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rawObj = raw as Record<string, unknown>
      const rawPricing =
        rawObj.pricingPolicy && typeof rawObj.pricingPolicy === 'object' && !Array.isArray(rawObj.pricingPolicy)
          ? (rawObj.pricingPolicy as Record<string, unknown>)
          : null
      if (rawPricing) {
        if (rawPricing.entitlementDefinitions !== undefined) {
          rawDefinitionEntitlementDefinitions = rawPricing.entitlementDefinitions
        }
        if (rawPricing.defaultEntitlements !== undefined) {
          rawDefinitionDefaultEntitlements = rawPricing.defaultEntitlements
        }
        if (Array.isArray(rawPricing.monthlyPlans)) {
          const extracted = extractRawPlanEntitlementOverlays(rawPricing.monthlyPlans)
          for (const [planId, overlay] of extracted.overlaysByPlanId.entries()) {
            planOverlaysById.set(planId, overlay)
          }
          raw = {
            ...rawObj,
            pricingPolicy: {
              ...rawPricing,
              monthlyPlans: extracted.plansForSchema,
            },
          }
        }
      }
    }
    definition = ContainerDefinitionSchema.parse(raw)
    if (definition.agentProfile === undefined) {
      const builtIn = getBuiltInRecipeMap().get(definition.id)
      if (builtIn?.agentProfile) {
        definition = ContainerDefinitionSchema.parse({
          ...definition,
          agentProfile: builtIn.agentProfile,
        })
      }
    }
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

  definition = applyBillingAndQuotaEnvOverrides(definition, env, planOverlaysById)

  const validation = validateContainerManifest(definition, catalog)
  if (!validation.valid) {
    throw new Error(`Invalid ContainerDefinition "${definition.id}": ${validation.errors.join('; ')}`)
  }

  const maxActiveProjectsRaw = parseOptionalEnvInt(env, 'MAX_ACTIVE_PROJECTS_PER_ACCOUNT')
  if (maxActiveProjectsRaw !== undefined && maxActiveProjectsRaw < 0) {
    throw new Error(
      `Invalid MAX_ACTIVE_PROJECTS_PER_ACCOUNT="${maxActiveProjectsRaw}" (must be >= 0)`,
    )
  }
  const entitlementsConfig = buildRuntimeEntitlementsConfig({
    container: definition,
    env,
    planOverlaysById,
    rawDefinitionEntitlementDefinitions,
    rawDefinitionDefaultEntitlements,
    maxActiveProjectsPerAccount: maxActiveProjectsRaw ?? 0,
  })
  attachRuntimeEntitlementsConfig(definition, entitlementsConfig)

  return definition
}

function loadAgentProfile(
  env: Record<string, string | undefined>,
  container: ContainerDefinition,
  executionMode: ExecutionMode,
): BridgeAgentProfileResponse {
  let fromJson: Record<string, unknown> = {}
  const rawProfileJson = env.AGENT_PROFILE_JSON?.trim()
  if (rawProfileJson) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawProfileJson)
    } catch (err) {
      throw new Error(
        `Invalid AGENT_PROFILE_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid AGENT_PROFILE_JSON: expected a JSON object')
    }
    fromJson = parsed as Record<string, unknown>
  }

  let instructionsFromFile: string | undefined
  const instructionsFilePath = env.AGENT_INSTRUCTIONS_FILE?.trim()
  if (instructionsFilePath) {
    try {
      instructionsFromFile = readFileSync(path.resolve(instructionsFilePath), 'utf8')
    } catch (err) {
      throw new Error(
        `Failed to read AGENT_INSTRUCTIONS_FILE "${instructionsFilePath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  const pickOptionalStr = (envKey: string, jsonKey: string): string | null => {
    const envVal = env[envKey]?.trim()
    if (envVal) return envVal
    const jsonVal = fromJson[jsonKey]
    if (typeof jsonVal === 'string' && jsonVal.trim()) return jsonVal.trim()
    return null
  }

  const recipe = pickOptionalStr('AGENT_RECIPE', 'recipe') ?? container.id
  const rawExecMode = pickOptionalStr('AGENT_EXECUTION_MODE', 'executionMode') ?? executionMode
  const isolationProfileId = pickOptionalStr('AGENT_ISOLATION_PROFILE_ID', 'isolationProfileId')
  const bundleRef = pickOptionalStr('AGENT_BUNDLE_REF', 'bundleRef')
  const bundleVersion = pickOptionalStr('AGENT_BUNDLE_VERSION', 'bundleVersion')
  const checksum = pickOptionalStr('AGENT_BUNDLE_CHECKSUM', 'checksum')
  const defaultRunner = pickOptionalStr('AGENT_DEFAULT_RUNNER', 'defaultRunner')
  const frontdeskModel = pickOptionalStr('AGENT_FRONTDESK_MODEL', 'frontdeskModel')
  const workerModel = pickOptionalStr('AGENT_WORKER_MODEL', 'workerModel')

  const maxSpecEnv = parseOptionalEnvInt(env, 'AGENT_MAX_CONCURRENT_SPECIALISTS')
  const maxSpecJson =
    typeof fromJson.maxConcurrentSpecialists === 'number'
      ? fromJson.maxConcurrentSpecialists
      : null
  const maxConcurrentSpecialists = maxSpecEnv ?? maxSpecJson

  const defaultRecipeInstructions =
    container.id === 'finance-copilot-v1' ? FINANCE_AGENT_INSTRUCTIONS_MD : null

  const instructionsMarkdown =
    instructionsFromFile ??
    (env.AGENT_INSTRUCTIONS_MARKDOWN?.trim() ||
      (typeof fromJson.instructionsMarkdown === 'string' && fromJson.instructionsMarkdown.trim()
        ? fromJson.instructionsMarkdown
        : defaultRecipeInstructions))

  const coordinatorLabel =
    fromJson.coordinatorLabel === null
      ? null
      : typeof fromJson.coordinatorLabel === 'string' && fromJson.coordinatorLabel.trim()
        ? fromJson.coordinatorLabel.trim()
        : container.agentProfile?.coordinatorLabel

  const qaLoopEnabled =
    typeof fromJson.qaLoopEnabled === 'boolean'
      ? fromJson.qaLoopEnabled
      : container.agentProfile?.qaLoopEnabled

  const specialists =
    fromJson.specialists !== undefined
      ? fromJson.specialists
      : container.agentProfile?.specialists

  const rawCliStreamProfileJson = env.AGENT_CLI_STREAM_PROFILE_JSON?.trim()
  const rawCliStreamTier = env.AGENT_CLI_STREAM_TIER?.trim()

  const hasExplicitProfile = Boolean(
    rawProfileJson ||
      env.AGENT_RECIPE?.trim() ||
      env.AGENT_EXECUTION_MODE?.trim() ||
      env.AGENT_BUNDLE_REF?.trim() ||
      env.AGENT_BUNDLE_VERSION?.trim() ||
      env.AGENT_ISOLATION_PROFILE_ID?.trim() ||
      env.AGENT_BUNDLE_CHECKSUM?.trim() ||
      instructionsFilePath ||
      env.AGENT_DEFAULT_RUNNER?.trim() ||
      env.AGENT_FRONTDESK_MODEL?.trim() ||
      env.AGENT_WORKER_MODEL?.trim() ||
      maxSpecEnv !== undefined ||
      env.AGENT_INSTRUCTIONS_MARKDOWN?.trim() ||
      rawCliStreamProfileJson ||
      rawCliStreamTier,
  )

  const updatedAt =
    typeof fromJson.updatedAt === 'string' && fromJson.updatedAt.trim()
      ? fromJson.updatedAt.trim()
      : hasExplicitProfile
        ? new Date().toISOString()
        : null

  try {
    let cliStreamProfileInput: unknown = container.agentProfile?.cliStreamProfile
    if (fromJson.cliStreamProfile !== undefined) {
      cliStreamProfileInput = fromJson.cliStreamProfile
    }

    let cliStreamProfile: CliStreamProfile | null
    if (cliStreamProfileInput === null && !rawCliStreamProfileJson && !rawCliStreamTier) {
      cliStreamProfile = null
    } else {
      let baseInput: CliStreamProfileInput = {}
      if (
        cliStreamProfileInput &&
        typeof cliStreamProfileInput === 'object' &&
        !Array.isArray(cliStreamProfileInput)
      ) {
        baseInput = CliStreamProfileInputSchema.parse(cliStreamProfileInput)
      } else if (cliStreamProfileInput !== undefined && cliStreamProfileInput !== null) {
        throw new Error('Invalid agentProfile.cliStreamProfile: expected an object')
      }

      if (rawCliStreamProfileJson) {
        let parsed: unknown
        try {
          parsed = JSON.parse(rawCliStreamProfileJson)
        } catch (err) {
          throw new Error(
            `Invalid AGENT_CLI_STREAM_PROFILE_JSON: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Invalid AGENT_CLI_STREAM_PROFILE_JSON: expected a JSON object')
        }
        const envInput = CliStreamProfileInputSchema.parse(parsed)
        if (envInput.tier && envInput.tier !== baseInput.tier) {
          baseInput = envInput
        } else {
          baseInput = { ...baseInput, ...envInput }
        }
      }

      if (rawCliStreamTier) {
        const parsedTier = CliStreamTierSchema.parse(rawCliStreamTier)
        if (rawCliStreamProfileJson) {
          const envInput = CliStreamProfileInputSchema.parse(JSON.parse(rawCliStreamProfileJson))
          baseInput = { ...envInput, tier: parsedTier }
        } else {
          baseInput = { tier: parsedTier }
        }
      }

      cliStreamProfile = resolveCliStreamProfile(baseInput)
    }

    return BridgeAgentProfileResponseSchema.parse({
      recipe,
      executionMode: rawExecMode,
      isolationProfileId,
      bundleRef,
      bundleVersion,
      checksum,
      defaultRunner,
      frontdeskModel,
      workerModel,
      maxConcurrentSpecialists,
      instructionsMarkdown,
      ...(coordinatorLabel !== undefined ? { coordinatorLabel } : {}),
      ...(qaLoopEnabled !== undefined ? { qaLoopEnabled } : {}),
      ...(specialists !== undefined ? { specialists } : {}),
      cliStreamProfile,
      updatedAt,
    })
  } catch (err) {
    throw new Error(
      `Invalid agent profile configuration: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function deriveContainerAppId(
  publicBaseUrl: string | undefined,
  containerId: string,
): string {
  if (publicBaseUrl) {
    try {
      const hostname = new URL(publicBaseUrl).hostname.trim()
      if (hostname) {
        const appMatch = hostname.match(/^(?:dev-)?app-([a-z0-9-]+)\./i)
        if (appMatch?.[1]) {
          return appMatch[1]
        }
        return hostname
      }
    } catch {
      // ignore invalid URL and fall back to containerId
    }
  }
  return containerId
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
  const rawStorageProvider = (
    (env.STORAGE_PROVIDER ?? env.OBJECT_STORAGE_PROVIDER)?.trim().toLowerCase() || 'local'
  ) as string
  if (rawStorageProvider !== 'local' && rawStorageProvider !== 's3') {
    throw new Error(
      `Invalid STORAGE_PROVIDER "${env.STORAGE_PROVIDER ?? env.OBJECT_STORAGE_PROVIDER}": expected "local" or "s3"`,
    )
  }
  const storageProvider: StorageProviderKind = rawStorageProvider
  let storageConfig: StorageRuntimeConfig = {
    provider: 'local',
    localDir: storageDir,
  }
  if (storageProvider === 's3') {
    const rawEndpoint = env.S3_ENDPOINT?.trim() || ''
    const rawRegion = env.S3_REGION?.trim() || ''
    const rawBucket = env.S3_BUCKET?.trim() || ''
    const accessKeyId = env.S3_ACCESS_KEY_ID?.trim() || ''
    const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim() || ''
    const missing: string[] = []
    if (!rawEndpoint) missing.push('S3_ENDPOINT')
    if (!rawRegion) missing.push('S3_REGION')
    if (!rawBucket) missing.push('S3_BUCKET')
    if (!accessKeyId) missing.push('S3_ACCESS_KEY_ID')
    if (!secretAccessKey) missing.push('S3_SECRET_ACCESS_KEY')
    if (missing.length > 0) {
      throw new Error(
        `STORAGE_PROVIDER="s3" requires environment variables: ${missing.join(', ')}`,
      )
    }

    const endpoint = parseEndpointUrl(rawEndpoint).toString().replace(/\/+$/, '')
    const rawPublicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim() || ''
    const publicEndpoint = rawPublicEndpoint
      ? parseEndpointUrl(rawPublicEndpoint).toString().replace(/\/+$/, '')
      : undefined
    const region = sanitizeRegion(rawRegion)
    const bucket = sanitizeBucketName(rawBucket)
    const forcePathStyle = parseOptionalEnvBoolean(env, 'S3_FORCE_PATH_STYLE') ?? false
    const keyPrefix = sanitizeKeyPrefix(env.S3_KEY_PREFIX) || undefined
    const sessionToken = env.S3_SESSION_TOKEN?.trim() || undefined
    const presignExpiresRaw = parseOptionalEnvInt(env, 'S3_PRESIGN_EXPIRES_SECONDS')
    const presignExpiresSeconds = presignExpiresRaw ?? DEFAULT_S3_PRESIGN_EXPIRES_SECONDS
    if (presignExpiresSeconds < 60 || presignExpiresSeconds > MAX_PRESIGN_EXPIRES_SECONDS) {
      throw new Error(
        `Invalid S3_PRESIGN_EXPIRES_SECONDS="${presignExpiresSeconds}" (expected integer 60..${MAX_PRESIGN_EXPIRES_SECONDS})`,
      )
    }

    storageConfig = {
      provider: 's3',
      localDir: storageDir,
      s3: {
        endpoint,
        ...(publicEndpoint ? { publicEndpoint } : {}),
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
        forcePathStyle,
        ...(keyPrefix ? { keyPrefix } : {}),
        presignExpiresSeconds,
      },
    }
  }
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
  const rawMaxProjectStorageBytes = env.MAX_PROJECT_STORAGE_BYTES?.trim()
  let maxProjectStorageBytes = DEFAULT_MAX_PROJECT_STORAGE_BYTES
  if (rawMaxProjectStorageBytes !== undefined && rawMaxProjectStorageBytes.length > 0) {
    const parsedStorageCap = Number(rawMaxProjectStorageBytes)
    if (!Number.isFinite(parsedStorageCap) || parsedStorageCap < 0) {
      throw new Error(
        `Invalid MAX_PROJECT_STORAGE_BYTES "${rawMaxProjectStorageBytes}": expected a non-negative integer (0 = unlimited)`,
      )
    }
    maxProjectStorageBytes = Math.floor(parsedStorageCap)
  }
  const webDir = path.resolve(import.meta.dirname, '../web')

  const storeTelemetryUrl = env.STORE_TELEMETRY_URL?.trim().replace(/\/+$/, '') || null
  const storeTelemetryToken = env.STORE_TELEMETRY_TOKEN?.trim() || null
  const storeProjectId = env.STORE_PROJECT_ID?.trim() || null
  const containerAppId =
    env.CONTAINER_APP_ID?.trim() ||
    env.APP_ID?.trim() ||
    deriveContainerAppId(publicBaseUrl, container.id)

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

  const agentProfile = loadAgentProfile(env, container, executionMode)

  const replayWindowRaw = parseOptionalEnvInt(env, 'SIGNAL_REPLAY_WINDOW_SECONDS')
  const replayWindowSeconds = replayWindowRaw ?? 300
  if (replayWindowSeconds < 10 || replayWindowSeconds > 86_400) {
    throw new Error(
      `Invalid SIGNAL_REPLAY_WINDOW_SECONDS="${replayWindowSeconds}" (expected integer 10..86400)`,
    )
  }

  const signalIntake: SignalIntakeConfig = {
    webhookSecret: env.SIGNAL_WEBHOOK_SECRET?.trim() || null,
    replayWindowSeconds,
    defaultOwnerSubject:
      env.SIGNAL_DEFAULT_OWNER_SUBJECT?.trim() ||
      container.eventCatalog?.defaultOwnerSubject ||
      'ops_operator',
  }

  const rawCallbackMode = (env.APPROVAL_CALLBACK_MODE?.trim() || 'none') as string
  if (
    rawCallbackMode !== 'none' &&
    rawCallbackMode !== 'webhook' &&
    rawCallbackMode !== 'store_operator'
  ) {
    throw new Error(
      `Invalid APPROVAL_CALLBACK_MODE="${rawCallbackMode}" (expected "none", "webhook", or "store_operator")`,
    )
  }
  const approvalCallbackMode: ApprovalCallbackMode = rawCallbackMode
  const rawCallbackUrl = env.APPROVAL_CALLBACK_URL?.trim() || null
  if (rawCallbackUrl) {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawCallbackUrl)
    } catch {
      throw new Error(`Invalid APPROVAL_CALLBACK_URL: "${rawCallbackUrl}"`)
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(
        `Invalid APPROVAL_CALLBACK_URL protocol "${parsedUrl.protocol}" (expected http: or https:)`,
      )
    }
  }
  // Strictly isolated from SIGNAL_WEBHOOK_SECRET — no fallback!
  const approvalCallbackSecret = env.APPROVAL_CALLBACK_SECRET?.trim() || null
  const storeOperatorToken = env.STORE_OPERATOR_API_TOKEN?.trim() || null

  if (approvalCallbackMode === 'webhook' && !approvalCallbackSecret) {
    throw new Error(
      'APPROVAL_CALLBACK_MODE="webhook" requires APPROVAL_CALLBACK_SECRET (must not reuse SIGNAL_WEBHOOK_SECRET)',
    )
  }
  if (approvalCallbackMode === 'store_operator' && !storeOperatorToken) {
    throw new Error('APPROVAL_CALLBACK_MODE="store_operator" requires STORE_OPERATOR_API_TOKEN')
  }

  const callbackTimeoutRaw = parseOptionalEnvInt(env, 'APPROVAL_CALLBACK_TIMEOUT_MS')
  const callbackTimeoutMs = callbackTimeoutRaw ?? 10_000
  if (callbackTimeoutMs < 500) {
    throw new Error(`Invalid APPROVAL_CALLBACK_TIMEOUT_MS="${callbackTimeoutMs}" (expected >= 500)`)
  }

  const callbackPollRaw = parseOptionalEnvInt(env, 'APPROVAL_CALLBACK_POLL_INTERVAL_MS')
  const callbackPollIntervalMs = callbackPollRaw ?? 2_000
  if (callbackPollIntervalMs < 50) {
    throw new Error(
      `Invalid APPROVAL_CALLBACK_POLL_INTERVAL_MS="${callbackPollIntervalMs}" (expected >= 50)`,
    )
  }

  const approvalCallback: ApprovalCallbackConfig = {
    mode: approvalCallbackMode,
    url: rawCallbackUrl,
    secret: approvalCallbackSecret,
    storeOperatorToken,
    timeoutMs: callbackTimeoutMs,
    pollIntervalMs: callbackPollIntervalMs,
  }

  const operatorSubjects = (env.OPERATOR_SUBJECTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const autoReleaseSubjects = new Set(
    (env.AUTO_RELEASE_SUBJECTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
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
  const rawStoreBillingBaseUrl = env.STORE_BILLING_BASE_URL?.trim().replace(/\/+$/, '') || null
  if (rawStoreBillingBaseUrl) {
    let parsedStoreUrl: URL
    try {
      parsedStoreUrl = new URL(rawStoreBillingBaseUrl)
    } catch {
      throw new Error(`Invalid STORE_BILLING_BASE_URL: "${rawStoreBillingBaseUrl}"`)
    }
    if (parsedStoreUrl.protocol !== 'http:' && parsedStoreUrl.protocol !== 'https:') {
      throw new Error(`Invalid STORE_BILLING_BASE_URL protocol "${parsedStoreUrl.protocol}" (expected http: or https:)`)
    }
  }
  const rawStoreCheckoutOrigin = env.STORE_BILLING_CHECKOUT_ORIGIN?.trim().replace(/\/+$/, '') || null
  if (rawStoreCheckoutOrigin) {
    const parsedCo = new URL(rawStoreCheckoutOrigin)
    if (parsedCo.protocol !== 'http:' && parsedCo.protocol !== 'https:') {
      throw new Error(`Invalid STORE_BILLING_CHECKOUT_ORIGIN protocol "${parsedCo.protocol}"`)
    }
  }
  const storeBilling: StoreBillingConfig = {
    baseUrl: rawStoreBillingBaseUrl,
    appId: env.STORE_BILLING_APP_ID?.trim() || containerAppId,
    appSecret: env.STORE_BILLING_APP_SECRET?.trim() || null,
    webhookSecret: env.STORE_BILLING_WEBHOOK_SECRET?.trim() || null,
    webhookReplayWindowSeconds: Math.max(10, Math.min(86_400, parseOptionalEnvInt(env, 'STORE_BILLING_WEBHOOK_REPLAY_WINDOW_SECONDS') ?? 300)),
    snapshotCacheTtlMs: Math.max(0, parseOptionalEnvInt(env, 'BILLING_SNAPSHOT_CACHE_TTL_MS') ?? 15_000),
    debitTimeoutMs: Math.max(100, parseOptionalEnvInt(env, 'STORE_BILLING_DEBIT_TIMEOUT_MS') ?? 2_000),
    snapshotTimeoutMs: Math.max(100, parseOptionalEnvInt(env, 'STORE_BILLING_SNAPSHOT_TIMEOUT_MS') ?? 3_000),
    outboxPollIntervalMs: Math.max(0, parseOptionalEnvInt(env, 'BILLING_DEBIT_OUTBOX_POLL_MS') ?? 2_000),
    checkoutOrigin: rawStoreCheckoutOrigin,
    tierMetersEnabled: parseOptionalEnvBoolean(env, 'STORE_BILLING_TIER_METERS_ENABLED') ?? false,
  }

  const rawPersonaMode = env.STORE_PERSONAS_MODE?.trim() || 'auto'
  if (rawPersonaMode !== 'auto' && rawPersonaMode !== 'local' && rawPersonaMode !== 'remote') {
    throw new Error(
      `Invalid STORE_PERSONAS_MODE "${rawPersonaMode}": expected "auto", "local", or "remote"`,
    )
  }
  const personaStoreMode: PersonaStoreMode = rawPersonaMode

  const explicitPersonaUrl = env.STORE_PERSONAS_BASE_URL?.trim().replace(/\/+$/, '') || null
  const fallbackControlUrl = env.STORE_CONTROL_URL?.trim().replace(/\/+$/, '') || null
  const rawPersonaBaseUrl = explicitPersonaUrl ?? fallbackControlUrl ?? rawStoreBillingBaseUrl ?? null
  if (rawPersonaBaseUrl) {
    let parsedPersonaUrl: URL
    try {
      parsedPersonaUrl = new URL(rawPersonaBaseUrl)
    } catch {
      throw new Error(`Invalid STORE_PERSONAS_BASE_URL: "${rawPersonaBaseUrl}"`)
    }
    if (parsedPersonaUrl.protocol !== 'http:' && parsedPersonaUrl.protocol !== 'https:') {
      throw new Error(
        `Invalid STORE_PERSONAS_BASE_URL protocol "${parsedPersonaUrl.protocol}" (expected http: or https:)`,
      )
    }
  }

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

  const personaStore: PersonaStoreConfig = {
    baseUrl: rawPersonaBaseUrl,
    token: personaStoreToken,
    mode: personaStoreMode,
    timeoutMs: personaStoreTimeoutMs,
    pathPrefix: env.STORE_PERSONAS_PATH_PREFIX?.trim() || null,
    isPrivateControlUrl: Boolean(!explicitPersonaUrl && fallbackControlUrl),
  }
  const swarmEntitlementDowngradeMode = parseSwarmEntitlementDowngradeMode(env)
  const trialFingerprintSalt = resolveTrialFingerprintSalt(env, sessionSecret)

  const rawDelegationOverride = env.DELEGATION_LEVEL_OVERRIDE?.trim()
  const delegationLevelOverride = rawDelegationOverride
    ? DelegationLevelSchema.parse(rawDelegationOverride)
    : null

  const rawDeliveryReleaseMode = env.DELIVERY_RELEASE_MODE?.trim() || 'auto'
  const parsedDeliveryReleaseMode = DeliveryReleaseModeSchema.safeParse(rawDeliveryReleaseMode)
  if (!parsedDeliveryReleaseMode.success) {
    throw new Error(
      `Invalid DELIVERY_RELEASE_MODE "${rawDeliveryReleaseMode}": expected "auto" or "manual_release"`,
    )
  }
  const deliveryReleaseMode: DeliveryReleaseMode = parsedDeliveryReleaseMode.data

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

  const rawGateMode = (env.AI_ACCESS_GATE_MODE?.trim() || 'open') as string
  if (
    rawGateMode !== 'open' &&
    rawGateMode !== 'authenticated' &&
    rawGateMode !== 'allowlist_or_invite'
  ) {
    throw new Error(
      `Invalid AI_ACCESS_GATE_MODE "${rawGateMode}": expected "open", "authenticated", or "allowlist_or_invite"`,
    )
  }
  const aiGateMode: AiAccessGateMode = rawGateMode

  const allowlistAccounts = (env.AI_ALLOWLIST_ACCOUNTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const inviteCodes: AiInviteCodeSeed[] = []
  const rawInviteCodes = (env.AI_INVITE_CODES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const token of rawInviteCodes) {
    const sepIdx = token.lastIndexOf(':')
    let code = token
    let maxUses = 100
    if (sepIdx > 0) {
      const maybeCount = Number(token.slice(sepIdx + 1))
      if (Number.isInteger(maybeCount) && maybeCount > 0) {
        code = token.slice(0, sepIdx).trim()
        maxUses = maybeCount
      }
    }
    if (code) {
      inviteCodes.push({ code, maxUses })
    }
  }

  const parseNonNegCap = (key: string, fallback: number): number => {
    const v = parseOptionalEnvInt(env, key)
    if (v === undefined) return fallback
    if (v < 0) {
      throw new Error(`Invalid ${key}="${v}" (must be >= 0)`)
    }
    return v
  }

  const concurrentLockEnv = parseOptionalEnvBoolean(env, 'CONCURRENT_TURN_LOCK_ENABLED')
  const inFlightTurnTtlSeconds = Math.max(
    10,
    parseNonNegCap('INFLIGHT_TURN_LOCK_TTL_SECONDS', 180),
  )

  const aiAccessGate: AiAccessGateConfig = {
    mode: aiGateMode,
    allowlistAccounts,
    inviteCodes,
    rateLimitTurnsPerMinute: parseNonNegCap('RATE_LIMIT_TURNS_PER_MINUTE', 12),
    rateLimitIpTurnsPerMinute: parseNonNegCap('RATE_LIMIT_IP_TURNS_PER_MINUTE', 30),
    concurrentTurnLockEnabled: concurrentLockEnv ?? aiGateMode !== 'open',
    inFlightTurnTtlSeconds,
    dailyAccountTokenCap: parseNonNegCap('DAILY_ACCOUNT_TOKEN_CAP', 0),
    paidDailyAccountTokenCap: parseNonNegCap('PAID_DAILY_ACCOUNT_TOKEN_CAP', 0),
    dailyProjectTurnCap: parseNonNegCap('DAILY_PROJECT_TURN_CAP', 0),
    globalDailyTokenCap: parseNonNegCap('GLOBAL_DAILY_TOKEN_CAP', 0),
  }

  const rawGateRetentionDays = parseOptionalEnvInt(env, 'ACCESS_GATE_EVENTS_RETENTION_DAYS')
  const accessGateEventsRetentionDays = rawGateRetentionDays ?? 7
  if (accessGateEventsRetentionDays < 1 || accessGateEventsRetentionDays > 30) {
    throw new Error(
      `Invalid ACCESS_GATE_EVENTS_RETENTION_DAYS="${accessGateEventsRetentionDays}" (expected integer 1..30)`,
    )
  }

  const rawGateMaxRows = parseOptionalEnvInt(env, 'ACCESS_GATE_EVENTS_MAX_ROWS')
  const accessGateEventsMaxRows = rawGateMaxRows ?? 50_000
  if (accessGateEventsMaxRows < 1000 || accessGateEventsMaxRows > 500_000) {
    throw new Error(
      `Invalid ACCESS_GATE_EVENTS_MAX_ROWS="${accessGateEventsMaxRows}" (expected integer 1000..500000)`,
    )
  }

  const rawGateCoalesceMs = parseOptionalEnvInt(env, 'ACCESS_GATE_EVENT_COALESCE_MS')
  const accessGateEventCoalesceMs = rawGateCoalesceMs ?? 5_000
  if (accessGateEventCoalesceMs < 0 || accessGateEventCoalesceMs > 60_000) {
    throw new Error(
      `Invalid ACCESS_GATE_EVENT_COALESCE_MS="${accessGateEventCoalesceMs}" (expected integer 0..60000)`,
    )
  }

  const executorAffinityGraceMs = parseNonNegCap('AR_EXECUTOR_AFFINITY_GRACE_MS', 4_000)
  if (executorAffinityGraceMs > 60_000) {
    throw new Error(
      `Invalid AR_EXECUTOR_AFFINITY_GRACE_MS="${executorAffinityGraceMs}" (expected 0..60000)`,
    )
  }
  const executorOnlineTtlMs = Math.max(
    1_000,
    parseNonNegCap('AR_EXECUTOR_ONLINE_TTL_MS', 90_000),
  )
  const strictLeaseFencing = parseOptionalEnvBoolean(env, 'AR_STRICT_LEASE_FENCING') ?? false
  const minClaimHeadroomPct = Math.max(
    0,
    Math.min(100, parseOptionalEnvInt(env, 'AR_MIN_CLAIM_HEADROOM_PCT') ?? 10),
  )
  const quotaYieldDeltaPct = Math.max(
    1,
    Math.min(100, parseOptionalEnvInt(env, 'AR_QUOTA_YIELD_DELTA_PCT') ?? 15),
  )
  const affinityMinHeadroomPct = Math.max(
    0,
    Math.min(100, parseOptionalEnvInt(env, 'AR_AFFINITY_MIN_HEADROOM_PCT') ?? 15),
  )
  const watchWorkerRoutingTtlMs = Math.max(
    1_000,
    parseNonNegCap('AR_WATCH_WORKER_ROUTING_TTL_MS', 45_000),
  )

  const defaultShutdownPrestopDelayMs = env.NODE_ENV === 'production' ? 5_000 : 0
  const shutdownPrestopDelayMs = parseNonNegCap(
    'SHUTDOWN_PRESTOP_DELAY_MS',
    defaultShutdownPrestopDelayMs,
  )
  const shutdownMaxDrainMs = parseNonNegCap('SHUTDOWN_MAX_DRAIN_MS', 15_000)

  const rawGotenbergUrl = env.OFFICE_PREVIEW_GOTENBERG_URL?.trim().replace(/\/+$/, '') || null
  let officePreviewGotenbergUrl: string | null = null
  if (rawGotenbergUrl) {
    let parsedGotenberg: URL
    try {
      parsedGotenberg = new URL(rawGotenbergUrl)
    } catch {
      throw new Error(`Invalid OFFICE_PREVIEW_GOTENBERG_URL: "${rawGotenbergUrl}"`)
    }
    if (parsedGotenberg.protocol !== 'http:' && parsedGotenberg.protocol !== 'https:') {
      throw new Error(
        `Invalid OFFICE_PREVIEW_GOTENBERG_URL protocol "${parsedGotenberg.protocol}" (expected http: or https:)`,
      )
    }
    officePreviewGotenbergUrl = rawGotenbergUrl
  }

  const rawPreviewTimeout = parseOptionalEnvInt(env, 'OFFICE_PREVIEW_TIMEOUT_MS')
  const officePreviewTimeoutMs = rawPreviewTimeout ?? 45_000
  if (officePreviewTimeoutMs < 1_000 || officePreviewTimeoutMs > 300_000) {
    throw new Error(
      `Invalid OFFICE_PREVIEW_TIMEOUT_MS="${officePreviewTimeoutMs}" (expected integer 1000..300000)`,
    )
  }

  const rawPreviewMaxBytes = parseOptionalEnvInt(env, 'OFFICE_PREVIEW_MAX_BYTES')
  const officePreviewMaxBytes = rawPreviewMaxBytes ?? 40 * 1024 * 1024
  if (officePreviewMaxBytes < 1024) {
    throw new Error(
      `Invalid OFFICE_PREVIEW_MAX_BYTES="${officePreviewMaxBytes}" (expected integer >= 1024)`,
    )
  }

  const rawAsrBaseUrl = env.ASR_BASE_URL?.trim().replace(/\/+$/, '') || ''
  let asrBaseUrl = ''
  if (rawAsrBaseUrl) {
    let parsedAsrUrl: URL
    try {
      parsedAsrUrl = new URL(rawAsrBaseUrl)
    } catch {
      throw new Error(`Invalid ASR_BASE_URL: "${rawAsrBaseUrl}"`)
    }
    if (parsedAsrUrl.protocol !== 'http:' && parsedAsrUrl.protocol !== 'https:') {
      throw new Error(
        `Invalid ASR_BASE_URL protocol "${parsedAsrUrl.protocol}" (expected http: or https:)`,
      )
    }
    asrBaseUrl = rawAsrBaseUrl
  }
  const asrApiKey = env.ASR_API_KEY?.trim() || ''
  const asrModel = env.ASR_MODEL?.trim() || 'moss-transcribe-diarize-flash-2026-09-02'

  const rawAsrTimeoutMs = parseOptionalEnvInt(env, 'ASR_TIMEOUT_MS')
  const asrTimeoutMs = rawAsrTimeoutMs ?? 25_000
  if (asrTimeoutMs < 100 || asrTimeoutMs > 180_000) {
    throw new Error(`Invalid ASR_TIMEOUT_MS="${asrTimeoutMs}" (expected integer 100..180000)`)
  }

  const rawAsrMaxBytes = parseOptionalEnvInt(env, 'ASR_MAX_BYTES')
  const asrMaxBytes = rawAsrMaxBytes ?? 10 * 1024 * 1024
  if (asrMaxBytes < 1024 || asrMaxBytes > 100 * 1024 * 1024) {
    throw new Error(
      `Invalid ASR_MAX_BYTES="${asrMaxBytes}" (expected integer 1024..${100 * 1024 * 1024})`,
    )
  }

  const rawAsrMaxDurationSec = parseOptionalEnvInt(env, 'ASR_MAX_DURATION_SEC')
  const asrMaxDurationSec = rawAsrMaxDurationSec ?? 120
  if (asrMaxDurationSec < 1 || asrMaxDurationSec > 3600) {
    throw new Error(
      `Invalid ASR_MAX_DURATION_SEC="${asrMaxDurationSec}" (expected integer 1..3600)`,
    )
  }

  const asrEnabledFlag = parseOptionalEnvBoolean(env, 'ASR_ENABLED')
  const asrEnabled = asrEnabledFlag !== false && Boolean(asrBaseUrl && asrApiKey)

  const rawTtsBaseUrl = env.TTS_API_BASE_URL?.trim().replace(/\/+$/, '') || ''
  let ttsBaseUrl = ''
  if (rawTtsBaseUrl) {
    let parsedTtsUrl: URL
    try {
      parsedTtsUrl = new URL(rawTtsBaseUrl)
    } catch {
      throw new Error(`Invalid TTS_API_BASE_URL: "${rawTtsBaseUrl}"`)
    }
    if (parsedTtsUrl.protocol !== 'http:' && parsedTtsUrl.protocol !== 'https:') {
      throw new Error(
        `Invalid TTS_API_BASE_URL protocol "${parsedTtsUrl.protocol}" (expected http: or https:)`,
      )
    }
    ttsBaseUrl = rawTtsBaseUrl
  }
  const ttsApiKey = env.TTS_API_KEY?.trim() || ''
  const ttsModel = env.TTS_MODEL?.trim() || 'tts-1'
  const ttsVoice = env.TTS_VOICE?.trim() || 'alloy'
  const rawTtsTimeoutMs = parseOptionalEnvInt(env, 'TTS_TIMEOUT_MS')
  const ttsTimeoutMs = rawTtsTimeoutMs ?? 15_000
  if (ttsTimeoutMs < 100 || ttsTimeoutMs > 60_000) {
    throw new Error(`Invalid TTS_TIMEOUT_MS="${ttsTimeoutMs}" (expected integer 100..60000)`)
  }
  const ttsEnabledFlag = parseOptionalEnvBoolean(env, 'TTS_ENABLED')
  const ttsEnabled = ttsEnabledFlag !== false && Boolean(ttsBaseUrl && ttsApiKey)
  const imFriendCardSecret = env.IM_FRIEND_CARD_SECRET?.trim() || undefined

  const rawMeetingConc = parseOptionalEnvInt(env, 'MEETING_WORKER_CONCURRENCY')
  const meetingWorkerConcurrency = rawMeetingConc ?? 3
  if (meetingWorkerConcurrency < 1 || meetingWorkerConcurrency > 16) {
    throw new Error(
      `Invalid MEETING_WORKER_CONCURRENCY="${meetingWorkerConcurrency}" (expected integer 1..16)`,
    )
  }

  const rawMeetingPollMs = parseOptionalEnvInt(env, 'MEETING_WORKER_POLL_MS')
  const meetingWorkerPollMs = rawMeetingPollMs ?? 1_500
  if (meetingWorkerPollMs < 0 || meetingWorkerPollMs > 60_000) {
    throw new Error(
      `Invalid MEETING_WORKER_POLL_MS="${meetingWorkerPollMs}" (expected integer 0..60000)`,
    )
  }

  const rawMeetingChunkTimeoutMs = parseOptionalEnvInt(env, 'MEETING_ASR_CHUNK_TIMEOUT_MS')
  const meetingAsrChunkTimeoutMs = rawMeetingChunkTimeoutMs ?? 60_000
  if (meetingAsrChunkTimeoutMs < 1_000 || meetingAsrChunkTimeoutMs > 300_000) {
    throw new Error(
      `Invalid MEETING_ASR_CHUNK_TIMEOUT_MS="${meetingAsrChunkTimeoutMs}" (expected integer 1000..300000)`,
    )
  }

  const rawMeetingLongTimeoutMs = parseOptionalEnvInt(env, 'MEETING_ASR_LONG_TIMEOUT_MS')
  const meetingAsrLongTimeoutMs = rawMeetingLongTimeoutMs ?? 300_000
  if (meetingAsrLongTimeoutMs < 1_000 || meetingAsrLongTimeoutMs > 600_000) {
    throw new Error(
      `Invalid MEETING_ASR_LONG_TIMEOUT_MS="${meetingAsrLongTimeoutMs}" (expected integer 1000..600000)`,
    )
  }

  const rawMeshPolicy = env.MESH_SAME_TENANT_POLICY?.trim() || 'explicit_links_only'
  const parsedMeshPolicy = MeshSameTenantPolicySchema.safeParse(rawMeshPolicy)
  if (!parsedMeshPolicy.success) {
    throw new Error(
      `Invalid MESH_SAME_TENANT_POLICY "${rawMeshPolicy}": expected "explicit_links_only" or "allow_same_tenant"`,
    )
  }
  const meshSameTenantPolicy: MeshSameTenantPolicy = parsedMeshPolicy.data

  const rawMeshRateLimit = parseOptionalEnvInt(env, 'MESH_RATE_LIMIT_PAIR_PER_MIN')
  const meshRateLimitPairPerMin = rawMeshRateLimit ?? 20
  if (meshRateLimitPairPerMin < 1 || meshRateLimitPairPerMin > 10_000) {
    throw new Error(
      `Invalid MESH_RATE_LIMIT_PAIR_PER_MIN="${meshRateLimitPairPerMin}" (expected integer 1..10000)`,
    )
  }

  const wechatAllowFundedPilotGuests =
    parseOptionalEnvBoolean(env, 'WECHAT_ALLOW_FUNDED_PILOT_GUESTS') ?? false

  const externalIngest = loadExternalIngestConfig(env, {
    authMode,
    sessionSecret,
    isProduction: env.NODE_ENV === 'production',
  })

  return {
    port,
    host,
    databaseUrl,
    storageDir,
    storage: storageConfig,
    bridgeToken,
    operatorToken,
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
    maxUploadBytes: Number.isFinite(maxUploadBytes) && maxUploadBytes > 0 ? maxUploadBytes : 104_857_600,
    maxProjectStorageBytes,
    officePreviewGotenbergUrl,
    officePreviewTimeoutMs,
    officePreviewMaxBytes,
    asrBaseUrl,
    asrApiKey,
    asrModel,
    asrTimeoutMs,
    asrMaxBytes,
    asrMaxDurationSec,
    asrEnabled,
    ttsBaseUrl,
    ttsApiKey,
    ttsModel,
    ttsVoice,
    ttsTimeoutMs,
    ttsEnabled,
    ...(imFriendCardSecret ? { imFriendCardSecret } : {}),
    meetingWorkerConcurrency,
    meetingWorkerPollMs,
    meetingAsrChunkTimeoutMs,
    meetingAsrLongTimeoutMs,
    ssePollIntervalMs: Math.max(100, Number(env.SSE_POLL_INTERVAL_MS ?? '1000')),
    sseKeepaliveIntervalMs: Math.max(1000, Number(env.SSE_KEEPALIVE_INTERVAL_MS ?? '15000')),
    shutdownPrestopDelayMs,
    shutdownMaxDrainMs,
    storeTelemetryUrl,
    storeTelemetryToken,
    storeProjectId,
    containerAppId,
    executionMode,
    telemetryFlushIntervalMs,
    businessSyncIntervalMs,
    agentProfile,
    signalIntake,
    approvalCallback,
    operatorSubjects,
    autoReleaseSubjects,
    maxActiveProjectsPerAccount,
    entitlements,
    billingAuthorityMode,
    storeBilling,
    personaStore,
    swarmEntitlementDowngradeMode,
    trialFingerprintSalt,
    laneQuotaEnvOverride,
    delegationLevelOverride,
    deliveryReleaseMode,
    aiAccessGate,
    accessGateEventsRetentionDays,
    accessGateEventsMaxRows,
    accessGateEventCoalesceMs,
    executorAffinityGraceMs,
    executorOnlineTtlMs,
    strictLeaseFencing,
    minClaimHeadroomPct,
    quotaYieldDeltaPct,
    affinityMinHeadroomPct,
    watchWorkerRoutingTtlMs,
    meshSameTenantPolicy,
    meshRateLimitPairPerMin,
    wechatAllowFundedPilotGuests,
    externalIngest,
  }
}
