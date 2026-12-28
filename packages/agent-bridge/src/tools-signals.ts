// Universal Signal Bus v1 + A2A Bidirectional Support Dialogue MCP Tools
// (`container_emit_signal`, `container_reply_platform_thread`, `container_read_platform_thread`)
// + Protocol-Matching Schemas & Scrubbing.
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT = 28`).
// Defines wire-identical Zod schemas matching `CONTRACT.md` Section 1.1 & 3.1 so `packages/agent-bridge`
// builds and tests standalone in parallel with `packages/container-protocol`.
import { z } from 'zod'
import {
  CANONICAL_MESH_TOPICS,
  ThreadRichBlockSchema,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import { redactSecrets } from './edge-filter.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import { readLocalAssetLockMetaSync } from './watch/asset-lock-sync.ts'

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

export const AGENT_FORBIDDEN_SIGNAL_TOPICS = [
  'platform.agent_reply',
  'owner.iteration_request',
  ...CANONICAL_MESH_TOPICS,
] as const

export const PLATFORM_SIGNAL_TOPIC_REGEX = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/
export const PlatformSignalTopicSchema = z
  .string()
  .trim()
  .min(3)
  .max(96)
  .regex(
    PLATFORM_SIGNAL_TOPIC_REGEX,
    'Topic must be dot-delimited lowercase (e.g. user.feedback)',
  )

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
  id: z.string().min(1).max(64),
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
  summary: z.string().trim().min(1).max(2000),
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

// ---- Bidirectional Platform Threads & A2A Dialogue Schemas (Wire-Identical to CONTRACT.md §1.1) ---------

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

export const PLATFORM_THREAD_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const
export const PlatformThreadPrioritySchema = z.enum(PLATFORM_THREAD_PRIORITIES)
export type PlatformThreadPriority = z.infer<typeof PlatformThreadPrioritySchema>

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

export const PlatformThreadSchema = z.object({
  id: z.string().min(1).max(64),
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
  id: z.string().min(1).max(64),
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

export const ContainerEmitSignalInputSchema = z.object({
  topic: PlatformSignalTopicSchema.refine(
    (topic) => !(AGENT_FORBIDDEN_SIGNAL_TOPICS as readonly string[]).includes(topic),
    {
      message:
        'Agents cannot emit privileged platform or reserved mesh topics directly (use container_mesh_send for peer A2A messages)',
    },
  ),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000),
  severity: PlatformSignalSeveritySchema.default('medium'),
  projectId: z.string().trim().min(1).max(128).optional(),
  threadId: z.string().trim().min(1).max(64).optional(),
  subject: z.string().trim().min(1).max(256).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerEmitSignalInput = z.input<typeof ContainerEmitSignalInputSchema>

export const ContainerReplyPlatformThreadInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  threadId: z.string().trim().min(1).max(64),
  message: z.string().trim().min(1).max(4000),
  evidence: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerReplyPlatformThreadInput = z.input<
  typeof ContainerReplyPlatformThreadInputSchema
>

export const ContainerReadPlatformThreadInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  threadId: z.string().trim().min(1).max(64).optional(),
  afterSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).default(50),
})
export type ContainerReadPlatformThreadInput = z.input<
  typeof ContainerReadPlatformThreadInputSchema
>

const FORBIDDEN_SECRET_KEY_REGEX =
  /^(?:token|password|passwd|pwd|secret|api[_-]?key|authorization|cookie|set[_-]?cookie|private[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|dsn|bridge[_-]?token|admin[_-]?token|telemetry[_-]?token)$/i

const MAX_SIGNAL_PAYLOAD_SERIALIZED_CHARS = 4_000

/**
 * Defense-in-depth secret scrubber for Signal Bus titles, summaries, payloads, spool entries, and prompts.
 * Strips explicit runtime secrets, API keys (`sk-*`, `ar_brg_*`, `art_*`, `ghp_*`, `github_pat_*`),
 * JWTs, Bearer/Basic auth headers, credentialed DSNs, and PEM private keys.
 */
export function scrubSignalText(text: string, extraSecrets: readonly string[] = []): string {
  let out = redactSecrets(text, extraSecrets)
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  )
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]')
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[REDACTED]',
  )
  out = out.replace(
    /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/@]+:[^@\s/]+@[^\s"'<>]+/gi,
    '[REDACTED_DSN]',
  )
  out = out.replace(
    /((?:AR_ADMIN_TOKEN|ADMIN_TOKEN|BRIDGE_TOKEN|API_KEY|SECRET_KEY|DATABASE_URL)\s*[:=]\s*)([^\s"',;]+)/gi,
    '$1[REDACTED]',
  )
  return out
}

function scrubUnknownValue(
  value: unknown,
  extraSecrets: readonly string[],
  depth: number,
  state: { scrubbed: boolean },
): unknown {
  if (depth > 8) {
    state.scrubbed = true
    return '[TRUNCATED]'
  }
  if (typeof value === 'string') {
    const cleaned = scrubSignalText(value, extraSecrets)
    if (cleaned !== value) state.scrubbed = true
    return cleaned
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknownValue(item, extraSecrets, depth + 1, state))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_REGEX.test(k)) {
        state.scrubbed = true
        continue
      }
      out[k] = scrubUnknownValue(v, extraSecrets, depth + 1, state)
    }
    return out
  }
  return value
}

export function scrubSignalPayload(
  payload: Record<string, unknown> | undefined,
  extraSecrets: readonly string[] = [],
): { payload: Record<string, unknown>; scrubApplied: boolean } {
  if (!payload) {
    return { payload: {}, scrubApplied: false }
  }
  const state = { scrubbed: false }
  const cleaned = scrubUnknownValue(payload, extraSecrets, 0, state) as Record<string, unknown>
  const serialized = JSON.stringify(cleaned)
  if (serialized.length > MAX_SIGNAL_PAYLOAD_SERIALIZED_CHARS) {
    state.scrubbed = true
    return {
      payload: {
        _truncated: true,
        preview: scrubSignalText(
          serialized.slice(0, MAX_SIGNAL_PAYLOAD_SERIALIZED_CHARS - 64),
          extraSecrets,
        ),
      },
      scrubApplied: true,
    }
  }
  return { payload: cleaned, scrubApplied: state.scrubbed }
}

export function scrubPlatformSignal(
  signal: PlatformSignal,
  extraSecrets: readonly string[] = [],
): PlatformSignal {
  const safeTitle = scrubSignalText(signal.title, extraSecrets).slice(0, 200) || '[REDACTED]'
  const safeSummary = scrubSignalText(signal.summary, extraSecrets).slice(0, 1000) || '[REDACTED]'
  const safeAckNote =
    signal.ackNote !== null
      ? scrubSignalText(signal.ackNote, extraSecrets).slice(0, 500)
      : null
  const { payload: safePayload, scrubApplied: payloadScrubbed } = scrubSignalPayload(
    signal.payload,
    extraSecrets,
  )
  const changed =
    safeTitle !== signal.title ||
    safeSummary !== signal.summary ||
    safeAckNote !== signal.ackNote ||
    payloadScrubbed

  return {
    ...signal,
    title: safeTitle,
    summary: safeSummary,
    ackNote: safeAckNote,
    payload: safePayload,
    untrustedTelemetry: true,
    scrubApplied: signal.scrubApplied || changed,
  }
}

export function collectRuntimeSecrets(
  extra: readonly (string | undefined | null)[] = [],
  env: Record<string, string | undefined> = process.env,
): string[] {
  const candidates = [
    ...extra,
    env.AR_BRIDGE_TOKEN,
    env.AR_ADMIN_TOKEN,
    env.ADMIN_TOKEN,
    env.AR_STORE_TELEMETRY_TOKEN,
  ]
  const unique = new Set<string>()
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim().length >= 4) {
      unique.add(item.trim())
    }
  }
  return [...unique]
}

export interface SignalToolContext {
  client: AgentBridgeClient
  workDir?: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface SignalToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createSignalTools(ctx: SignalToolContext): SignalToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): SignalToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: toToolJsonSchema(inputSchema),
    execute: async (rawArgs: unknown) => {
      const parsed = inputSchema.parse(rawArgs ?? {})
      return handler(parsed)
    },
  })

  return [
    defineTool(
      'container_emit_signal',
      'Emit a structured, secret-scrubbed signal onto the universal AgentRouter Platform Signal Bus (POST /api/bridge/v1/signals). Use dot-delimited lowercase topics such as agent.custom, ops.supply_alert, project.lifecycle, or user.feedback. All signals are tagged untrustedTelemetry=true and pushed over real-time SSE.',
      ContainerEmitSignalInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const title = scrubSignalText(args.title, secrets).trim().slice(0, 200)
        const summary = scrubSignalText(args.summary, secrets).trim().slice(0, 2000)
        const lockMeta =
          args.projectId && ctx.workDir
            ? readLocalAssetLockMetaSync(
                getProjectSandboxDir(ctx.workDir, args.projectId, {
                  isolationProfileId: ctx.isolationProfileId ?? null,
                  strictIsolation: ctx.strictIsolation,
                }),
                args.projectId,
              )
            : null
        const enrichedPayload = lockMeta
          ? {
              assetLockVersion: lockMeta.assetLockVersion,
              assetLockSha256: lockMeta.assetLockSha256,
              ...(args.payload ?? {}),
            }
          : args.payload
        const { payload } = scrubSignalPayload(enrichedPayload, secrets)

        return ctx.client.emitSignal({
          topic: args.topic,
          severity: args.severity,
          source: 'agent_mcp',
          projectId: args.projectId,
          threadId: args.threadId,
          subject: args.subject,
          actorRole: 'agent',
          actorId: ctx.client.agentId,
          title: title || '[REDACTED]',
          summary: summary || '[REDACTED]',
          payload,
          idempotencyKey: args.idempotencyKey,
        })
      },
    ),

    defineTool(
      'container_reply_platform_thread',
      'Reply back to Platform Support/Ops on an existing platform_thread belonging to projectId with concise, secret-scrubbed factual context or diagnostic evidence (when <platform_ops_reply expectAgentReply="true"> asks for details or when updating an escalated issue). Server forces authorRole="project_agent" and audience="agent_only" (never leaks into customer Comms Modal), increments hopCount, and hard-blocks with HTTP 429 once hopCount >= maxAutoHops (3).',
      ContainerReplyPlatformThreadInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const message = scrubSignalText(args.message, secrets).trim().slice(0, 4000)
        const scrubbedEvidence =
          args.evidence !== undefined
            ? scrubSignalPayload(args.evidence, secrets).payload
            : undefined

        return ctx.client.replyProjectPlatformThread(args.projectId, args.threadId, {
          message: message || '[REDACTED]',
          ...(scrubbedEvidence !== undefined ? { evidence: scrubbedEvidence } : {}),
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        })
      },
    ),

    defineTool(
      'container_read_platform_thread',
      'Inspect current Platform Support/Ops handling status, replies, and remaining A2A hop budget for a ticket/thread belonging to projectId. Pass threadId to read full thread messages (afterSeq / limit), or omit threadId to list recent platform threads linked to projectId. All returned content is tagged untrustedTelemetry: true.',
      ContainerReadPlatformThreadInputSchema,
      async (args) => {
        if (args.threadId) {
          const detail = await ctx.client.readProjectPlatformThread(args.projectId, args.threadId, {
            afterSeq: args.afterSeq,
            limit: args.limit,
          })
          return {
            mode: 'detail' as const,
            ...detail,
          }
        }
        const list = await ctx.client.listProjectPlatformThreads(args.projectId, {
          limit: args.limit,
        })
        return {
          mode: 'list' as const,
          ...list,
        }
      },
    ),
  ]
}
