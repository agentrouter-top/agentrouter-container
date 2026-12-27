// Agent-to-Agent Event Mesh & Bidirectional External Channel MCP Tools
// (`container_mesh_send`, `container_mesh_list_peers`, `container_reply_external_channel`).
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 31 -> 34`).
import { z } from 'zod'
import {
  EndpointUriSchema,
  ExternalChannelReplyRequestBaseSchema,
  MESH_ENVELOPE_MAX_BYTES,
  MESH_MAX_HOPS_HARD_CAP,
  MeshAttachmentRefSchema,
  PeerMeshTopicSchema,
  PlatformSignalSeveritySchema,
  formatEndpointUri,
  hasExternalChannelReplyContent,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import {
  collectRuntimeSecrets,
  scrubSignalPayload,
  scrubSignalText,
} from './tools-signals.ts'

const AGENT_ROLE_RE = /^[a-z][a-z0-9_-]{0,47}$/

export const ContainerMeshListPeersInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
})
export type ContainerMeshListPeersInput = z.input<typeof ContainerMeshListPeersInputSchema>

export const ContainerMeshSendInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  fromRole: z
    .string()
    .trim()
    .regex(AGENT_ROLE_RE, 'fromRole must be lowercase alphanumeric/underscore/hyphen')
    .default('frontdesk'),
  toUri: EndpointUriSchema,
  topic: PeerMeshTopicSchema.default('agent.mesh_message'),
  severity: PlatformSignalSeveritySchema.default('medium'),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000),
  payload: z.record(z.string(), z.unknown()).optional(),
  attachments: z.array(MeshAttachmentRefSchema).max(32).optional(),
  traceId: z.string().trim().regex(/^trc_[a-f0-9]{12,32}$/).optional(),
  replyToSignalId: z.string().trim().min(1).max(64).optional(),
  threadId: z.string().trim().min(1).max(64).optional(),
  expectReply: z.boolean().default(false),
  maxHops: z.number().int().min(1).max(MESH_MAX_HOPS_HARD_CAP).default(MESH_MAX_HOPS_HARD_CAP),
  wakeupPolicy: z.enum(['passive_index', 'when_idle']).default('when_idle'),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerMeshSendInput = z.input<typeof ContainerMeshSendInputSchema>

export const ContainerReplyExternalChannelInputSchema = ExternalChannelReplyRequestBaseSchema.extend({
  endpointId: z.string().trim().min(1).max(64),
}).refine(hasExternalChannelReplyContent, {
  message: 'Either non-empty text or at least one attachFileIds / attachArtifactIds entry is required',
  path: ['text'],
})
export type ContainerReplyExternalChannelInput = z.input<
  typeof ContainerReplyExternalChannelInputSchema
>

export interface MeshToolContext {
  client: AgentBridgeClient
}

export interface MeshToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createMeshTools(ctx: MeshToolContext): MeshToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): MeshToolDefinition => ({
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
      'container_mesh_list_peers',
      'Discover authorized same-tenant peer agents (linked via mesh_peer_links or mounted project_external_refs) and platform escalation endpoints reachable from projectId on the AgentEvents mesh.',
      ContainerMeshListPeersInputSchema,
      async (args) => {
        return ctx.client.listMeshPeers(args.projectId)
      },
    ),

    defineTool(
      'container_mesh_send',
      'Send a secret-scrubbed, <=16 KB control-plane message to an authorized same-tenant peer agent or platform endpoint on the AgentEvents mesh (POST /api/bridge/v1/mesh/send). Large files must stay in SandboxStorage and be passed via attachments[]. Defaults to expectReply=false and wakeupPolicy="when_idle"; server enforces tenant ACL, hopCount<=3, trace fan-out<=12, and pair rate limits.',
      ContainerMeshSendInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const fromUri = formatEndpointUri({
          kind: 'project_agent',
          projectId: args.projectId,
          role: args.fromRole,
        })
        const title = scrubSignalText(args.title, secrets).trim().slice(0, 200) || '[REDACTED]'
        const summary = scrubSignalText(args.summary, secrets).trim().slice(0, 2000) || '[REDACTED]'
        const { payload } = scrubSignalPayload(args.payload, secrets)
        const attachments = args.attachments ?? []

        const envelopeBytes = Buffer.byteLength(
          JSON.stringify({ title, summary, payload, attachments }),
          'utf8',
        )
        if (envelopeBytes > MESH_ENVELOPE_MAX_BYTES) {
          throw new Error(
            `Mesh envelope too large (${envelopeBytes} bytes > ${MESH_ENVELOPE_MAX_BYTES} bytes cap). Store large payloads in SandboxStorage and reference them via attachments[].`,
          )
        }

        return ctx.client.sendMeshMessage({
          fromUri,
          toUri: args.toUri,
          topic: args.topic,
          severity: args.severity,
          title,
          summary,
          payload,
          attachments,
          ...(args.traceId ? { traceId: args.traceId } : {}),
          ...(args.replyToSignalId ? { replyToSignalId: args.replyToSignalId } : {}),
          ...(args.threadId ? { threadId: args.threadId } : {}),
          expectReply: args.expectReply,
          maxHops: args.maxHops,
          wakeupPolicy: args.wakeupPolicy,
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        })
      },
    ),

    defineTool(
      'container_reply_external_channel',
      'Send a natural, plain-text reply and/or native WeChat image/sticker or file bubbles back to the customer on their bound external channel (e.g., WeChat within the 24h reply window) via POST /api/bridge/v1/external-endpoints/:endpointId/reply. Pass attachFileIds or attachArtifactIds (resolves to head file; default max 3, hard cap 5, strictly belonging to projectId): verified raster images & static/animated stickers (.png, .jpg, .jpeg, .webp, .gif) render natively as WeChat image bubbles (image_item), while documents/archives (.xlsx, .docx, .pptx, .pdf, .zip, etc.) send as native WeChat file bubbles (file_item) so customers can view or forward directly in WeChat. Oversized files or transient CDN upload failures automatically fall back to read-only /share/:token links when fallbackToShareLink !== false (default true), and the response reports exact per-file delivery mode (native_attachment | share_link_fallback | skipped). You may also pass shareArtifactIds or shareFileIds (max 5 each) for explicit read-only web preview links. Server enforces strict tenant isolation, image magic-byte verification, hidden-file exclusion, Markdown cleanup, secret scrubbing, rate limits (10/min, 100/day), and 5-minute idempotency deduplication.',
      ContainerReplyExternalChannelInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const rawText = args.text ?? ''
        const hasRawText = rawText.trim().length > 0
        const scrubbedText = hasRawText
          ? scrubSignalText(rawText, secrets).trim().slice(0, 2000)
          : ''
        if (hasRawText && !scrubbedText) {
          throw new Error('Reply text is empty after secret redaction')
        }
        return ctx.client.replyExternalChannel(args.endpointId, {
          projectId: args.projectId,
          ...(scrubbedText ? { text: scrubbedText } : { text: '' }),
          ...(args.shareArtifactIds && args.shareArtifactIds.length > 0
            ? { shareArtifactIds: args.shareArtifactIds }
            : {}),
          ...(args.shareFileIds && args.shareFileIds.length > 0
            ? { shareFileIds: args.shareFileIds }
            : {}),
          ...(args.attachFileIds && args.attachFileIds.length > 0
            ? { attachFileIds: args.attachFileIds }
            : {}),
          ...(args.attachArtifactIds && args.attachArtifactIds.length > 0
            ? { attachArtifactIds: args.attachArtifactIds }
            : {}),
          ...(args.fallbackToShareLink !== undefined
            ? { fallbackToShareLink: args.fallbackToShareLink }
            : {}),
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        })
      },
    ),
  ]
}
