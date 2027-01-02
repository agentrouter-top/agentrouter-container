// Substrate Operator Control Plane v1 Protocol DTOs (`/api/operator/v1/*`).
// Versioned under `schemaVersion: 'v1'`, shared across all Business Container Apps,
// Container Runtime Server, Thin Operator CLI, and Isolated Operator MCP.
import { z } from 'zod'
import { BillingModeSchema } from './catalog.ts'
import {
  BillingAccountTypeSchema,
  CreditLedgerEntrySchema,
  DeliveryReleaseModeSchema,
  ProjectKindSchema,
  ProjectQuotaStatusSchema,
  ProjectQuotaSummarySchema,
  ProjectStatusSchema,
  WorkflowModeSchema,
} from './domain.ts'
import {
  AgyEffortLevelSchema,
  LaneQuotaPolicySourceSchema,
  ReserveEffortStrategySchema,
} from './lane-quota.ts'
import {
  PlatformSignalSeveritySchema,
  PlatformThreadKindSchema,
  PlatformThreadPrioritySchema,
  PlatformThreadStatusSchema,
} from './signals-bus.ts'
import {
  AgentPulseTenantOverrideSchema,
  OperatorUserPulseAgentPulsesSummarySchema,
} from './agent-pulse.ts'

export const OPERATOR_CONTROL_PLANE_SCHEMA_VERSION = 'v1' as const
export const OPERATOR_PROTOCOL_VERSION_HEADER = 'X-Operator-Protocol-Version' as const
export const OperatorSchemaVersionSchema = z.literal(OPERATOR_CONTROL_PLANE_SCHEMA_VERSION)

export const OPERATOR_ERROR_CODES = {
  UNAUTHORIZED: 'operator_unauthorized',
  FORBIDDEN: 'operator_forbidden',
  VALIDATION_ERROR: 'validation_error',
  IDEMPOTENCY_CONFLICT: 'idempotency_key_conflict',
  USER_NOT_FOUND: 'user_not_found',
  PROJECT_NOT_FOUND: 'project_not_found',
  PROJECT_PURGED: 'project_purged',
  BILLING_ACCOUNT_NOT_FOUND: 'billing_account_not_found',
  INSUFFICIENT_CREDITS: 'insufficient_credits',
  METHOD_NOT_ALLOWED: 'method_not_allowed',
  NOT_FOUND: 'not_found',
} as const

// ---- Shared Building Blocks ------------------------------------------------------------------------------

export const OPERATOR_AUDIT_ACTIONS = [
  'credits.grant',
  'credits.adjust',
  'user.overrides.patch',
  'project.control',
  'pulse.control',
] as const
export const OperatorAuditActionSchema = z.enum(OPERATOR_AUDIT_ACTIONS)
export type OperatorAuditAction = z.infer<typeof OperatorAuditActionSchema>

export const OPERATOR_AUDIT_TARGET_TYPES = [
  'user',
  'billing_account',
  'project',
  'pulse',
] as const
export const OperatorAuditTargetTypeSchema = z.enum(OPERATOR_AUDIT_TARGET_TYPES)
export type OperatorAuditTargetType = z.infer<typeof OperatorAuditTargetTypeSchema>

export const OPERATOR_ACTOR_KINDS = [
  'operator_token',
  'operator_session',
  'legacy_concierge',
] as const
export const OperatorActorKindSchema = z.enum(OPERATOR_ACTOR_KINDS)
export type OperatorActorKind = z.infer<typeof OperatorActorKindSchema>

export const OperatorReasonSchema = z
  .string()
  .trim()
  .min(3, 'reason must be at least 3 non-whitespace characters')
  .max(500, 'reason must be <= 500 characters')

export const OperatorIdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@/-]{1,128}$/, 'idempotencyKey must be a safe ASCII identifier')

export const OperatorEnvelopeMetaSchema = z.object({
  schemaVersion: OperatorSchemaVersionSchema,
  generatedAt: z.string().datetime(),
  containerId: z.string().min(1),
  appId: z.string().min(1),
})
export type OperatorEnvelopeMeta = z.infer<typeof OperatorEnvelopeMetaSchema>

export const OperatorErrorResponseSchema = OperatorEnvelopeMetaSchema.extend({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
})
export type OperatorErrorResponse = z.infer<typeof OperatorErrorResponseSchema>

export const OperatorAuditEntrySchema = z.object({
  seq: z.number().int().positive(),
  id: z.string().min(1).max(64), // aud_<12-hex>
  actor: z.string().min(1).max(128),
  actorKind: OperatorActorKindSchema,
  action: OperatorAuditActionSchema,
  targetType: OperatorAuditTargetTypeSchema,
  targetId: z.string().min(1).max(256),
  beforeJson: z.record(z.string(), z.unknown()),
  afterJson: z.record(z.string(), z.unknown()),
  reason: z.string().min(1).max(500),
  idempotencyKey: z.string().min(1).max(128).nullable(),
  createdAt: z.string().datetime(),
})
export type OperatorAuditEntry = z.infer<typeof OperatorAuditEntrySchema>

// ---- Dual-Pool Aligned Lane Quota Override Input (mirrors PR #94 Tier 1 SSOT) ----------------------------

export const OperatorLaneQuotaMessagesOverrideSchema = z
  .object({
    workerReserveProtected: z.string().trim().min(1).max(600).optional(),
    workerPoolExhausted: z.string().trim().min(1).max(600).optional(),
    inlineBalanceBreakdownTemplate: z.string().trim().min(1).max(300).optional(),
    frontdeskAntiBypassNote: z.string().trim().min(1).max(800).optional(),
    frontdeskUpgradeAdvisorNote: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()

export const OperatorLaneQuotaOverrideInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    reserveMode: z.enum(['fixed', 'percent_clamped']).optional(),
    reserveCredits: z.number().int().nonnegative().max(10_000_000).optional(),
    orgReserveCredits: z.number().int().nonnegative().max(10_000_000).optional(),
    reservePercentBps: z.number().int().min(0).max(5000).optional(),
    reserveMinCredits: z.number().int().nonnegative().max(10_000_000).optional(),
    reserveMaxCredits: z.number().int().nonnegative().max(10_000_000).optional(),
    tokenPoolReservePctBps: z.number().int().min(0).max(5000).optional(),
    tokenPoolReserveFloor: z.number().int().nonnegative().optional(),
    tokenPoolReserveCap: z.number().int().nonnegative().optional(),
    protectedLanes: z.array(z.string().trim().min(1).max(64)).min(1).max(16).optional(),
    gatedLanes: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
    perLaneFairUseDailyCaps: z
      .record(z.string().trim().min(1).max(64), z.number().int().nonnegative())
      .optional(),
    workerLeaseCredits: z.number().int().nonnegative().optional(),
    workerLeaseTokens: z.number().int().nonnegative().optional(),
    workerLeaseTtlSeconds: z.number().int().min(60).max(3600).optional(),
    protectedLaneMaxWriteBytesWhenGated: z.number().int().nonnegative().optional(),
    reserveEffortLevel: AgyEffortLevelSchema.nullable().optional(),
    reserveEffortApplyStrategy: ReserveEffortStrategySchema.optional(),
    messages: OperatorLaneQuotaMessagesOverrideSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.reserveMinCredits !== undefined &&
      val.reserveMaxCredits !== undefined &&
      val.reserveMaxCredits < val.reserveMinCredits
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reserveMaxCredits'],
        message: 'reserveMaxCredits must be >= reserveMinCredits',
      })
    }
    if (val.protectedLanes && val.gatedLanes) {
      const overlap = val.protectedLanes.filter((l) => val.gatedLanes!.includes(l))
      if (overlap.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['gatedLanes'],
          message: `Lanes cannot appear in both protectedLanes and gatedLanes: ${overlap.join(', ')}`,
        })
      }
    }
  })
export type OperatorLaneQuotaOverrideInput = z.infer<typeof OperatorLaneQuotaOverrideInputSchema>

// ---- 1. GET /api/operator/v1/users/:subject/pulse --------------------------------------------------------

export const OperatorLaneTokenBreakdownSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  billableTokens: z.number().int().nonnegative(),
  /** cacheReadTokens / (inputTokens + cacheReadTokens), rounded to 4 decimals (0 when denominator is 0). */
  cacheHitRatio: z.number().min(0).max(1),
  chargedCredits: z.number().int().nonnegative(),
  turnCount: z.number().int().nonnegative(),
  reportCount: z.number().int().nonnegative(),
})
export type OperatorLaneTokenBreakdown = z.infer<typeof OperatorLaneTokenBreakdownSchema>

export const OperatorUsageWindowBreakdownSchema = z.object({
  frontdesk: OperatorLaneTokenBreakdownSchema,
  worker: OperatorLaneTokenBreakdownSchema,
  other: OperatorLaneTokenBreakdownSchema,
  total: OperatorLaneTokenBreakdownSchema,
})
export type OperatorUsageWindowBreakdown = z.infer<typeof OperatorUsageWindowBreakdownSchema>

export const OperatorGateRejectionItemSchema = z.object({
  id: z.number().int().positive(),
  code: z.string().min(1).max(96),
  status: z.number().int().min(400).max(599),
  scope: z.string().min(1).max(64).nullable(),
  projectId: z.string().min(1).max(128).nullable(),
  current: z.number().int().nonnegative().nullable(),
  limit: z.number().int().nonnegative().nullable(),
  reason: z.string().min(1).max(128).nullable(),
  at: z.string().datetime(),
})
export type OperatorGateRejectionItem = z.infer<typeof OperatorGateRejectionItemSchema>

export const OperatorPulseProjectItemSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  status: ProjectStatusSchema,
  workflowMode: WorkflowModeSchema,
  deliveryReleaseMode: DeliveryReleaseModeSchema,
  quotaStatus: ProjectQuotaStatusSchema,
  archivedAt: z.string().datetime().nullable(),
  claimedBy: z.string().nullable(),
  leaseExpiresAt: z.string().datetime().nullable(),
  preferredExecutorId: z.string().nullable(),
  studioStatus: z
    .object({
      state: z.enum(['idle', 'running']),
      coordinatorStage: z.string().nullable(),
      taskType: z.string().nullable(),
      updatedAt: z.string().datetime().nullable(),
      activeWave: z
        .object({
          waveId: z.string(),
          phase: z.string(),
          totalJobs: z.number().int().nonnegative(),
          completedJobs: z.number().int().nonnegative(),
          rejectedCount: z.number().int().nonnegative(),
          startedAt: z.string().datetime().nullable(),
          updatedAt: z.string().datetime().nullable(),
        })
        .nullable(),
      activeSpecialists: z.array(
        z.object({
          role: z.string(),
          label: z.string(),
          state: z.string(),
          waveId: z.string().nullable(),
          dispatchId: z.string().nullable(),
          round: z.number().int().positive().nullable(),
          updatedAt: z.string().datetime().nullable(),
        }),
      ),
    })
    .nullable(),
  lastEventSeq: z.number().int().nonnegative(),
  lastCustomerAt: z.string().datetime().nullable(),
  lastAgentAt: z.string().datetime().nullable(),
  fileCounts: z.object({
    inputs: z.number().int().nonnegative(),
    working: z.number().int().nonnegative(),
    deliverables: z.number().int().nonnegative(),
  }),
  deliverableCount: z.number().int().nonnegative(),
  usage: z.object({
    billableTokens: z.number().int().nonnegative(),
    frontdeskBillableTokens: z.number().int().nonnegative(),
    workerBillableTokens: z.number().int().nonnegative(),
    overageCreditsCharged: z.number().int().nonnegative(),
    workerArrearsCredits: z.number().int().nonnegative(),
    turnCount: z.number().int().nonnegative(),
  }),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type OperatorPulseProjectItem = z.infer<typeof OperatorPulseProjectItemSchema>

export const OperatorUserOverridesSnapshotSchema = z.object({
  maxActiveProjects: z.number().int().nonnegative().nullable(),
  dailyTokenCapExempt: z.boolean().nullable(),
  autoRelease: z.boolean().nullable(),
  laneQuotaOverride: OperatorLaneQuotaOverrideInputSchema.nullable(),
  pulseOverride: AgentPulseTenantOverrideSchema.nullable().optional(),
  effective: z.object({
    maxActiveProjects: z.number().int().nonnegative(),
    maxActiveProjectsSource: z.string().min(1),
    dailyTokenCapExempt: z.boolean(),
    dailyAccountTokenCap: z.number().int().nonnegative(),
    autoRelease: z.boolean(),
    deliveryReleaseModeDefault: DeliveryReleaseModeSchema,
    laneQuotaSource: LaneQuotaPolicySourceSchema,
  }),
  updatedBy: z.string().nullable(),
  updatedReason: z.string().nullable(),
  updatedAt: z.string().datetime().nullable(),
})
export type OperatorUserOverridesSnapshot = z.infer<typeof OperatorUserOverridesSnapshotSchema>

export const OperatorUserPulseResponseSchema = OperatorEnvelopeMetaSchema.extend({
  user: z.object({
    subject: z.string().min(1),
    username: z.string().nullable(),
    displayName: z.string().nullable(),
    isGuest: z.boolean(),
    isExplicitOperator: z.boolean(),
    accessGate: z.object({
      mode: z.enum(['open', 'authenticated', 'allowlist_or_invite']),
      allowed: z.boolean(),
      reason: z.string(),
      allowlisted: z.boolean(),
      hasRedeemedInvite: z.boolean(),
      inviteCode: z.string().nullable(),
      hasRealPaidBalance: z.boolean(),
      hasFundedBalanceOrSub: z.boolean(),
    }),
    createdAt: z.string().datetime().nullable(),
  }),
  overrides: OperatorUserOverridesSnapshotSchema,
  billing: z.object({
    billingMode: BillingModeSchema,
    activeAccountId: z.string().min(1),
    activeAccountType: BillingAccountTypeSchema,
    walletSubject: z.string().min(1),
    balanceCredits: z.number().int().nonnegative(),
    heldCredits: z.number().int().nonnegative(),
    currency: z.literal('CNY'),
    creditsPerYuan: z.literal(100),
    activeSubscription: z
      .object({
        id: z.string(),
        planId: z.string(),
        planLabel: z.string(),
        monthlyTokensTotal: z.number().int().positive(),
        monthlyTokensUsed: z.number().int().nonnegative(),
        monthlyTokensRemaining: z.number().int().nonnegative(),
        periodEnd: z.string().datetime(),
      })
      .nullable(),
    laneQuota: z.object({
      enabled: z.boolean(),
      totalBalanceCredits: z.number().int().nonnegative(),
      targetReserveCredits: z.number().int().nonnegative(),
      protectedFloorCredits: z.number().int().nonnegative(),
      workerSpendableCredits: z.number().int().nonnegative(),
      workerAvailableCredits: z.number().int().nonnegative(),
      workerQuotaState: z.enum(['available', 'reserve_only', 'exhausted']),
      activeWorkerLeases: z.number().int().nonnegative(),
      activeLeasedCredits: z.number().int().nonnegative(),
      totalWorkerArrearsCredits: z.number().int().nonnegative(),
      policySource: LaneQuotaPolicySourceSchema,
    }),
    usageBreakdown: z.object({
      todayUtcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      today: OperatorUsageWindowBreakdownSchema,
      cumulative: OperatorUsageWindowBreakdownSchema,
    }),
  }),
  projectQuota: ProjectQuotaSummarySchema,
  projects: z.array(OperatorPulseProjectItemSchema),
  recentGateRejections: z.object({
    windowHours: z.number().int().positive(),
    totalCount: z.number().int().nonnegative(),
    items: z.array(OperatorGateRejectionItemSchema),
  }),
  signalsAndThreads: z.object({
    pendingSignalCount: z.number().int().nonnegative(),
    unackedSignals: z.array(
      z.object({
        seq: z.number().int().positive(),
        id: z.string().min(1),
        topic: z.string().min(1),
        severity: PlatformSignalSeveritySchema,
        status: z.enum(['pending', 'acked']),
        projectId: z.string().nullable(),
        threadId: z.string().nullable(),
        title: z.string(),
        createdAt: z.string().datetime(),
        untrustedTelemetry: z.literal(true),
      }),
    ),
    openThreadCount: z.number().int().nonnegative(),
    unreadByPlatformTotal: z.number().int().nonnegative(),
    threads: z.array(
      z.object({
        id: z.string().min(1),
        projectId: z.string().nullable(),
        kind: PlatformThreadKindSchema,
        status: PlatformThreadStatusSchema,
        priority: PlatformThreadPrioritySchema,
        title: z.string(),
        unreadByUserCount: z.number().int().nonnegative(),
        unreadByPlatformCount: z.number().int().nonnegative(),
        lastMessageSeq: z.number().int().nonnegative(),
        lastMessageAt: z.string().datetime().nullable(),
        updatedAt: z.string().datetime(),
        untrustedTelemetry: z.literal(true),
      }),
    ),
  }),
  recentDeliverables: z.array(
    z.object({
      fileId: z.string().min(1),
      projectId: z.string().min(1),
      filename: z.string().min(1),
      path: z.string().min(1),
      mimeType: z.string().min(1),
      bytes: z.number().int().nonnegative(),
      version: z.string().nullable(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      createdAt: z.string().datetime(),
    }),
  ),
  agentPulses: OperatorUserPulseAgentPulsesSummarySchema.optional(),
})
export type OperatorUserPulseResponse = z.infer<typeof OperatorUserPulseResponseSchema>

// ---- 2. GET /api/operator/v1/fleet/live ------------------------------------------------------------------

export const OperatorFleetExecutorItemSchema = z.object({
  executorId: z.string().min(1),
  /** Effective liveness status (stale 'online' past executorOnlineTtlMs is surfaced as 'offline'). */
  status: z.enum(['online', 'draining', 'cooldown', 'offline']),
  reportedStatus: z.enum(['online', 'draining', 'cooldown', 'offline']),
  stale: z.boolean(),
  activeRuns: z.number().int().nonnegative(),
  maxConcurrent: z.number().int().positive(),
  pid: z.number().int().positive().nullable(),
  runner: z.string().nullable(),
  bridgeVersion: z.string().nullable(),
  lastHeartbeatAt: z.string().datetime(),
  heartbeatAgeMs: z.number().int().nonnegative(),
  workerId: z.string().min(1).optional(),
  authMode: z.enum(['keyring', 'adc_payg', 'api_key']).optional(),
  quotaHeadroomPct: z.number().int().min(0).max(100).optional(),
  quotaSource: z.enum(['agy_usage', 'soft_5h', 'rate_limit_429', 'unknown']).optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
  draining: z.boolean().optional(),
})
export type OperatorFleetExecutorItem = z.infer<typeof OperatorFleetExecutorItemSchema>

export const OperatorFleetLiveResponseSchema = OperatorEnvelopeMetaSchema.extend({
  runtime: z.object({
    recipe: z.string().min(1),
    version: z.string().min(1),
    authMode: z.enum(['dev_header', 'local_account', 'oidc']),
    executionMode: z.enum(['local_bridge', 'cloud_sandbox']),
    deliveryReleaseMode: DeliveryReleaseModeSchema,
    aiAccessGateMode: z.enum(['open', 'authenticated', 'allowlist_or_invite']),
    buildHash: z.string().min(1),
    draining: z.boolean(),
    uptimeSeconds: z.number().int().nonnegative(),
    activeSseConnections: z.number().int().nonnegative(),
    dbOk: z.boolean(),
    storageOk: z.boolean(),
  }),
  activeNow: z.object({
    windowMinutes: z.number().int().positive(),
    activeUsersCount: z.number().int().nonnegative(),
    activeProjectsCount: z.number().int().nonnegative(),
    runningProjectsCount: z.number().int().nonnegative(),
    blockedProjectsCount: z.number().int().nonnegative(),
    reserveOnlyProjectsCount: z.number().int().nonnegative(),
    inFlightFrontdeskTurns: z.number().int().nonnegative(),
    activeProjects: z.array(
      z.object({
        projectId: z.string().min(1),
        subject: z.string().min(1),
        title: z.string(),
        status: ProjectStatusSchema,
        deliveryReleaseMode: DeliveryReleaseModeSchema,
        quotaStatus: ProjectQuotaStatusSchema,
        claimedBy: z.string().nullable(),
        leaseExpiresAt: z.string().datetime().nullable(),
        preferredExecutorId: z.string().nullable(),
        holderWorkerId: z.string().nullable().optional(),
        leaseEpoch: z.number().int().nonnegative().nullable().optional(),
        studioState: z.enum(['idle', 'running']).nullable(),
        coordinatorStage: z.string().nullable(),
        activeWavePhase: z.string().nullable(),
        lastEventSeq: z.number().int().nonnegative(),
        updatedAt: z.string().datetime(),
      }),
    ),
  }),
  executors: z.object({
    onlineTtlMs: z.number().int().positive(),
    summary: z.object({
      online: z.number().int().nonnegative(),
      draining: z.number().int().nonnegative(),
      offline: z.number().int().nonnegative(),
      totalActiveRuns: z.number().int().nonnegative(),
      totalMaxConcurrent: z.number().int().nonnegative(),
    }),
    items: z.array(OperatorFleetExecutorItemSchema),
  }),
  recentErrors: z.object({
    windowMinutes: z.number().int().positive(),
    gate429: z.number().int().nonnegative(),
    gate403: z.number().int().nonnegative(),
    gate402: z.number().int().nonnegative(),
    gate503: z.number().int().nonnegative(),
    http5xx: z.number().int().nonnegative(),
    http5xxScope: z.literal('pod_memory'),
    byCode: z.record(z.string(), z.number().int().nonnegative()),
  }),
  signals: z.object({
    pendingCount: z.number().int().nonnegative(),
    ackedCount: z.number().int().nonnegative(),
    criticalPendingCount: z.number().int().nonnegative(),
    highPendingCount: z.number().int().nonnegative(),
    openThreadsCount: z.number().int().nonnegative(),
    unreadByPlatformTotal: z.number().int().nonnegative(),
    oldestPendingSignalAt: z.string().datetime().nullable(),
  }),
})
export type OperatorFleetLiveResponse = z.infer<typeof OperatorFleetLiveResponseSchema>

// ---- 3. GET /api/operator/v1/audit (alias /api/operator/v1/audit-logs) -----------------------------------

export const OperatorAuditListResponseSchema = OperatorEnvelopeMetaSchema.extend({
  items: z.array(OperatorAuditEntrySchema),
  pagination: z.object({
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    nextBeforeSeq: z.number().int().positive().nullable(),
    hasMore: z.boolean(),
  }),
})
export type OperatorAuditListResponse = z.infer<typeof OperatorAuditListResponseSchema>

// ---- 4. POST /api/operator/v1/users/:subject/credits/grant -----------------------------------------------

export const OperatorGrantCreditsRequestSchema = z
  .object({
    amountCredits: z.number().int().positive().max(10_000_000),
    direction: z.enum(['credit', 'debit']).default('credit'),
    billingAccountId: z.string().trim().min(1).max(128).optional(),
    reason: OperatorReasonSchema,
    idempotencyKey: OperatorIdempotencyKeySchema.optional(),
  })
  .strict()
export type OperatorGrantCreditsRequest = z.input<typeof OperatorGrantCreditsRequestSchema>

export const OperatorGrantCreditsResponseSchema = OperatorEnvelopeMetaSchema.extend({
  ok: z.literal(true),
  deduplicated: z.boolean(),
  subject: z.string().min(1),
  walletSubject: z.string().min(1),
  billingAccountId: z.string().min(1),
  direction: z.enum(['credit', 'debit']),
  amountCredits: z.number().int().positive(),
  balanceBeforeCredits: z.number().int().nonnegative(),
  balanceAfterGrantCredits: z.number().int().nonnegative(),
  balanceAfterReconcileCredits: z.number().int().nonnegative(),
  heldCredits: z.number().int().nonnegative(),
  ledgerEntry: CreditLedgerEntrySchema,
  reconciledProjects: z.array(
    z.object({
      projectId: z.string().min(1),
      unblocked: z.boolean(),
      chargedCredits: z.number().int().nonnegative(),
    }),
  ),
  auditEntry: OperatorAuditEntrySchema,
})
export type OperatorGrantCreditsResponse = z.infer<typeof OperatorGrantCreditsResponseSchema>

// ---- 5. PATCH /api/operator/v1/users/:subject/overrides --------------------------------------------------

export const OperatorPatchUserOverridesRequestSchema = z
  .object({
    maxActiveProjects: z.number().int().nonnegative().max(10_000).nullable().optional(),
    dailyTokenCapExempt: z.boolean().nullable().optional(),
    autoRelease: z.boolean().nullable().optional(),
    laneQuotaOverride: OperatorLaneQuotaOverrideInputSchema.nullable().optional(),
    pulseOverride: AgentPulseTenantOverrideSchema.nullable().optional(),
    billingAccountId: z.string().trim().min(1).max(128).optional(),
    reason: OperatorReasonSchema,
    idempotencyKey: OperatorIdempotencyKeySchema.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.maxActiveProjects !== undefined ||
      v.dailyTokenCapExempt !== undefined ||
      v.autoRelease !== undefined ||
      v.laneQuotaOverride !== undefined ||
      v.pulseOverride !== undefined,
    { message: 'At least one override field must be specified' },
  )
export type OperatorPatchUserOverridesRequest = z.input<
  typeof OperatorPatchUserOverridesRequestSchema
>

export const OperatorPatchUserOverridesResponseSchema = OperatorEnvelopeMetaSchema.extend({
  ok: z.literal(true),
  deduplicated: z.boolean(),
  subject: z.string().min(1),
  billingAccountId: z.string().nullable(),
  overrides: OperatorUserOverridesSnapshotSchema,
  auditEntry: OperatorAuditEntrySchema,
})
export type OperatorPatchUserOverridesResponse = z.infer<
  typeof OperatorPatchUserOverridesResponseSchema
>

// ---- 6. PATCH /api/operator/v1/projects/:projectId/control -----------------------------------------------

export const OperatorPatchProjectControlRequestSchema = z
  .object({
    deliveryReleaseMode: DeliveryReleaseModeSchema.optional(),
    status: z.enum(['in_progress', 'archived']).optional(),
    releaseStaleLease: z.literal(true).optional(),
    reason: OperatorReasonSchema,
    idempotencyKey: OperatorIdempotencyKeySchema.optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.deliveryReleaseMode !== undefined ||
      v.status !== undefined ||
      v.releaseStaleLease === true,
    {
      message:
        'At least one control action (deliveryReleaseMode, status, or releaseStaleLease: true) is required',
    },
  )
export type OperatorPatchProjectControlRequest = z.input<
  typeof OperatorPatchProjectControlRequestSchema
>

export const OperatorPatchProjectControlResponseSchema = OperatorEnvelopeMetaSchema.extend({
  ok: z.literal(true),
  deduplicated: z.boolean(),
  project: z.object({
    id: z.string().min(1),
    subject: z.string().min(1),
    title: z.string(),
    status: ProjectStatusSchema,
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    deliveryReleaseMode: DeliveryReleaseModeSchema,
    claimedBy: z.string().nullable(),
    leaseExpiresAt: z.string().datetime().nullable(),
    preferredExecutorId: z.string().nullable(),
    studioState: z.enum(['idle', 'running']).nullable(),
    sessionEpoch: z.number().int().nonnegative(),
    updatedAt: z.string().datetime(),
  }),
  releasedStaleLease: z.boolean(),
  releasedWorkerLeasesCount: z.number().int().nonnegative(),
  auditEntry: OperatorAuditEntrySchema,
})
export type OperatorPatchProjectControlResponse = z.infer<
  typeof OperatorPatchProjectControlResponseSchema
>

// ---- 7. GET /api/operator/v1/users?q=&limit= -------------------------------------------------------------

export const OperatorUsersListItemSchema = z.object({
  subject: z.string().min(1),
  username: z.string().nullable(),
  displayName: z.string().nullable(),
  accountName: z.string().nullable(),
  isGuest: z.boolean(),
  balanceCredits: z.number().int().nonnegative(),
  heldCredits: z.number().int().nonnegative(),
  activeProjectCount: z.number().int().nonnegative(),
  archivedProjectCount: z.number().int().nonnegative(),
  totalProjectCount: z.number().int().nonnegative(),
  lastActivityAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime().nullable(),
})
export type OperatorUsersListItem = z.infer<typeof OperatorUsersListItemSchema>

export const OperatorUsersListResponseSchema = OperatorEnvelopeMetaSchema.extend({
  filters: z.object({
    q: z.string().nullable(),
    limit: z.number().int().positive(),
  }),
  items: z.array(OperatorUsersListItemSchema),
  pagination: z.object({
    limit: z.number().int().positive(),
    hasMore: z.boolean(),
  }),
})
export type OperatorUsersListResponse = z.infer<typeof OperatorUsersListResponseSchema>

// ---- 8. GET /api/operator/v1/projects?subject=&status=&q=&includeArchived=&limit= ------------------------

export const OperatorProjectFilterStatusSchema = z.union([
  ProjectStatusSchema,
  z.literal('archived'),
])
export type OperatorProjectFilterStatus = z.infer<typeof OperatorProjectFilterStatusSchema>

export const OperatorProjectsListItemSchema = z.object({
  projectId: z.string().min(1),
  subject: z.string().min(1),
  accountName: z.string().nullable(),
  title: z.string(),
  kind: ProjectKindSchema,
  status: ProjectStatusSchema,
  deliveryReleaseMode: DeliveryReleaseModeSchema,
  quotaStatus: ProjectQuotaStatusSchema,
  archived: z.boolean(),
  archivedAt: z.string().datetime().nullable(),
  claimedBy: z.string().nullable(),
  leaseExpiresAt: z.string().datetime().nullable(),
  preferredExecutorId: z.string().nullable(),
  studioState: z.enum(['idle', 'running']).nullable(),
  coordinatorStage: z.string().nullable(),
  lastEventSeq: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type OperatorProjectsListItem = z.infer<typeof OperatorProjectsListItemSchema>

export const OperatorProjectsListResponseSchema = OperatorEnvelopeMetaSchema.extend({
  filters: z.object({
    subject: z.string().nullable(),
    statuses: z.array(OperatorProjectFilterStatusSchema).nullable(),
    q: z.string().nullable(),
    includeArchived: z.boolean(),
    limit: z.number().int().positive(),
  }),
  items: z.array(OperatorProjectsListItemSchema),
  pagination: z.object({
    limit: z.number().int().positive(),
    hasMore: z.boolean(),
  }),
})
export type OperatorProjectsListResponse = z.infer<typeof OperatorProjectsListResponseSchema>
