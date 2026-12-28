// AgentPulse v1.0 Protocol Contracts — Unified Time, Lifecycle & Situational Cue Substrate.
// Pure objective fact schemas (`allowSilentNoOp: true`), declarative preset packs / cue rules,
// strict wakeup ceiling (`when_idle | passive_index`, NEVER `urgent`), Bridge MCP DTOs, and
// Operator Control Plane pulse inspection / override DTOs.
import { z } from 'zod'

// ---- Hard Constants & Enums -----------------------------------------------------------------------------

export const AGENT_PULSE_TOPIC = 'agent.pulse.fired' as const
export const AGENT_PULSE_SYSTEM_FROM_URI = 'system://agent_pulse' as const

export const AGENT_PULSE_SOURCES = ['platform', 'preset_pack', 'agent_self'] as const
export const AgentPulseSourceSchema = z.enum(AGENT_PULSE_SOURCES)
export type AgentPulseSource = z.infer<typeof AgentPulseSourceSchema>

export const AGENT_PULSE_TRIGGER_KINDS = ['time_schedule', 'event_cue'] as const
export const AgentPulseTriggerKindSchema = z.enum(AGENT_PULSE_TRIGGER_KINDS)
export type AgentPulseTriggerKind = z.infer<typeof AgentPulseTriggerKindSchema>

export const AGENT_PULSE_SCHEDULE_KINDS = [
  'once',
  'daily',
  'weekly',
  'cron_5field',
  'calendar_date',
  'event_driven',
] as const
export const AgentPulseScheduleKindSchema = z.enum(AGENT_PULSE_SCHEDULE_KINDS)
export type AgentPulseScheduleKind = z.infer<typeof AgentPulseScheduleKindSchema>

export const AGENT_PULSE_BRIDGE_SCHEDULE_KINDS = ['once', 'daily', 'weekly', 'cron_5field'] as const
export const AgentPulseBridgeScheduleKindSchema = z.enum(AGENT_PULSE_BRIDGE_SCHEDULE_KINDS)
export type AgentPulseBridgeScheduleKind = z.infer<typeof AgentPulseBridgeScheduleKindSchema>

/** Hard wakeup ceiling: AgentPulse NEVER permits `urgent`. */
export const AGENT_PULSE_WAKEUP_POLICIES = ['when_idle', 'passive_index'] as const
export const AgentPulseWakeupPolicySchema = z.enum(AGENT_PULSE_WAKEUP_POLICIES)
export type AgentPulseWakeupPolicy = z.infer<typeof AgentPulseWakeupPolicySchema>

export const AGENT_PULSE_STATUSES = [
  'active',
  'deferred_quiet',
  'deferred_quota',
  'fired',
  'cancelled',
  'paused',
] as const
export const AgentPulseStatusSchema = z.enum(AGENT_PULSE_STATUSES)
export type AgentPulseStatus = z.infer<typeof AgentPulseStatusSchema>

export const AGENT_PULSE_DEFER_REASONS = [
  'quiet_hours',
  'cooldown_24h',
  'reserve_only',
  'exhausted',
  'manual_release',
  'agent_self_daily_cap',
  'operator_paused',
  'project_terminal',
] as const
export const AgentPulseDeferReasonSchema = z.enum(AGENT_PULSE_DEFER_REASONS)
export type AgentPulseDeferReason = z.infer<typeof AgentPulseDeferReasonSchema>

export const AGENT_PULSE_DEFAULTS = {
  DEFAULT_TIMEZONE: 'Asia/Shanghai',
  DEFAULT_QUIET_START: '22:30',
  DEFAULT_QUIET_END: '08:30',
  MAX_ACTIVE_AGENT_SELF_PER_PROJECT: 20,
  MIN_AGENT_SELF_INTERVAL_MINUTES: 60,
  MAX_AGENT_SELF_PROACTIVE_PER_24H: 10,
  MAX_PLATFORM_PRESET_PROACTIVE_PER_24H: 1,
  MAX_NOTE_LENGTH: 400,
  MAX_FACTS_BYTES: 4_096,
  MAX_CRON_LENGTH: 64,
  MAX_ONCE_HORIZON_DAYS: 366,
  QUOTA_DEFER_RETRY_MINUTES: 30,
  QUOTA_DEFER_MAX_HOURS: 12,
  QUIET_EXIT_MAX_JITTER_SECONDS: 180,
} as const

// ---- Shared Value Schemas -------------------------------------------------------------------------------

export const AGENT_PULSE_TIME_OF_DAY_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
export const AgentPulseTimeOfDaySchema = z
  .string()
  .trim()
  .regex(AGENT_PULSE_TIME_OF_DAY_RE, 'Expected 24h HH:MM time (e.g. 08:30, 22:30)')

export const AGENT_PULSE_CUE_KIND_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){0,3}$/
export const AgentPulseCueKindSchema = z
  .string()
  .trim()
  .min(2)
  .max(96)
  .regex(AGENT_PULSE_CUE_KIND_RE, 'cueKind must be lowercase dot/underscore identifier')

export const AGENT_PULSE_ROLE_RE = /^[a-z][a-z0-9_-]{0,47}$/

export const AgentPulseScalarFactSchema = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
])
export type AgentPulseScalarFact = z.infer<typeof AgentPulseScalarFactSchema>

export const AgentPulseFactsSchema = z.record(
  z.string().min(1).max(64),
  AgentPulseScalarFactSchema,
)
export type AgentPulseFacts = z.infer<typeof AgentPulseFactsSchema>

/**
 * Founder policy guard ("丢缓数据就不给AGENT了吧"):
 * Agent-facing pulse and pace-advisory payloads MUST NEVER inject cache-miss, cache-drop,
 * cache-hit, or cache-read telemetry into the Agent context.
 */
export const FORBIDDEN_AGENT_PULSE_FACT_KEY_RE =
  /(?:cache[_-]?(?:miss|drop|hit|read|ratio|rate|evict|loss|tokens)|drop[_-]?cache|prompt[_-]?cache)/i

export function isForbiddenAgentPulseFactKey(key: string): boolean {
  return FORBIDDEN_AGENT_PULSE_FACT_KEY_RE.test(key)
}

export function stripForbiddenAgentPulseFacts(facts: AgentPulseFacts): AgentPulseFacts {
  const out: AgentPulseFacts = {}
  for (const [k, v] of Object.entries(facts)) {
    if (!k || isForbiddenAgentPulseFactKey(k)) continue
    out[k] = v
  }
  return out
}

// ---- Quiet Hours & Per-Subject Operator Override Schemas ------------------------------------------------

export const AgentPulseQuietHoursOverrideSchema = z
  .object({
    enabled: z.boolean().optional(),
    start: AgentPulseTimeOfDaySchema.optional(),
    end: AgentPulseTimeOfDaySchema.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    forceQuietHours: z.boolean().optional(),
  })
  .strict()
export type AgentPulseQuietHoursOverride = z.infer<typeof AgentPulseQuietHoursOverrideSchema>

export const AgentPulseTenantOverrideSchema = z
  .object({
    paused: z.boolean().optional(),
    quietHours: AgentPulseQuietHoursOverrideSchema.nullable().optional(),
    maxPlatformPresetProactivePer24h: z.number().int().min(0).max(50).optional(),
    maxAgentSelfActivePerProject: z.number().int().min(0).max(100).optional(),
    maxAgentSelfProactivePer24h: z.number().int().min(0).max(100).optional(),
    disabledPackIds: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    disabledCueKinds: z.array(AgentPulseCueKindSchema).max(64).optional(),
  })
  .strict()
export type AgentPulseTenantOverride = z.infer<typeof AgentPulseTenantOverrideSchema>

export const OperatorUserPulseAgentPulsesSummarySchema = z.object({
  activeCount: z.number().int().nonnegative(),
  paused: z.boolean(),
  quietHours: z.object({
    enabled: z.boolean(),
    start: AgentPulseTimeOfDaySchema,
    end: AgentPulseTimeOfDaySchema,
    timezone: z.string().min(1).max(64),
    forceQuietHours: z.boolean(),
  }),
  proactiveFiresLast24h: z.number().int().nonnegative(),
  nextDueAt: z.string().datetime().nullable(),
})
export type OperatorUserPulseAgentPulsesSummary = z.infer<
  typeof OperatorUserPulseAgentPulsesSummarySchema
>

// ---- Declarative Preset Packs, Cue Rules & Calendar Entries ---------------------------------------------

export const AgentPulseCueRuleSchema = z.object({
  ruleId: z.string().trim().min(1).max(64),
  enabled: z.boolean().default(true),
  matchTopic: z.string().trim().min(2).max(96),
  when: AgentPulseFactsSchema.optional(),
  cueKind: AgentPulseCueKindSchema,
  note: z.string().trim().max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH).default(''),
  wakeupPolicy: AgentPulseWakeupPolicySchema.default('passive_index'),
  respectQuietHours: z.boolean().default(true),
  delayMinutes: z.number().int().min(0).max(43_200).default(0),
  onQuotaGate: z.enum(['downgrade_passive', 'defer']).default('downgrade_passive'),
  factAllowlist: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  targetSelector: z
    .enum(['event_project', 'most_recent_active_project'])
    .default('event_project'),
  skipIfProjectTerminal: z.boolean().default(true),
})
export type AgentPulseCueRule = z.infer<typeof AgentPulseCueRuleSchema>

export const AgentPulseScheduledRuleSchema = z.object({
  ruleId: z.string().trim().min(1).max(64),
  enabled: z.boolean().default(true),
  kind: z.enum(['calendar_holidays', 'intake_deadline', 'cron_5field', 'weekly_reset']),
  cueKind: AgentPulseCueKindSchema,
  note: z.string().trim().max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH).default(''),
  cronExpr: z.string().trim().max(AGENT_PULSE_DEFAULTS.MAX_CRON_LENGTH).optional(),
  timeOfDay: AgentPulseTimeOfDaySchema.optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  leadHours: z.array(z.number().int().min(1).max(720)).max(8).optional(),
  intakeDateFields: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
  wakeupPolicy: AgentPulseWakeupPolicySchema.default('when_idle'),
  respectQuietHours: z.boolean().default(true),
  onQuotaGate: z.enum(['downgrade_passive', 'defer']).default('downgrade_passive'),
  targetSelector: z
    .enum(['most_recent_active_project', 'all_active_projects'])
    .default('most_recent_active_project'),
})
export type AgentPulseScheduledRule = z.infer<typeof AgentPulseScheduledRuleSchema>

export const AgentPulsePresetPackSchema = z.object({
  packId: z.string().trim().min(1).max(64),
  version: z.string().trim().min(1).max(32).default('1.0.0'),
  enabled: z.boolean().default(true),
  description: z.string().trim().max(240).optional(),
  cueRules: z.array(AgentPulseCueRuleSchema).max(64).default([]),
  scheduledRules: z.array(AgentPulseScheduledRuleSchema).max(32).default([]),
})
export type AgentPulsePresetPack = z.infer<typeof AgentPulsePresetPackSchema>

export const AgentPulseCalendarEntrySchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2})$/, 'date must be YYYY-MM-DD or MM-DD'),
  cueKind: AgentPulseCueKindSchema.default('world.calendar.cue'),
  note: z.string().trim().min(1).max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH),
  timezone: z.string().trim().min(1).max(64).optional(),
  timeOfDay: AgentPulseTimeOfDaySchema.optional(),
  facts: AgentPulseFactsSchema.optional(),
})
export type AgentPulseCalendarEntry = z.infer<typeof AgentPulseCalendarEntrySchema>

export const ContainerAgentPulseMetadataSchema = z.object({
  enabled: z.boolean().default(true),
  presetPacks: z.array(AgentPulsePresetPackSchema).max(16).default([]),
})
export type ContainerAgentPulseMetadata = z.infer<typeof ContainerAgentPulseMetadataSchema>

// ---- Core Persisted Record & Fired Mesh Payload ---------------------------------------------------------

export const AgentPulseRecordSchema = z.object({
  id: z.string().min(1).max(64),
  ownerSubject: z.string().min(1).max(256),
  projectId: z.string().min(1).max(128).nullable(),
  targetRole: z.string().min(1).max(64),
  source: AgentPulseSourceSchema,
  triggerKind: AgentPulseTriggerKindSchema,
  cueKind: z.string().min(1).max(96),
  packId: z.string().max(64).nullable(),
  ruleId: z.string().max(64).nullable(),
  scheduleKind: AgentPulseScheduleKindSchema,
  cronExpr: z.string().max(64).nullable(),
  timezone: z.string().min(1).max(64),
  nextFireAt: z.string().datetime().nullable(),
  originalFireAt: z.string().datetime().nullable(),
  wakeupPolicy: AgentPulseWakeupPolicySchema,
  overrideQuietHours: z.boolean(),
  note: z.string().max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH),
  facts: AgentPulseFactsSchema,
  status: AgentPulseStatusSchema,
  idempotencyKey: z.string().max(128).nullable(),
  fireCount: z.number().int().nonnegative(),
  maxFires: z.number().int().positive().nullable(),
  lastFiredAt: z.string().datetime().nullable(),
  lastSignalId: z.string().max(64).nullable(),
  lastEffectiveWakeup: AgentPulseWakeupPolicySchema.nullable(),
  lastDeferReason: AgentPulseDeferReasonSchema.nullable(),
  createdBy: z.string().min(1).max(128),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  cancelledAt: z.string().datetime().nullable(),
})
export type AgentPulseRecord = z.infer<typeof AgentPulseRecordSchema>

export const AgentPulseFiredFactBodySchema = z.object({
  pulseId: z.string().min(1).max(64).nullable(),
  source: AgentPulseSourceSchema,
  triggerKind: AgentPulseTriggerKindSchema,
  cueKind: z.string().min(1).max(96),
  packId: z.string().max(64).nullable().default(null),
  ruleId: z.string().max(64).nullable().default(null),
  localTimeIso: z.string().min(1).max(64),
  timezone: z.string().min(1).max(64),
  wakeupPolicy: AgentPulseWakeupPolicySchema,
  allowSilentNoOp: z.literal(true),
  note: z.string().max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH),
  facts: AgentPulseFactsSchema.default({}),
  deferredFromQuietHours: z.boolean().optional(),
  scheduledFor: z.string().max(64).nullable().optional(),
})
export type AgentPulseFiredFactBody = z.infer<typeof AgentPulseFiredFactBodySchema>

export const AgentPulseFiredPayloadSchema = z.object({
  pulse: AgentPulseFiredFactBodySchema,
})
export type AgentPulseFiredPayload = z.infer<typeof AgentPulseFiredPayloadSchema>

// ---- Bridge API Schemas (`/api/bridge/v1/projects/:projectId/pulses*`) ----------------------------------

export const CreateBridgePulseRequestBaseSchema = z.object({
  fireAt: z.string().datetime({ offset: true }).optional(),
  cron: z.string().trim().min(1).max(AGENT_PULSE_DEFAULTS.MAX_CRON_LENGTH).optional(),
  scheduleKind: AgentPulseBridgeScheduleKindSchema.optional(),
  timeOfDay: AgentPulseTimeOfDaySchema.optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  timezone: z.string().trim().min(1).max(64).default(AGENT_PULSE_DEFAULTS.DEFAULT_TIMEZONE),
  note: z.string().trim().min(1).max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH),
  facts: AgentPulseFactsSchema.optional(),
  wakeupPolicy: AgentPulseWakeupPolicySchema.default('when_idle'),
  overrideQuietHours: z.boolean().default(false),
  maxFires: z.number().int().min(1).max(365).optional(),
  targetRole: z.string().trim().regex(AGENT_PULSE_ROLE_RE).default('frontdesk'),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export function validateBridgePulseScheduleInput(
  val: z.infer<typeof CreateBridgePulseRequestBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  const hasFireAt = Boolean(val.fireAt)
  const hasRecurring = Boolean(val.cron || val.timeOfDay || val.dayOfWeek !== undefined)
  if (hasFireAt && hasRecurring) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['fireAt'],
      message: 'Provide either one-shot fireAt OR recurring schedule (cron / timeOfDay / dayOfWeek), not both',
    })
    return
  }
  if (!hasFireAt && !hasRecurring) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['fireAt'],
      message: 'Either fireAt (once) or recurring schedule (cron / timeOfDay) is required',
    })
    return
  }
  const kind =
    val.scheduleKind ??
    (hasFireAt
      ? 'once'
      : val.cron
        ? 'cron_5field'
        : val.dayOfWeek !== undefined
          ? 'weekly'
          : 'daily')
  if (kind === 'once' && !hasFireAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['fireAt'], message: 'fireAt is required for scheduleKind="once"' })
  }
  if (kind === 'daily' && !val.timeOfDay) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['timeOfDay'], message: 'timeOfDay (HH:MM) is required for scheduleKind="daily"' })
  }
  if (kind === 'weekly' && (!val.timeOfDay || val.dayOfWeek === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dayOfWeek'], message: 'timeOfDay and dayOfWeek (0..6) are required for scheduleKind="weekly"' })
  }
  if (kind === 'cron_5field' && !val.cron) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cron'], message: 'cron is required for scheduleKind="cron_5field"' })
  }
}

export const CreateBridgePulseRequestSchema = CreateBridgePulseRequestBaseSchema.superRefine(
  validateBridgePulseScheduleInput,
)
export type CreateBridgePulseRequest = z.input<typeof CreateBridgePulseRequestSchema>

export const BridgePulseLimitsSchema = z.object({
  activeAgentSelfCount: z.number().int().nonnegative(),
  maxActiveAgentSelf: z.number().int().nonnegative(),
  proactiveFiresLast24h: z.number().int().nonnegative(),
  maxProactiveFiresPer24h: z.number().int().nonnegative(),
})
export type BridgePulseLimits = z.infer<typeof BridgePulseLimitsSchema>

export const CreateBridgePulseResponseSchema = z.object({
  ok: z.literal(true),
  pulse: AgentPulseRecordSchema,
  deduplicated: z.boolean(),
  effectiveNextFireAt: z.string().datetime().nullable(),
  deferredByQuietHours: z.boolean(),
})
export type CreateBridgePulseResponse = z.infer<typeof CreateBridgePulseResponseSchema>

export const ListBridgePulsesResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1),
  pulses: z.array(AgentPulseRecordSchema),
  limits: BridgePulseLimitsSchema,
})
export type ListBridgePulsesResponse = z.infer<typeof ListBridgePulsesResponseSchema>

export const GetBridgePulseResponseSchema = z.object({
  ok: z.literal(true),
  pulse: AgentPulseRecordSchema,
})
export type GetBridgePulseResponse = z.infer<typeof GetBridgePulseResponseSchema>

export const CancelBridgePulseResponseSchema = z.object({
  ok: z.literal(true),
  pulse: AgentPulseRecordSchema,
  changed: z.boolean(),
})
export type CancelBridgePulseResponse = z.infer<typeof CancelBridgePulseResponseSchema>

// ---- Operator Control Plane Pulse Schemas (`/api/operator/v1/pulses*`) ----------------------------------

export const OperatorPulseGateDecisionSchema = z.object({
  action: z.enum(['emit', 'defer_quiet', 'defer_quota', 'skip']),
  effectiveWakeupPolicy: AgentPulseWakeupPolicySchema.nullable(),
  deferReason: AgentPulseDeferReasonSchema.nullable(),
  deferUntil: z.string().datetime().nullable(),
  notes: z.array(z.string()).default([]),
})
export type OperatorPulseGateDecision = z.infer<typeof OperatorPulseGateDecisionSchema>

export const OperatorTriggerPulseRequestSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    cueKind: AgentPulseCueKindSchema,
    note: z.string().trim().min(1).max(AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH),
    facts: AgentPulseFactsSchema.optional(),
    wakeupPolicy: AgentPulseWakeupPolicySchema.default('when_idle'),
    overrideQuietHours: z.boolean().default(false),
    dryRun: z.boolean().default(false),
    bypassCooldown: z.boolean().default(false),
    targetRole: z.string().trim().regex(AGENT_PULSE_ROLE_RE).default('frontdesk'),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:@/-]{1,128}$/)
      .optional(),
  })
  .strict()
export type OperatorTriggerPulseRequest = z.input<typeof OperatorTriggerPulseRequestSchema>

export const OperatorPatchPulseRequestSchema = z
  .object({
    action: z.enum(['pause', 'resume', 'cancel']),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:@/-]{1,128}$/)
      .optional(),
  })
  .strict()
export type OperatorPatchPulseRequest = z.input<typeof OperatorPatchPulseRequestSchema>
