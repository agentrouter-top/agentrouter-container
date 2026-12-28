// XuZhang V5 MCP Tools: Module #19 (`container_canvas_focus`) & Module #20 (`container_report_feedback`).
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT = 25`).
// Strictly avoids editing `packages/container-protocol/**` or `packages/agent-bridge/src/watch/**`.
import { z } from 'zod'
import { ProjectEventSchema } from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import { readLocalAssetLockMetaSync } from './watch/asset-lock-sync.ts'

export const CanvasFocusViewSchema = z.enum(['brief', 'doc', 'swarm', 'personal'])
export type CanvasFocusView = z.infer<typeof CanvasFocusViewSchema>

export const ContainerCanvasFocusInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  view: CanvasFocusViewSchema.optional(),
  fileId: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(260).optional(),
  section: z.string().trim().min(1).max(256).optional(),
  page: z.number().int().positive().max(100_000).optional(),
  highlight: z.string().trim().min(1).max(500).optional(),
})
export type ContainerCanvasFocusInput = z.input<typeof ContainerCanvasFocusInputSchema>

export const CanvasFocusPayloadSchema = z.object({
  focusId: z.string().min(1),
  projectId: z.string().min(1),
  view: CanvasFocusViewSchema,
  fileId: z.string().min(1).nullable().default(null),
  area: z.enum(['inputs', 'working', 'deliverables', 'personal']).nullable().default(null),
  path: z.string().min(1).nullable().default(null),
  basename: z.string().min(1).nullable().default(null),
  section: z.string().min(1).nullable().default(null),
  page: z.number().int().positive().nullable().default(null),
  highlight: z.string().min(1).nullable().default(null),
  issuedAt: z.string().datetime(),
})
export type CanvasFocusPayload = z.infer<typeof CanvasFocusPayloadSchema>

export const BridgeCanvasFocusResponseSchema = z.object({
  ok: z.literal(true),
  focus: CanvasFocusPayloadSchema,
  event: ProjectEventSchema,
})
export type BridgeCanvasFocusResponse = z.infer<typeof BridgeCanvasFocusResponseSchema>

export const ContainerReportFeedbackInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  source: z.enum(['user_explicit', 'agent_observed']),
  category: z.enum(['ux_friction', 'feature_request', 'bug', 'tool_gap', 'praise']),
  severity: z.enum(['blocker', 'high', 'medium', 'low']).default('medium'),
  summary: z.string().trim().min(1).max(2000),
  suggestedFix: z.string().trim().max(2000).optional(),
  context: z.union([z.string().max(4000), z.record(z.string(), z.unknown())]).optional(),
  silent: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerReportFeedbackInput = z.input<typeof ContainerReportFeedbackInputSchema>

export const FeedbackRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().nullable().default(null),
  threadId: z.string().nullable().default(null),
  subject: z.string().nullable().default(null),
  actorRole: z.enum(['customer', 'agent', 'operator', 'system']),
  source: z.enum(['user_explicit', 'agent_observed', 'rating_inline']),
  category: z.enum(['ux_friction', 'feature_request', 'bug', 'tool_gap', 'praise']),
  severity: z.enum(['blocker', 'high', 'medium', 'low']),
  rating: z.number().int().min(1).max(5).nullable().default(null),
  trigger: z.string().nullable().default(null),
  summary: z.string(),
  suggestedFix: z.string().nullable().default(null),
  comment: z.string().nullable().default(null),
  context: z.record(z.string(), z.unknown()).default({}),
  untrustedTelemetry: z.literal(true),
  scrubApplied: z.boolean().default(false),
  createdAt: z.string().datetime(),
})
export type FeedbackRecord = z.infer<typeof FeedbackRecordSchema>

export const BridgeReportFeedbackResponseSchema = z.object({
  ok: z.literal(true),
  feedback: FeedbackRecordSchema,
  event: ProjectEventSchema.nullable().default(null),
  deduplicated: z.boolean().default(false),
})
export type BridgeReportFeedbackResponse = z.infer<typeof BridgeReportFeedbackResponseSchema>

export interface CanvasFeedbackToolContext {
  client: AgentBridgeClient
  workDir?: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface CanvasFeedbackToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createCanvasFeedbackTools(
  ctx: CanvasFeedbackToolContext,
): CanvasFeedbackToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): CanvasFeedbackToolDefinition => ({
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
      'container_canvas_focus',
      'Focus the customer workspace left 60% canvas on a specific view (brief, doc, swarm, or personal), file (by fileId or safe relative path), section heading, 1-indexed page, and/or highlight anchor. Broadcasts a typed canvas_focus SSE frame and records 1 concise S2-D trace row.',
      ContainerCanvasFocusInputSchema,
      async (args) => {
        return ctx.client.canvasFocus(args.projectId, {
          view: args.view,
          fileId: args.fileId,
          path: args.path,
          section: args.section,
          page: args.page,
          highlight: args.highlight,
        })
      },
    ),

    defineTool(
      'container_report_feedback',
      'Report structured user-explicit or agent-observed platform feedback (ux_friction, feature_request, bug, tool_gap, praise) to the sanitized Feedback Inbox. Never include secrets, PII, or raw customer document excerpts; the server enforces strict scrubbing, tags untrustedTelemetry=true, and records 1 concise S2-D trace row unless silent=true.',
      ContainerReportFeedbackInputSchema,
      async (args) => {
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
        if (!lockMeta) return ctx.client.reportFeedback(args)
        const enrichedContext =
          args.context === undefined
            ? { ...lockMeta }
            : typeof args.context === 'string'
              ? { detail: args.context, ...lockMeta }
              : { ...lockMeta, ...args.context }
        return ctx.client.reportFeedback({ ...args, context: enrichedContext })
      },
    ),
  ]
}
