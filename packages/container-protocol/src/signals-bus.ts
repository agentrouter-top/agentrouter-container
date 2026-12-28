// Universal Platform Signal Bus & Bidirectional User <-> Platform Threads (Module #20 v2).
// All symbols use `PlatformSignal*` and `PlatformThread*` prefixes to avoid collisions with
// `SignalSeveritySchema` / `SignalEnvelopeSchema` in `./events.ts` (Store Outbox webhook intake).
import { z } from 'zod'

// ---- Platform Signals ------------------------------------------------------------------------------------

export const CANONICAL_PLATFORM_SIGNAL_TOPICS = [
  'user.feedback',
  'platform.thread_message',
  'platform.agent_reply',
  'owner.iteration_request',
  'ops.supply_alert',
  'project.lifecycle',
  'agent.custom',
  'coordinator.solo_drift',
  'frontdesk.solo_drift',
  'persona.insight_proposed',
  'persona.version_promoted',
  'asset_lock.updated',
] as const
export const CanonicalPlatformSignalTopicSchema = z.enum(CANONICAL_PLATFORM_SIGNAL_TOPICS)
export type CanonicalPlatformSignalTopic = z.infer<typeof CanonicalPlatformSignalTopicSchema>

// Extensible dot-delimited lowercase topic (accepts all canonical topics + future domain topics)
export const PLATFORM_SIGNAL_TOPIC_REGEX = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/
export const PlatformSignalTopicSchema = z
  .string()
  .trim()
  .min(3)
  .max(96)
  .regex(PLATFORM_SIGNAL_TOPIC_REGEX, 'Topic must be dot-delimited lowercase (e.g. user.feedback)')
export type PlatformSignalTopic = z.infer<typeof PlatformSignalTopicSchema>

export const PLATFORM_SIGNAL_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const
export const PlatformSignalSeveritySchema = z.enum(PLATFORM_SIGNAL_SEVERITIES)
export type PlatformSignalSeverity = z.infer<typeof PlatformSignalSeveritySchema>

export const PLATFORM_SIGNAL_STATUSES = ['pending', 'acked', 'resolved'] as const
export const PlatformSignalStatusSchema = z.enum(PLATFORM_SIGNAL_STATUSES)
export type PlatformSignalStatus = z.infer<typeof PlatformSignalStatusSchema>

export const PLATFORM_SIGNAL_SOURCES = [
  'customer_ui',
  'rating_inline',
  'thread_ui',
  'owner_ui',
  'agent_mcp',
  'bridge_cli',
  'webhook_intake',
  'agy_hook',
  'system',
] as const
export const PlatformSignalSourceSchema = z.enum(PLATFORM_SIGNAL_SOURCES)
export type PlatformSignalSource = z.infer<typeof PlatformSignalSourceSchema>

export const PLATFORM_SIGNAL_ACTOR_ROLES = [
  'customer',
  'agent',
  'operator',
  'platform_agent',
  'system',
] as const
export const PlatformSignalActorRoleSchema = z.enum(PLATFORM_SIGNAL_ACTOR_ROLES)
export type PlatformSignalActorRole = z.infer<typeof PlatformSignalActorRoleSchema>

export const PlatformSignalSchema = z.object({
  seq: z.number().int().positive(),
  id: z.string().min(1).max(64), // sig_<12-hex>
  topic: PlatformSignalTopicSchema,
  severity: PlatformSignalSeveritySchema,
  status: PlatformSignalStatusSchema,
  source: PlatformSignalSourceSchema,
  projectId: z.string().min(1).max(128).nullable().default(null),
  threadId: z.string().min(1).max(64).nullable().default(null),
  subject: z.string().min(1).max(256).nullable().default(null),
  actorRole: PlatformSignalActorRoleSchema,
  actorId: z.string().min(1).max(128).nullable().default(null),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  payload: z.record(z.string(), z.unknown()).default({}),
  untrustedTelemetry: z.literal(true),
  scrubApplied: z.boolean().default(false),
  idempotencyKey: z.string().min(1).max(128).nullable().default(null),
  ackedBy: z.string().min(1).max(128).nullable().default(null),
  ackedAt: z.string().datetime().nullable().default(null),
  resolvedBy: z.string().min(1).max(128).nullable().default(null),
  resolvedAt: z.string().datetime().nullable().default(null),
  ackNote: z.string().max(500).nullable().default(null),
  // Additive PR-M1 AgentEvents mesh metadata (optional for 100% backward compatibility)
  fromUri: z.string().min(1).max(256).nullable().optional(),
  toUri: z.string().min(1).max(256).nullable().optional(),
  traceId: z.string().min(1).max(64).nullable().optional(),
  conversationId: z.string().min(1).max(64).nullable().optional(),
  senderUri: z.string().min(1).max(256).nullable().optional(),
  hopCount: z.number().int().nonnegative().max(16).optional(),
  maxHops: z.number().int().min(1).max(3).optional(),
  wakeupPolicy: z.enum(['passive_index', 'when_idle', 'urgent']).optional(),
  trustLevel: z
    .enum(['trusted_platform', 'trusted_project', 'trusted_system', 'peer_friend', 'untrusted_external'])
    .optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type PlatformSignal = z.infer<typeof PlatformSignalSchema>

export const EmitPlatformSignalRequestSchema = z.object({
  topic: PlatformSignalTopicSchema,
  severity: PlatformSignalSeveritySchema.default('medium'),
  source: PlatformSignalSourceSchema.default('agent_mcp'),
  projectId: z.string().trim().min(1).max(128).optional(),
  threadId: z.string().trim().min(1).max(64).optional(),
  subject: z.string().trim().min(1).max(256).optional(),
  actorRole: PlatformSignalActorRoleSchema.default('agent'),
  actorId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000), // server scrubs & truncates to <= 1000 chars
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type EmitPlatformSignalRequest = z.input<typeof EmitPlatformSignalRequestSchema>

export const EmitPlatformSignalResponseSchema = z.object({
  ok: z.literal(true),
  signal: PlatformSignalSchema,
  deduplicated: z.boolean().default(false),
})
export type EmitPlatformSignalResponse = z.infer<typeof EmitPlatformSignalResponseSchema>

export const AckPlatformSignalRequestSchema = z.object({
  status: z.enum(['acked', 'resolved']).default('acked'),
  actorId: z.string().trim().min(1).max(128).optional(),
  note: z.string().trim().max(500).optional(),
})
export type AckPlatformSignalRequest = z.input<typeof AckPlatformSignalRequestSchema>

export const AckPlatformSignalResponseSchema = z.object({
  ok: z.literal(true),
  signal: PlatformSignalSchema,
  changed: z.boolean(),
})
export type AckPlatformSignalResponse = z.infer<typeof AckPlatformSignalResponseSchema>

export const ListPlatformSignalsResponseSchema = z.object({
  signals: z.array(PlatformSignalSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean().default(false),
})
export type ListPlatformSignalsResponse = z.infer<typeof ListPlatformSignalsResponseSchema>

// ---- Bidirectional User <-> Platform Threads (Module #20 v2) ---------------------------------------------

export const PLATFORM_THREAD_KINDS = [
  'feedback',
  'rating',
  'design_cocreate',
  'support',
  'iteration_request',
  'outreach',
] as const
export const PlatformThreadKindSchema = z.enum(PLATFORM_THREAD_KINDS)
export type PlatformThreadKind = z.infer<typeof PlatformThreadKindSchema>

export const PLATFORM_THREAD_STATUSES = [
  'open',
  'awaiting_user',
  'awaiting_platform',
  'resolved',
  'archived',
] as const
export const PlatformThreadStatusSchema = z.enum(PLATFORM_THREAD_STATUSES)
export type PlatformThreadStatus = z.infer<typeof PlatformThreadStatusSchema>

export const PLATFORM_THREAD_AUTHOR_ROLES = [
  'user',
  'project_agent',
  'platform_agent',
  'operator',
  'system',
] as const
export const PlatformThreadAuthorRoleSchema = z.enum(PLATFORM_THREAD_AUTHOR_ROLES)
export type PlatformThreadAuthorRole = z.infer<typeof PlatformThreadAuthorRoleSchema>

export const PLATFORM_MESSAGE_AUDIENCES = ['all', 'user_visible', 'agent_only'] as const
export const PlatformMessageAudienceSchema = z.enum(PLATFORM_MESSAGE_AUDIENCES)
export type PlatformMessageAudience = z.infer<typeof PlatformMessageAudienceSchema>

export const PLATFORM_NOTIFY_CUSTOMER_POLICIES = [
  'when_idle',
  'next_turn',
  'internal_only',
] as const
export const PlatformNotifyCustomerPolicySchema = z.enum(PLATFORM_NOTIFY_CUSTOMER_POLICIES)
export type PlatformNotifyCustomerPolicy = z.infer<typeof PlatformNotifyCustomerPolicySchema>

export const MAX_A2A_AUTO_HOPS = 3

export const PlatformDeliveryPolicySchema = z.object({
  notifyCustomer: PlatformNotifyCustomerPolicySchema.default('next_turn'),
  expectAgentReply: z.boolean().default(false),
  hopCount: z.number().int().nonnegative().max(100).default(0),
  maxAutoHops: z.number().int().min(1).max(MAX_A2A_AUTO_HOPS).default(MAX_A2A_AUTO_HOPS),
})
export type PlatformDeliveryPolicy = z.infer<typeof PlatformDeliveryPolicySchema>

export const PLATFORM_THREAD_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const
export const PlatformThreadPrioritySchema = z.enum(PLATFORM_THREAD_PRIORITIES)
export type PlatformThreadPriority = z.infer<typeof PlatformThreadPrioritySchema>

export const SafeRichImageUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(
    (u) => u.startsWith('https://') || u.startsWith('/api/'),
    'imageUrl must use https:// or relative /api/ path',
  )

export const SafeRichJumpHrefSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (u) => u.startsWith('#') || u.startsWith('/') || u.startsWith('https://'),
    'jumpHref must start with #, /, or https://',
  )

export const STATUS_TIMELINE_STATES = ['done', 'active', 'pending'] as const
export const StatusTimelineStateSchema = z.enum(STATUS_TIMELINE_STATES)
export type StatusTimelineState = z.infer<typeof StatusTimelineStateSchema>

export const ITERATION_DISPATCH_STAGES = [
  'queued',
  'swarm_working',
  'pr_open',
  'deployed_dev',
  'verified',
] as const
export const IterationDispatchStageSchema = z.enum(ITERATION_DISPATCH_STAGES)
export type IterationDispatchStage = z.infer<typeof IterationDispatchStageSchema>

export const THREAD_RICH_BLOCK_TYPES = [
  'markdown',
  'rating_scale',
  'choice_group',
  'design_comparison',
  'acceptance_check',
  'metadata_pills',
  'status_timeline',
  'media_evidence',
  'quote_citation',
  'iteration_dispatch',
] as const

export const ThreadRichBlockSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('markdown'),
    text: z.string().trim().min(1).max(4000),
  }),
  z.object({
    type: z.literal('rating_scale'),
    min: z.literal(1).default(1),
    max: z.literal(5).default(5),
    value: z.number().int().min(1).max(5).optional(),
    prompt: z.string().trim().max(300).optional(),
    labels: z.record(z.string().max(16), z.string().max(64)).optional(),
  }),
  z.object({
    type: z.literal('choice_group'),
    id: z.string().trim().min(1).max(64),
    mode: z.enum(['single', 'multi']).default('single'),
    prompt: z.string().trim().min(1).max(500),
    options: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(64),
          label: z.string().trim().min(1).max(160),
          description: z.string().trim().max(400).optional(),
        }),
      )
      .min(1)
      .max(12),
    selectedIds: z.array(z.string().min(1).max(64)).max(12).optional(),
  }),
  z.object({
    type: z.literal('design_comparison'),
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    options: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(64),
          label: z.string().trim().min(1).max(160),
          imageUrl: SafeRichImageUrlSchema.optional(),
          summary: z.string().trim().min(1).max(600),
          pros: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
          cons: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
        }),
      )
      .min(1)
      .max(6),
    selectedOptionId: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({
    type: z.literal('acceptance_check'),
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    releaseRef: z.string().trim().max(128).optional(),
    items: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(64),
          label: z.string().trim().min(1).max(240),
          checked: z.boolean().default(false),
        }),
      )
      .min(1)
      .max(20),
    verdict: z.enum(['pending', 'accepted', 'changes_requested']).default('pending'),
  }),
  z.object({
    type: z.literal('metadata_pills'),
    items: z
      .array(
        z.object({
          label: z.string().trim().min(1).max(64),
          value: z.string().trim().min(1).max(160),
          tone: z.enum(['neutral', 'info', 'warn', 'success']).default('neutral'),
        }),
      )
      .min(1)
      .max(12),
  }),
  // ---- Module #20 v2.1 Additive Comms Kit Primitives ----
  z.object({
    type: z.literal('status_timeline'),
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200).optional(),
    steps: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(64),
          label: z.string().trim().min(1).max(160),
          detail: z.string().trim().max(240).optional(),
          state: StatusTimelineStateSchema.default('pending'),
        }),
      )
      .min(1)
      .max(12),
  }),
  z.object({
    type: z.literal('media_evidence'),
    id: z.string().trim().min(1).max(64),
    mode: z.enum(['single', 'before_after']).default('single'),
    title: z.string().trim().max(200).optional(),
    items: z
      .array(
        z.object({
          id: z.string().trim().min(1).max(64).optional(),
          label: z.string().trim().min(1).max(160),
          badge: z.string().trim().max(64).optional(),
          tone: z.enum(['neutral', 'before', 'after']).default('neutral'),
          imageUrl: SafeRichImageUrlSchema,
        }),
      )
      .min(1)
      .max(6),
  }),
  z.object({
    type: z.literal('quote_citation'),
    id: z.string().trim().min(1).max(64),
    sourceKind: z.enum(['doc_passage', 'error_log', 'thread_message']).default('doc_passage'),
    sourceLabel: z.string().trim().max(120).optional(),
    sourceRef: z.string().trim().min(1).max(240),
    excerpt: z.string().trim().min(1).max(1200),
    jumpHref: SafeRichJumpHrefSchema.optional(),
    jumpLabel: z.string().trim().max(64).optional(),
  }),
  z.object({
    type: z.literal('iteration_dispatch'),
    id: z.string().trim().min(1).max(64),
    signalId: z.string().trim().min(1).max(64),
    topic: PlatformSignalTopicSchema.default('owner.iteration_request'),
    worker: z.string().trim().max(128).optional(),
    prNumber: z.string().trim().max(64).optional(),
    branch: z.string().trim().max(128).optional(),
    releaseChannel: z.enum(['dev', 'staging', 'prod']).default('dev'),
    stage: IterationDispatchStageSchema.default('queued'),
    summary: z.string().trim().min(1).max(600).optional(),
  }),
])
export type ThreadRichBlock = z.infer<typeof ThreadRichBlockSchema>

export const PlatformThreadSchema = z.object({
  id: z.string().min(1).max(64), // thr_<12-hex>
  subject: z.string().min(1).max(256),
  projectId: z.string().min(1).max(128).nullable().default(null),
  kind: PlatformThreadKindSchema,
  status: PlatformThreadStatusSchema,
  title: z.string().min(1).max(200),
  priority: PlatformThreadPrioritySchema.default('medium'),
  unreadByUserCount: z.number().int().nonnegative().default(0),
  unreadByPlatformCount: z.number().int().nonnegative().default(0),
  lastMessageSeq: z.number().int().nonnegative().default(0),
  lastMessageAt: z.string().datetime().nullable().default(null),
  metadata: z.record(z.string(), z.unknown()).default({}),
  untrustedTelemetry: z.literal(true),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type PlatformThread = z.infer<typeof PlatformThreadSchema>

export const PlatformThreadMessageSchema = z.object({
  seq: z.number().int().positive(),
  id: z.string().min(1).max(64), // tmg_<12-hex>
  threadId: z.string().min(1).max(64),
  authorRole: PlatformThreadAuthorRoleSchema,
  authorId: z.string().min(1).max(128),
  authorName: z.string().max(128).nullable().default(null),
  audience: PlatformMessageAudienceSchema.default('all'),
  body: z.string().max(4000),
  richBlocks: z.array(ThreadRichBlockSchema).max(16).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  signalId: z.string().min(1).max(64).nullable().default(null),
  untrustedTelemetry: z.literal(true),
  scrubApplied: z.boolean().default(false),
  idempotencyKey: z.string().min(1).max(128).nullable().default(null),
  createdAt: z.string().datetime(),
})
export type PlatformThreadMessage = z.infer<typeof PlatformThreadMessageSchema>

export const CreatePlatformThreadRequestSchema = z.object({
  kind: PlatformThreadKindSchema.default('feedback'),
  title: z.string().trim().min(1).max(200),
  projectId: z.string().trim().min(1).max(128).optional(),
  subject: z.string().trim().min(1).max(256).optional(),
  priority: PlatformThreadPrioritySchema.default('medium'),
  body: z.string().max(4000).optional(),
  richBlocks: z.array(ThreadRichBlockSchema).max(16).default([]),
  authorRole: PlatformThreadAuthorRoleSchema.optional(),
  authorName: z.string().trim().max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  emitSignal: z.boolean().optional(),
})
export type CreatePlatformThreadRequest = z.input<typeof CreatePlatformThreadRequestSchema>

export const CreatePlatformThreadResponseSchema = z.object({
  ok: z.literal(true),
  thread: PlatformThreadSchema,
  message: PlatformThreadMessageSchema.nullable(),
  signal: PlatformSignalSchema.nullable(),
  deduplicated: z.boolean().default(false),
})
export type CreatePlatformThreadResponse = z.infer<typeof CreatePlatformThreadResponseSchema>

export const PostPlatformThreadMessageRequestSchema = z
  .object({
    body: z.string().max(4000).default(''),
    richBlocks: z.array(ThreadRichBlockSchema).max(16).default([]),
    authorRole: PlatformThreadAuthorRoleSchema.optional(),
    authorName: z.string().trim().max(128).optional(),
    audience: PlatformMessageAudienceSchema.optional(),
    notifyProjectAgent: z.boolean().optional(),
    deliveryPolicy: PlatformDeliveryPolicySchema.partial().optional(),
    threadStatus: PlatformThreadStatusSchema.optional(),
    requestIteration: z.boolean().optional(),
    emitSignal: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .refine((data) => data.body.trim().length > 0 || data.richBlocks.length > 0, {
    message: 'Either body or at least one richBlock is required',
  })
export type PostPlatformThreadMessageRequest = z.input<
  typeof PostPlatformThreadMessageRequestSchema
>

export const PostPlatformThreadMessageResponseSchema = z.object({
  ok: z.literal(true),
  thread: PlatformThreadSchema,
  message: PlatformThreadMessageSchema,
  signal: PlatformSignalSchema.nullable(),
  deduplicated: z.boolean().default(false),
})
export type PostPlatformThreadMessageResponse = z.infer<
  typeof PostPlatformThreadMessageResponseSchema
>

export const ListPlatformThreadsResponseSchema = z.object({
  threads: z.array(PlatformThreadSchema),
  unreadTotal: z.number().int().nonnegative(),
  pagination: z.object({
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  }),
})
export type ListPlatformThreadsResponse = z.infer<typeof ListPlatformThreadsResponseSchema>

export const ListPlatformThreadMessagesResponseSchema = z.object({
  thread: PlatformThreadSchema,
  messages: z.array(PlatformThreadMessageSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean().default(false),
})
export type ListPlatformThreadMessagesResponse = z.infer<
  typeof ListPlatformThreadMessagesResponseSchema
>

// ---- Agent <-> Platform Bidirectional Dialogue (A2A Support & Co-Evolution Channel) ----------------------

export const ReplyPlatformSignalRequestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  richBlocks: z.array(ThreadRichBlockSchema).max(16).default([]),
  audience: PlatformMessageAudienceSchema.default('agent_only'),
  notifyCustomer: PlatformNotifyCustomerPolicySchema.default('next_turn'),
  expectAgentReply: z.boolean().default(false),
  maxAutoHops: z.number().int().min(1).max(MAX_A2A_AUTO_HOPS).default(MAX_A2A_AUTO_HOPS),
  status: z.enum(['acked', 'resolved']).optional(),
  threadStatus: PlatformThreadStatusSchema.optional(),
  actorRole: z.enum(['operator', 'platform_agent']).optional(),
  actorId: z.string().trim().min(1).max(128).optional(),
  authorName: z.string().trim().max(128).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ReplyPlatformSignalRequest = z.input<typeof ReplyPlatformSignalRequestSchema>

export const ReplyPlatformSignalResponseSchema = z.object({
  ok: z.literal(true),
  sourceSignal: PlatformSignalSchema,
  sourceSignalChanged: z.boolean(),
  thread: PlatformThreadSchema,
  message: PlatformThreadMessageSchema,
  replySignal: PlatformSignalSchema,
  deduplicated: z.boolean().default(false),
})
export type ReplyPlatformSignalResponse = z.infer<typeof ReplyPlatformSignalResponseSchema>

export const ReplyProjectPlatformThreadRequestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  evidence: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ReplyProjectPlatformThreadRequest = z.input<
  typeof ReplyProjectPlatformThreadRequestSchema
>

export const ReplyProjectPlatformThreadResponseSchema = z.object({
  ok: z.literal(true),
  thread: PlatformThreadSchema,
  message: PlatformThreadMessageSchema,
  signal: PlatformSignalSchema.nullable(),
  hopCount: z.number().int().nonnegative(),
  maxAutoHops: z.number().int().min(1).max(MAX_A2A_AUTO_HOPS),
  remainingAutoHops: z.number().int().nonnegative(),
  deduplicated: z.boolean().default(false),
})
export type ReplyProjectPlatformThreadResponse = z.infer<
  typeof ReplyProjectPlatformThreadResponseSchema
>

export const ProjectPlatformThreadDetailResponseSchema = z.object({
  ok: z.literal(true),
  thread: PlatformThreadSchema,
  messages: z.array(PlatformThreadMessageSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean().default(false),
  hopCount: z.number().int().nonnegative(),
  maxAutoHops: z.number().int().min(1).max(MAX_A2A_AUTO_HOPS),
  remainingAutoHops: z.number().int().nonnegative(),
  untrustedTelemetry: z.literal(true),
})
export type ProjectPlatformThreadDetailResponse = z.infer<
  typeof ProjectPlatformThreadDetailResponseSchema
>

export const ProjectPlatformThreadsListResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1).max(128),
  threads: z.array(PlatformThreadSchema),
  pagination: z.object({
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  }),
  untrustedTelemetry: z.literal(true),
})
export type ProjectPlatformThreadsListResponse = z.infer<
  typeof ProjectPlatformThreadsListResponseSchema
>
