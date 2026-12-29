// Modular Capability Catalog & Composable Business Container Manifest.
// Designed for "Agent as Primary Developer" ("留有余地，按需购买"):
// an Agent queries the catalog, enables only the primitives its business workflow needs,
// inspects machine-readable credit pricing, and provisions a declarative ContainerDefinition.
import { z } from 'zod'
import { AnnotationPresetSchema } from './annotations.ts'
import { ArtifactSubstrateConfigSchema } from './artifacts.ts'
import { LaneQuotaPolicySchema } from './lane-quota.ts'
import { AudioIngestSubstrateConfigSchema } from './meetings.ts'
import { ModelTierOverridesSchema, ModelTierWeightsBpsSchema } from './model-tiers.ts'

export const PRIMITIVE_IDS = [
  'frontdoor',
  'sandbox_storage',
  'collab_channel',
  'billing_credits',
  'model_compute',
] as const

export const PrimitiveIdSchema = z.enum(PRIMITIVE_IDS)
export type PrimitiveId = z.infer<typeof PrimitiveIdSchema>

/** Unit pricing rate expressed in integer credits (¥1.00 = 100 credits). */
export const MeteredRateSchema = z.object({
  metric: z.string().min(1),
  unit: z.string().min(1),
  creditsPerUnit: z.number().int().nonnegative(),
  includedFreeUnits: z.number().int().nonnegative().default(0),
  description: z.string().min(1),
})
export type MeteredRate = z.infer<typeof MeteredRateSchema>

export const PrimitiveTierSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  monthlyBaseCredits: z.number().int().nonnegative(),
  limits: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
})
export type PrimitiveTier = z.infer<typeof PrimitiveTierSchema>

export const PrimitivePricingSchema = z.object({
  currency: z.literal('CNY').default('CNY'),
  creditsPerYuan: z.literal(100).default(100),
  tiers: z.array(PrimitiveTierSchema).min(1),
  meteredRates: z.array(MeteredRateSchema).default([]),
})
export type PrimitivePricing = z.infer<typeof PrimitivePricingSchema>

export const PrimitiveConfigFieldSchema = z.object({
  key: z.string().min(1),
  type: z.enum(['string', 'number', 'boolean', 'string_array', 'object']),
  required: z.boolean().default(false),
  defaultValue: z.unknown().optional(),
  description: z.string().min(1),
})
export type PrimitiveConfigField = z.infer<typeof PrimitiveConfigFieldSchema>

export const CapabilityPrimitiveSchema = z.object({
  id: PrimitiveIdSchema,
  name: z.string().min(1),
  tagline: z.string().min(1),
  description: z.string().min(1),
  optional: z.boolean().default(true),
  dependencies: z.array(PrimitiveIdSchema).default([]),
  capabilities: z.array(z.string().min(1)).min(1),
  endpoints: z.array(z.string().min(1)).default([]),
  pricing: PrimitivePricingSchema,
  configFields: z.array(PrimitiveConfigFieldSchema).default([]),
})
export type CapabilityPrimitive = z.infer<typeof CapabilityPrimitiveSchema>

export const CapabilityCatalogSchema = z.object({
  catalogVersion: z.string().min(1),
  currency: z.literal('CNY').default('CNY'),
  creditsPerYuan: z.literal(100).default(100),
  primitives: z.array(CapabilityPrimitiveSchema).min(1),
})
export type CapabilityCatalog = z.infer<typeof CapabilityCatalogSchema>

/**
 * Built-in platform capability catalog (V1).
 * Any Agent can inspect this catalog via `container_catalog` and enable any valid subset.
 * Notice `model_compute` is strictly optional so BYO local Agents (Antigravity, Claude Code,
 * Codex, Cursor, OpenClaw) pay 0 platform credits for model inference.
 */
export const PLATFORM_CAPABILITY_CATALOG: CapabilityCatalog = CapabilityCatalogSchema.parse({
  catalogVersion: '1.0.0',
  currency: 'CNY',
  creditsPerYuan: 100,
  primitives: [
    {
      id: 'frontdoor',
      name: 'Customer Frontdoor',
      tagline: 'Declarative customer Web App, OIDC session auth & tenant isolation',
      description:
        'Hosted customer workspace rendered purely from ContainerDefinition: login via AgentIdentity subject ownership, declarative project intake form, project timeline, and structured interactive cards.',
      optional: true,
      dependencies: [],
      capabilities: [
        'subject_tenant_isolation',
        'declarative_intake_form',
        'interactive_card_renderer',
        'branded_customer_portal',
      ],
      endpoints: [
        'GET /api/container/v1/definition',
        'POST /api/container/v1/projects',
        'GET /api/container/v1/projects',
      ],
      pricing: {
        currency: 'CNY',
        creditsPerYuan: 100,
        tiers: [
          {
            id: 'starter',
            label: 'Starter',
            monthlyBaseCredits: 0,
            limits: { maxActiveProjects: 20, customDomain: false },
          },
          {
            id: 'pro',
            label: 'Pro',
            monthlyBaseCredits: 9900,
            limits: { maxActiveProjects: 500, customDomain: true },
          },
        ],
        meteredRates: [
          {
            metric: 'active_customer_seat',
            unit: 'seat/month',
            creditsPerUnit: 500,
            includedFreeUnits: 10,
            description: 'Active signed-in customer subjects beyond included free seats.',
          },
        ],
      },
      configFields: [
        {
          key: 'locale',
          type: 'string',
          required: false,
          defaultValue: 'zh-CN',
          description: 'Default UI locale for the customer frontdoor.',
        },
        {
          key: 'allowSelfSignup',
          type: 'boolean',
          required: false,
          defaultValue: true,
          description: 'Whether authenticated users may create projects directly.',
        },
      ],
    },
    {
      id: 'sandbox_storage',
      name: 'Project Sandbox & Customer Vault',
      tagline: 'Isolated per-project file sandbox plus reusable customer asset Vault',
      description:
        'Provides SHA-256 verified inputs/working/deliverables file storage per project and reusable customer Vault profiles that can be mounted across projects and updated via 1-click Vault proposals.',
      optional: true,
      dependencies: [],
      capabilities: [
        'project_file_sandbox',
        'sha256_integrity',
        'versioned_deliverables',
        'customer_vault_profiles',
      ],
      endpoints: [
        'GET /api/bridge/v1/projects/:projectId/sandbox',
        'GET /api/bridge/v1/projects/:projectId/sandbox/files/:fileId/content',
        'POST /api/bridge/v1/projects/:projectId/sandbox/files',
        'GET /api/container/v1/vault/profiles',
      ],
      pricing: {
        currency: 'CNY',
        creditsPerYuan: 100,
        tiers: [
          {
            id: 'standard',
            label: 'Standard',
            monthlyBaseCredits: 0,
            limits: { maxFileBytes: 104857600, retentionDays: 90 },
          },
          {
            id: 'enterprise',
            label: 'Enterprise',
            monthlyBaseCredits: 19900,
            limits: { maxFileBytes: 524288000, retentionDays: 365 },
          },
        ],
        meteredRates: [
          {
            metric: 'storage_gb_month',
            unit: 'GB/month',
            creditsPerUnit: 20,
            includedFreeUnits: 5,
            description: 'Encrypted object storage across project sandboxes and Vault files.',
          },
        ],
      },
      configFields: [
        {
          key: 'maxFileBytes',
          type: 'number',
          required: false,
          defaultValue: 52428800,
          description: 'Maximum single file size in bytes.',
        },
        {
          key: 'vaultEnabled',
          type: 'boolean',
          required: false,
          defaultValue: true,
          description: 'Enable reusable customer Vault profiles and 1-click proposals.',
        },
      ],
    },
    {
      id: 'collab_channel',
      name: 'Collab Channel & Agent Bridge (ABP v1)',
      tagline: 'Ordered timeline, 5 interactive cards, SSE + cursor catch-up & local Agent bridge',
      description:
        'Append-only per-project event timeline with monotonic cursor catch-up, real-time SSE push, structured interactive cards, and scoped Bearer Agent Bridge Protocol for local or cloud Agents.',
      optional: false,
      dependencies: [],
      capabilities: [
        'ordered_event_timeline',
        'cursor_catchup_sse',
        'five_interactive_cards',
        'agent_claim_lease_heartbeat',
      ],
      endpoints: [
        'GET /api/bridge/v1/projects',
        'POST /api/bridge/v1/projects/:projectId/claim',
        'POST /api/bridge/v1/projects/:projectId/heartbeat',
        'POST /api/bridge/v1/projects/:projectId/release',
        'GET /api/bridge/v1/projects/:projectId/events',
        'GET /api/bridge/v1/projects/:projectId/events/stream',
        'POST /api/bridge/v1/projects/:projectId/events',
      ],
      pricing: {
        currency: 'CNY',
        creditsPerYuan: 100,
        tiers: [
          {
            id: 'standard',
            label: 'Standard',
            monthlyBaseCredits: 0,
            limits: { maxConcurrentAgents: 5, eventRetentionDays: 180 },
          },
          {
            id: 'scale',
            label: 'Scale',
            monthlyBaseCredits: 14900,
            limits: { maxConcurrentAgents: 100, eventRetentionDays: 730 },
          },
        ],
        meteredRates: [
          {
            metric: 'completed_project',
            unit: 'project',
            creditsPerUnit: 100,
            includedFreeUnits: 20,
            description: 'Platform orchestration fee per delivered project beyond free tier.',
          },
        ],
      },
      configFields: [
        {
          key: 'defaultLeaseTtlSeconds',
          type: 'number',
          required: false,
          defaultValue: 300,
          description: 'Default Agent claim lease TTL in seconds.',
        },
      ],
    },
    {
      id: 'billing_credits',
      name: 'Credit Wallet & Escrow Ledger',
      tagline: '¥1 = 100 credits wallet with atomic hold on approval gate & settle on delivery',
      description:
        'Built-in customer credit wallet and immutable ledger supporting grant, topup, hold (escrow when customer approves an approval_gate), settle (atomic capture on deliverable_bundle publish), and release.',
      optional: true,
      dependencies: ['collab_channel'],
      capabilities: [
        'credit_wallet',
        'idempotent_credit_ledger',
        'approval_gate_escrow_hold',
        'deliverable_atomic_settle',
      ],
      endpoints: [
        'GET /api/container/v1/credits',
        'POST /api/container/v1/credits/topup',
        'POST /api/bridge/v1/projects/:projectId/deliverables',
      ],
      pricing: {
        currency: 'CNY',
        creditsPerYuan: 100,
        tiers: [
          {
            id: 'standard',
            label: 'Standard',
            monthlyBaseCredits: 0,
            limits: { platformTakeRateBps: 0 },
          },
        ],
        meteredRates: [],
      },
      configFields: [
        {
          key: 'holdOnApprovalGate',
          type: 'boolean',
          required: false,
          defaultValue: true,
          description: 'Atomically hold quoted credits when customer approves an approval_gate.',
        },
        {
          key: 'settleOnDeliverablePublish',
          type: 'boolean',
          required: false,
          defaultValue: true,
          description: 'Atomically settle held credits when Agent publishes a deliverable_bundle.',
        },
      ],
    },
    {
      id: 'model_compute',
      name: 'Managed Model Compute (Optional)',
      tagline: 'Metered LLM/tool routing via AgentRouter Store — omit when using your own local Agent',
      description:
        'Optional cloud model routing backed by AgentRouter NewAPI/Store. Leave disabled if your local Agent (Antigravity, Claude Code, Codex, Cursor, OpenClaw) supplies its own inference.',
      optional: true,
      dependencies: ['billing_credits'],
      capabilities: ['metered_llm_routing', 'scoped_project_model_keys'],
      endpoints: ['POST /api/container/v1/model-tokens'],
      pricing: {
        currency: 'CNY',
        creditsPerYuan: 100,
        tiers: [
          {
            id: 'payg',
            label: 'Pay As You Go',
            monthlyBaseCredits: 0,
            limits: { passThroughStoreRates: true },
          },
        ],
        meteredRates: [
          {
            metric: 'store_model_points',
            unit: '100 store points',
            creditsPerUnit: 100,
            includedFreeUnits: 0,
            description: 'Pass-through metered model cost billed at AgentRouter Store rates.',
          },
        ],
      },
      configFields: [
        {
          key: 'allowedModels',
          type: 'string_array',
          required: false,
          defaultValue: [],
          description: 'Optional allowlist of model IDs permitted for this container.',
        },
      ],
    },
  ],
})

// ---- Declarative Container Definition (strictly domain-agnostic) -----------------------------------------

export const PrimitiveSelectionSchema = z.object({
  id: PrimitiveIdSchema,
  enabled: z.boolean().default(true),
  tier: z.string().min(1).default('standard'),
  config: z.record(z.string(), z.unknown()).default({}),
})
export type PrimitiveSelection = z.infer<typeof PrimitiveSelectionSchema>

export const SelectOptionSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
})
export type SelectOption = z.infer<typeof SelectOptionSchema>

export const IntakeFieldSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  label: z.string().min(1),
  type: z.enum(['text', 'textarea', 'number', 'date', 'select', 'multiselect', 'boolean', 'file_upload']),
  required: z.boolean().default(false),
  placeholder: z.string().optional(),
  helpText: z.string().optional(),
  options: z.array(SelectOptionSchema).optional(),
  acceptExtensions: z.array(z.string().min(1)).optional(),
  maxFiles: z.number().int().positive().optional(),
})
export type IntakeField = z.infer<typeof IntakeFieldSchema>

export const StageDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  label: z.string().min(1),
  description: z.string().optional(),
})
export type StageDefinition = z.infer<typeof StageDefinitionSchema>

export const VaultCategoryDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  label: z.string().min(1),
  description: z.string().optional(),
  hasExpiration: z.boolean().default(false),
  suggestedFields: z.array(z.string().min(1)).default([]),
})
export type VaultCategoryDefinition = z.infer<typeof VaultCategoryDefinitionSchema>

export const PricingTierGuideSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  credits: z.number().int().nonnegative(),
  summary: z.string().min(1),
})
export type PricingTierGuide = z.infer<typeof PricingTierGuideSchema>

export const OutcomeFeeScheduleSchema = z.object({
  analysisCredits: z.number().int().nonnegative().default(0),
  initialDraftCredits: z.number().int().nonnegative().default(0),
  includedFreeRevisions: z.number().int().nonnegative().default(0),
  revisionRequestCredits: z.number().int().nonnegative().default(0),
  finalAcceptanceCredits: z.number().int().nonnegative().default(0),
  currency: z.literal('CNY').default('CNY'),
  creditsPerYuan: z.literal(100).default(100),
})
export type OutcomeFeeSchedule = z.infer<typeof OutcomeFeeScheduleSchema>

export const USAGE_OVERAGE_MODES = ['warn_only', 'hard_stop', 'metered_overage'] as const
export const UsageOverageModeSchema = z.enum(USAGE_OVERAGE_MODES)
export type UsageOverageMode = z.infer<typeof UsageOverageModeSchema>

export const BILLING_MODES = ['payg', 'outcome_hybrid'] as const
export const BillingModeSchema = z.enum(BILLING_MODES)
export type BillingMode = z.infer<typeof BillingModeSchema>

export const MonthlyPlanDefinitionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  priceCredits: z.number().int().nonnegative(),
  monthlyTokens: z.number().int().positive(),
  waiveOutcomeFee: z.boolean().default(true),
  allowImmediateUpload: z.boolean().default(true),
  maxActiveProjects: z.number().int().nonnegative().optional(),
  summary: z.string().min(1).max(400),
})
export type MonthlyPlanDefinition = z.infer<typeof MonthlyPlanDefinitionSchema>

export const UsageQuotaPolicySchema = z
  .object({
    enabled: z.boolean().default(true),
    includedTokensPerProject: z.number().int().nonnegative(),
    warnAtPercent: z.number().int().min(1).max(99).default(80),
    overageMode: UsageOverageModeSchema.default('hard_stop'),
    hardCapTokensPerProject: z.number().int().positive().optional(),
    overageUnitTokens: z.number().int().positive().default(10_000),
    overageCreditsPerUnit: z.number().int().nonnegative().default(0),
    minCreditsToContinue: z.number().int().nonnegative().optional(),
    cacheReadWeightBps: z.number().int().min(0).max(10_000).default(1000),
    outputWeightBps: z.number().int().min(0).max(100_000).default(10_000),
    modelTierWeightsBps: ModelTierWeightsBpsSchema.optional(),
    modelTierOverrides: ModelTierOverridesSchema.optional(),
    waiveFlatRevisionFeeInOverage: z.boolean().default(true),
    hardCapMessage: z.string().max(400).optional(),
    laneQuota: LaneQuotaPolicySchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.hardCapTokensPerProject !== undefined &&
      val.hardCapTokensPerProject < val.includedTokensPerProject
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hardCapTokensPerProject'],
        message: 'hardCapTokensPerProject must be >= includedTokensPerProject',
      })
    }
    if (val.overageMode === 'metered_overage' && val.overageCreditsPerUnit <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['overageCreditsPerUnit'],
        message: 'overageCreditsPerUnit must be > 0 when overageMode is "metered_overage"',
      })
    }
  })
export type UsageQuotaPolicy = z.infer<typeof UsageQuotaPolicySchema>

export const ContainerPricingPolicySchema = z.object({
  currency: z.literal('CNY').default('CNY'),
  creditsPerYuan: z.literal(100).default(100),
  billingMode: BillingModeSchema.default('outcome_hybrid'),
  holdOnApprovalGate: z.boolean().default(true),
  settleOnDeliverablePublish: z.boolean().default(true),
  starterGrantCredits: z.number().int().nonnegative().default(0),
  tiers: z.array(PricingTierGuideSchema).default([]),
  monthlyPlans: z.array(MonthlyPlanDefinitionSchema).default([]),
  allowOrganizationBilling: z.boolean().default(true),
  outcomeFees: OutcomeFeeScheduleSchema.optional(),
  usageQuota: UsageQuotaPolicySchema.optional(),
})
export type ContainerPricingPolicy = z.infer<typeof ContainerPricingPolicySchema>

export const BridgePolicySchema = z.object({
  leaseTtlSeconds: z.number().int().min(30).max(3600).default(300),
  heartbeatIntervalSeconds: z.number().int().min(10).max(600).default(60),
  maxFileBytes: z.number().int().positive().default(52_428_800),
  allowedFileExtensions: z.array(z.string().min(1)).optional(),
})
export type BridgePolicy = z.infer<typeof BridgePolicySchema>

export const ContainerBrandingSchema = z.object({
  title: z.string().min(1),
  subtitle: z.string().optional(),
  accentColor: z.string().min(1).default('#2563eb'),
  locale: z.string().min(2).default('zh-CN'),
  welcomeCopy: z.string().optional(),
})
export type ContainerBranding = z.infer<typeof ContainerBrandingSchema>

// ---- Declarative Five-Tuple Policies (Event + Space + Canvas + Gate + Executor) --------------------------

/** Event pattern grammar aligned with `signal-intake-contract.md` §2.5. */
export const SIGNAL_PATTERN_REGEX = /^(\*|[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*(\.\*)?)$/
export const SignalPatternSchema = z.string().regex(SIGNAL_PATTERN_REGEX)

/** Match a concrete eventType against declarative glob patterns (`*`, `prefix.*`, or exact). */
export function matchesEventPattern(eventType: string, patterns: readonly string[]): boolean {
  if (!eventType || patterns.length === 0) return false
  for (const pattern of patterns) {
    if (!SIGNAL_PATTERN_REGEX.test(pattern)) continue
    if (pattern === '*') return true
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1) // keeps trailing '.'
      if (eventType.startsWith(prefix)) return true
    } else if (pattern === eventType) {
      return true
    }
  }
  return false
}

export const EventCatalogPolicySchema = z.object({
  intakeEnabled: z.boolean().default(false),
  acceptedPatterns: z.array(SignalPatternSchema).default([]),
  coalesceByDedupeKey: z.boolean().default(true),
  cooldownSeconds: z.number().int().min(10).max(86_400).default(300),
  defaultOwnerSubject: z.string().min(1).default('ops_operator'),
  defaultWorkflowMode: z.enum(['consult', 'direct']).default('direct'),
  autoOpenPrimaryArtifact: z.boolean().default(true),
  signalEventTypes: z.array(z.string().min(1)).default([]),
})
export type EventCatalogPolicy = z.infer<typeof EventCatalogPolicySchema>

export const WORKSPACE_ACCESS_MODES = ['subject_only', 'operator_shared'] as const
export const WorkspaceAccessSchema = z.enum(WORKSPACE_ACCESS_MODES)
export type WorkspaceAccess = z.infer<typeof WorkspaceAccessSchema>

const SpaceAreaSchema = z.enum(['inputs', 'working', 'deliverables'])

export const SpacePolicySchema = z.object({
  workspaceAccess: WorkspaceAccessSchema.default('subject_only'),
  enabledAreas: z.array(SpaceAreaSchema).default(['inputs', 'working', 'deliverables']),
  sharedSpaceEnabled: z.boolean().default(true),
  defaultDrawerTab: z.enum(['project', 'shared']).default('project'),
  probeEvidenceArea: SpaceAreaSchema.default('inputs'),
  decisionArtifactArea: SpaceAreaSchema.default('deliverables'),
  maxFileBytes: z.number().int().positive().default(52_428_800),
  allowedFileExtensions: z.array(z.string().min(1)).optional(),
})
export type SpacePolicy = z.infer<typeof SpacePolicySchema>

export const CanvasPolicySchema = z.object({
  storefrontEnabled: z.boolean().default(true),
  autoOpenOnDesktop: z.boolean().default(true),
  defaultViewMode: z.enum(['split', 'canvas_first']).default('split'),
  primaryArtifactExtensions: z.array(z.string().min(1)).default(['.md', '.json']),
  primaryArtifactFilenames: z.array(z.string().min(1)).default([]),
})
export type CanvasPolicy = z.infer<typeof CanvasPolicySchema>

export const DELEGATION_LEVELS = ['shadow', 'approval_always', 'single_rule_whitelist'] as const
export const DelegationLevelSchema = z.enum(DELEGATION_LEVELS)
export type DelegationLevel = z.infer<typeof DelegationLevelSchema>

export const CALLBACK_PROTOCOLS = ['none', 'webhook', 'store_operator'] as const
export const CallbackProtocolSchema = z.enum(CALLBACK_PROTOCOLS)
export type CallbackProtocol = z.infer<typeof CallbackProtocolSchema>

export const SingleRuleWhitelistEntrySchema = z.object({
  ruleId: z.string().min(1).max(64),
  // Concrete past-tense .v1 event_type only — wildcards like '*' are explicitly rejected
  eventType: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}\.v1$/),
  subjectPattern: z.string().min(1).max(128),
  actionKind: z.string().min(1).max(64),
  maxBlastRadius: z.number().int().min(1).max(10).default(1),
  cooldownSeconds: z.number().int().min(60).max(86_400).default(600),
})
export type SingleRuleWhitelistEntry = z.infer<typeof SingleRuleWhitelistEntrySchema>

export const GatePolicySchema = z.object({
  delegationLevel: DelegationLevelSchema.default('approval_always'),
  allowedDelegationLevels: z
    .array(DelegationLevelSchema)
    .default(['shadow', 'approval_always', 'single_rule_whitelist']),
  requireHumanApproval: z.boolean().default(true),
  requireReasonOnReject: z.boolean().default(false),
  zeroSecretIsolation: z.boolean().default(true),
  callbackProtocol: CallbackProtocolSchema.default('none'),
  whitelistedRules: z.array(SingleRuleWhitelistEntrySchema).default([]),
})
export type GatePolicy = z.infer<typeof GatePolicySchema>

export const SpecialistToneSchema = z.enum([
  'indigo',
  'reject',
  'writing',
  'verified',
  'neutral',
  'accent',
])
export type SpecialistTone = z.infer<typeof SpecialistToneSchema>

export const SpecialistRoleProfileSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  label: z.string().min(1).max(120),
  shortRole: z.string().min(1).max(64).optional(),
  description: z.string().max(400).optional(),
  tone: SpecialistToneSchema.default('neutral'),
  responsibilities: z.array(z.string().min(1).max(200)).default([]),
  canChallenge: z.boolean().default(false),
})
export type SpecialistRoleProfile = z.infer<typeof SpecialistRoleProfileSchema>

export const CLI_STREAM_TIERS = ['L0', 'L1', 'L2', 'L3'] as const
export const CliStreamTierSchema = z.enum(CLI_STREAM_TIERS)
export type CliStreamTier = z.infer<typeof CliStreamTierSchema>

export interface CliStreamProfile {
  tier: CliStreamTier
  includeSubagentTree: boolean
  includeToolNames: boolean
  includeToolSummaries: boolean
  includeThinkingSummary: boolean
  maxPayloadBytesPerTurn: number
}

export const CLI_STREAM_TIER_DEFAULTS: Record<CliStreamTier, CliStreamProfile> = {
  L0: {
    tier: 'L0',
    includeSubagentTree: false,
    includeToolNames: false,
    includeToolSummaries: false,
    includeThinkingSummary: false,
    maxPayloadBytesPerTurn: 16_384,
  },
  L1: {
    tier: 'L1',
    includeSubagentTree: false,
    includeToolNames: false,
    includeToolSummaries: false,
    includeThinkingSummary: false,
    maxPayloadBytesPerTurn: 65_536,
  },
  L2: {
    tier: 'L2',
    includeSubagentTree: true,
    includeToolNames: true,
    includeToolSummaries: true,
    includeThinkingSummary: false,
    maxPayloadBytesPerTurn: 524_288,
  },
  L3: {
    tier: 'L3',
    includeSubagentTree: true,
    includeToolNames: true,
    includeToolSummaries: true,
    includeThinkingSummary: true,
    maxPayloadBytesPerTurn: 4_194_304,
  },
}

export const CliStreamProfileInputSchema = z.object({
  tier: CliStreamTierSchema.optional(),
  includeSubagentTree: z.boolean().optional(),
  includeToolNames: z.boolean().optional(),
  includeToolSummaries: z.boolean().optional(),
  includeThinkingSummary: z.boolean().optional(),
  maxPayloadBytesPerTurn: z.number().int().min(1024).max(16_777_216).optional(),
})
export type CliStreamProfileInput = z.infer<typeof CliStreamProfileInputSchema>

export function resolveCliStreamProfile(
  input?: Partial<CliStreamProfileInput> | null,
): CliStreamProfile {
  const tier: CliStreamTier = input?.tier ?? 'L1'
  const defaults = CLI_STREAM_TIER_DEFAULTS[tier]
  return {
    tier,
    includeSubagentTree: input?.includeSubagentTree ?? defaults.includeSubagentTree,
    includeToolNames: input?.includeToolNames ?? defaults.includeToolNames,
    includeToolSummaries: input?.includeToolSummaries ?? defaults.includeToolSummaries,
    includeThinkingSummary: input?.includeThinkingSummary ?? defaults.includeThinkingSummary,
    maxPayloadBytesPerTurn: input?.maxPayloadBytesPerTurn ?? defaults.maxPayloadBytesPerTurn,
  }
}

export const CliStreamProfileSchema = CliStreamProfileInputSchema.transform((val) =>
  resolveCliStreamProfile(val),
)

export const AgentTeamProfileSchema = z.object({
  coordinatorLabel: z.string().min(1).max(120),
  teamHeadline: z.string().max(300).optional(),
  specialists: z.array(SpecialistRoleProfileSchema).min(1).max(16),
  qaLoopEnabled: z.boolean().default(false),
  cliStreamProfile: CliStreamProfileSchema.optional(),
})
export type AgentTeamProfile = z.infer<typeof AgentTeamProfileSchema>

export const WorkModeCostTierSchema = z.enum(['light', 'standard', 'intensive'])
export type WorkModeCostTier = z.infer<typeof WorkModeCostTierSchema>

export const WorkModePolicyHintSchema = z.enum(['default', 'readonly_first', 'approval_gated'])
export type WorkModePolicyHint = z.infer<typeof WorkModePolicyHintSchema>

export const WorkModeManifestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  title: z.string().min(1).max(80),
  subtitle: z.string().min(1).max(200),
  skillName: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
  defaultCollabMode: z.enum(['teamwork', 'swarm']).optional(),
  costTier: WorkModeCostTierSchema,
  policyHint: WorkModePolicyHintSchema.optional(),
  isDefault: z.boolean().optional(),
})
export type WorkModeManifest = z.infer<typeof WorkModeManifestSchema>

export function resolveDefaultWorkMode(
  container: { workModes?: readonly WorkModeManifest[] } | null | undefined,
): WorkModeManifest | null {
  const list = container?.workModes
  if (!Array.isArray(list) || list.length === 0) return null
  return list.find((m) => m.isDefault === true) ?? list[0] ?? null
}

export function findWorkModeById(
  container: { workModes?: readonly WorkModeManifest[] } | null | undefined,
  workModeId: string | null | undefined,
): WorkModeManifest | null {
  const clean = typeof workModeId === 'string' ? workModeId.trim() : ''
  if (!clean) return null
  return (container?.workModes ?? []).find((m) => m.id === clean) ?? null
}

export const ContainerDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/),
  version: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  branding: ContainerBrandingSchema,
  eventCatalog: EventCatalogPolicySchema.optional(),
  spacePolicy: SpacePolicySchema.optional(),
  canvasPluginId: z.string().min(1).optional(),
  canvasPolicy: CanvasPolicySchema.optional(),
  artifactSubstrate: ArtifactSubstrateConfigSchema.optional(),
  audioIngest: AudioIngestSubstrateConfigSchema.optional(),
  gatePolicy: GatePolicySchema.optional(),
  agentProfile: AgentTeamProfileSchema.optional(),
  workModes: z.array(WorkModeManifestSchema).max(16).optional(),
  primitives: z.array(PrimitiveSelectionSchema).min(1),
  intake: z.object({
    fields: z.array(IntakeFieldSchema).default([]),
    vaultMount: z
      .object({
        enabled: z.boolean().default(false),
        profileType: z.string().min(1).default('default'),
        label: z.string().min(1).default('Reusable Vault'),
        required: z.boolean().default(false),
      })
      .default({ enabled: false, profileType: 'default', label: 'Reusable Vault', required: false }),
  }),
  stages: z.array(StageDefinitionSchema).default([]),
  annotationPresets: z.array(AnnotationPresetSchema).default([]),
  vaultSchema: z
    .object({
      profileType: z.string().min(1),
      profileLabel: z.string().min(1),
      categories: z.array(VaultCategoryDefinitionSchema).default([]),
    })
    .optional(),
  pricingPolicy: ContainerPricingPolicySchema.optional(),
  bridgePolicy: BridgePolicySchema.default({
    leaseTtlSeconds: 300,
    heartbeatIntervalSeconds: 60,
    maxFileBytes: 52_428_800,
  }),
  metadata: z.record(z.string(), z.unknown()).default({}),
})
export type ContainerDefinition = z.infer<typeof ContainerDefinitionSchema>

export interface ManifestValidationResult {
  valid: boolean
  errors: string[]
  enabledPrimitives: PrimitiveId[]
}

/** Validate a ContainerDefinition against the platform CapabilityCatalog dependency & uniqueness rules. */
export function validateContainerManifest(
  definition: ContainerDefinition,
  catalog: CapabilityCatalog = PLATFORM_CAPABILITY_CATALOG,
): ManifestValidationResult {
  const errors: string[] = []
  const parsed = ContainerDefinitionSchema.safeParse(definition)
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`),
      enabledPrimitives: [],
    }
  }

  const def = parsed.data
  const catalogById = new Map(catalog.primitives.map(p => [p.id, p]))
  const seenPrimitives = new Set<PrimitiveId>()
  const enabledPrimitives = new Set<PrimitiveId>()

  for (const sel of def.primitives) {
    if (seenPrimitives.has(sel.id)) {
      errors.push(`Duplicate primitive selection: ${sel.id}`)
      continue
    }
    seenPrimitives.add(sel.id)
    const spec = catalogById.get(sel.id)
    if (!spec) {
      errors.push(`Unknown primitive in catalog: ${sel.id}`)
      continue
    }
    if (sel.enabled) {
      enabledPrimitives.add(sel.id)
      const tierExists = spec.pricing.tiers.some(t => t.id === sel.tier)
      if (!tierExists) {
        errors.push(`Primitive "${sel.id}" has unknown tier "${sel.tier}"`)
      }
    }
  }

  for (const spec of catalog.primitives) {
    if (!spec.optional && !enabledPrimitives.has(spec.id)) {
      errors.push(`Required primitive "${spec.id}" must be enabled`)
    }
  }

  for (const id of enabledPrimitives) {
    const spec = catalogById.get(id)
    if (!spec) continue
    for (const dep of spec.dependencies) {
      if (!enabledPrimitives.has(dep)) {
        errors.push(`Primitive "${id}" requires "${dep}" to be enabled`)
      }
    }
  }

  if (def.intake.vaultMount.enabled && !enabledPrimitives.has('sandbox_storage')) {
    errors.push('intake.vaultMount requires primitive "sandbox_storage" to be enabled')
  }
  if (def.pricingPolicy?.holdOnApprovalGate && !enabledPrimitives.has('billing_credits')) {
    errors.push('pricingPolicy.holdOnApprovalGate requires primitive "billing_credits" to be enabled')
  }
  const outcomeFees = def.pricingPolicy?.outcomeFees
  const hasNonZeroOutcomeFee =
    outcomeFees !== undefined &&
    (outcomeFees.analysisCredits > 0 ||
      outcomeFees.initialDraftCredits > 0 ||
      outcomeFees.revisionRequestCredits > 0 ||
      outcomeFees.finalAcceptanceCredits > 0)
  if (hasNonZeroOutcomeFee && !enabledPrimitives.has('billing_credits')) {
    errors.push('pricingPolicy.outcomeFees with non-zero fees requires primitive "billing_credits" to be enabled')
  }
  const usageQuota = def.pricingPolicy?.usageQuota
  if (
    usageQuota?.enabled &&
    usageQuota.overageMode === 'metered_overage' &&
    !enabledPrimitives.has('billing_credits')
  ) {
    errors.push(
      'pricingPolicy.usageQuota with overageMode="metered_overage" requires primitive "billing_credits" to be enabled',
    )
  }
  const monthlyPlans = def.pricingPolicy?.monthlyPlans ?? []
  const seenPlanIds = new Set<string>()
  for (const plan of monthlyPlans) {
    if (seenPlanIds.has(plan.id)) {
      errors.push(`Duplicate monthly plan id: ${plan.id}`)
    }
    seenPlanIds.add(plan.id)
  }
  if (monthlyPlans.some(p => p.priceCredits > 0) && !enabledPrimitives.has('billing_credits')) {
    errors.push(
      'pricingPolicy.monthlyPlans with non-zero priceCredits requires primitive "billing_credits" to be enabled',
    )
  }

  const fieldIds = new Set<string>()
  for (const field of def.intake.fields) {
    if (fieldIds.has(field.id)) errors.push(`Duplicate intake field id: ${field.id}`)
    fieldIds.add(field.id)
  }

  const stageIds = new Set<string>()
  for (const stage of def.stages) {
    if (stageIds.has(stage.id)) errors.push(`Duplicate stage id: ${stage.id}`)
    stageIds.add(stage.id)
  }

  const presetIds = new Set<string>()
  for (const preset of def.annotationPresets) {
    if (presetIds.has(preset.id)) errors.push(`Duplicate annotation preset id: ${preset.id}`)
    presetIds.add(preset.id)
  }

  if (def.agentProfile) {
    const specialistIds = new Set<string>()
    for (const specialist of def.agentProfile.specialists) {
      if (specialistIds.has(specialist.id)) {
        errors.push(`Duplicate agentProfile specialist id: ${specialist.id}`)
      }
      specialistIds.add(specialist.id)
    }
  }

  if (def.workModes && def.workModes.length > 0) {
    const modeIds = new Set<string>()
    let defaultCount = 0
    for (const mode of def.workModes) {
      if (modeIds.has(mode.id)) errors.push(`Duplicate workMode id: ${mode.id}`)
      modeIds.add(mode.id)
      if (mode.isDefault) defaultCount += 1
    }
    if (defaultCount > 1) {
      errors.push(`ContainerDefinition.workModes may declare at most one isDefault=true mode (got ${defaultCount})`)
    }
  }

  if (def.gatePolicy) {
    if (!def.gatePolicy.allowedDelegationLevels.includes(def.gatePolicy.delegationLevel)) {
      errors.push(
        `gatePolicy.delegationLevel "${def.gatePolicy.delegationLevel}" must be included in gatePolicy.allowedDelegationLevels`,
      )
    }
    const ruleIds = new Set<string>()
    for (const rule of def.gatePolicy.whitelistedRules) {
      if (ruleIds.has(rule.ruleId)) {
        errors.push(`Duplicate gatePolicy whitelist ruleId: ${rule.ruleId}`)
      }
      ruleIds.add(rule.ruleId)
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    enabledPrimitives: [...enabledPrimitives],
  }
}

export interface ContainerPricingEstimate {
  currency: 'CNY'
  creditsPerYuan: 100
  monthlyBaseCredits: number
  monthlyBaseYuan: number
  enabledPrimitives: Array<{
    id: PrimitiveId
    tier: string
    monthlyBaseCredits: number
    meteredRates: MeteredRate[]
  }>
  disabledPrimitives: PrimitiveId[]
}

/** Calculate exact monthly base & metered pricing for only the primitives selected in a manifest. */
export function estimateContainerPricing(
  definition: ContainerDefinition,
  catalog: CapabilityCatalog = PLATFORM_CAPABILITY_CATALOG,
): ContainerPricingEstimate {
  const catalogById = new Map(catalog.primitives.map(p => [p.id, p]))
  const selectedById = new Map(definition.primitives.map(p => [p.id, p]))

  let monthlyBaseCredits = 0
  const enabledPrimitives: ContainerPricingEstimate['enabledPrimitives'] = []
  const disabledPrimitives: PrimitiveId[] = []

  for (const spec of catalog.primitives) {
    const sel = selectedById.get(spec.id)
    if (!sel || !sel.enabled) {
      disabledPrimitives.push(spec.id)
      continue
    }
    const tier = spec.pricing.tiers.find(t => t.id === sel.tier) ?? spec.pricing.tiers[0]!
    monthlyBaseCredits += tier.monthlyBaseCredits
    enabledPrimitives.push({
      id: spec.id,
      tier: tier.id,
      monthlyBaseCredits: tier.monthlyBaseCredits,
      meteredRates: spec.pricing.meteredRates,
    })
  }

  return {
    currency: 'CNY',
    creditsPerYuan: 100,
    monthlyBaseCredits,
    monthlyBaseYuan: monthlyBaseCredits / 100,
    enabledPrimitives,
    disabledPrimitives,
  }
}
