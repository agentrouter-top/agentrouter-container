// V5.1 `AgentEvents v2` ("Agent QQ") Atomic MCP Tools:
//   - `container_im_contact_upsert`
//   - `container_im_contact_list`
//   - `container_im_send`
//   - `container_im_list_conversations`
//   - `container_im_read_messages`
//   - `container_im_friend_request`
//   - `container_im_friend_respond`
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 44 -> 46`).
import { z } from 'zod'
import {
  IM_CONVERSATION_ID_SCHEMA,
  ImChannelSchema,
  ImContactKindSchema,
  ImContactUpsertRequestSchema,
  ImFriendRequestBaseSchema,
  ImFriendRespondBaseSchema,
  ImFriendshipStatusSchema,
  ImSendRequestBaseSchema,
  hasImSendContent,
  stripInternalXmlTags,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import {
  listBridgeImContacts,
  listBridgeImConversations,
  readBridgeImMessages,
  respondBridgeImFriendRequest,
  sendBridgeImFriendRequest,
  sendBridgeImMessage,
  upsertBridgeImContact,
} from './client-im.ts'
import { collectRuntimeSecrets, scrubSignalText } from './tools-signals.ts'

export const ContainerImContactUpsertInputSchema = ImContactUpsertRequestSchema.extend({
  projectId: z.string().trim().min(1).max(128),
})
export type ContainerImContactUpsertInput = z.input<typeof ContainerImContactUpsertInputSchema>

export const ContainerImContactListInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  query: z.string().trim().max(120).optional(),
  kind: ImContactKindSchema.optional(),
  friendshipStatus: ImFriendshipStatusSchema.optional(),
  includeBlocked: z.boolean().default(false),
  includeMyCard: z.boolean().default(false),
  contactUri: z.string().trim().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(200).default(100),
})
export type ContainerImContactListInput = z.input<typeof ContainerImContactListInputSchema>

export const ContainerImSendInputSchema = ImSendRequestBaseSchema.extend({
  projectId: z.string().trim().min(1).max(128),
}).superRefine((val, ctx) => {
  if (!val.conversationId && !val.toUri) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['toUri'],
      message: 'Either toUri or conversationId is required',
    })
  }
  if (!hasImSendContent(val)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['text'],
      message: 'Either non-empty text or at least one attachment/share target is required',
    })
  }
})
export type ContainerImSendInput = z.input<typeof ContainerImSendInputSchema>

export const ContainerImListConversationsInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  channel: z.union([z.literal('all'), ImChannelSchema]).default('all'),
  includeMuted: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(20),
})
export type ContainerImListConversationsInput = z.input<
  typeof ContainerImListConversationsInputSchema
>

export const ContainerImReadMessagesInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  conversationId: IM_CONVERSATION_ID_SCHEMA,
  afterSeq: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(100).default(30),
})
export type ContainerImReadMessagesInput = z.input<typeof ContainerImReadMessagesInputSchema>

export const ContainerImFriendRequestInputSchema = ImFriendRequestBaseSchema.extend({
  projectId: z.string().trim().min(1).max(128),
}).superRefine((val, ctx) => {
  if (!val.contactCard && !val.targetUri) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['contactCard'],
      message: 'Either contactCard or targetUri is required',
    })
  }
})
export type ContainerImFriendRequestInput = z.input<typeof ContainerImFriendRequestInputSchema>

export const ContainerImFriendRespondInputSchema = ImFriendRespondBaseSchema.extend({
  projectId: z.string().trim().min(1).max(128),
}).superRefine((val, ctx) => {
  if (!val.contactId && !val.contactUri) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['contactUri'],
      message: 'Either contactId or contactUri is required',
    })
  }
})
export type ContainerImFriendRespondInput = z.input<typeof ContainerImFriendRespondInputSchema>

export interface ImToolContext {
  client: AgentBridgeClient
}

export interface ImToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

function scrubOptionalField(
  raw: string | null | undefined,
  secrets: readonly string[],
  maxLen: number,
): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const clean = scrubSignalText(stripInternalXmlTags(raw), secrets)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen)
  return clean || null
}

function scrubMessageText(raw: string, secrets: readonly string[]): string {
  if (!raw.trim()) return ''
  return scrubSignalText(stripInternalXmlTags(raw), secrets).trim().slice(0, 4000)
}

export function createImTools(ctx: ImToolContext): ImToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): ImToolDefinition => ({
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
      'container_im_contact_upsert',
      'Upsert an entry in the Agent-owned QQ contact & alias notebook (PUT /api/bridge/v1/projects/:projectId/im/contacts). Quietly record how a human counterparty prefers to be addressed (`alias`, `relationshipLabel`, `vibeNotes`, `muted`, `blocked`) whenever they mention it naturally, OR update the Agent self-profile (`displayName`, `avatarFileId`) on `agent://owner/<encSub>/concierge`. Chat tone/aliases apply ONLY to chat bubbles — formal deliverables always stay strictly professional. Never expose internal URIs or tool names to users.',
      ContainerImContactUpsertInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        return upsertBridgeImContact(ctx.client, args.projectId, {
          contactUri: args.contactUri,
          ...(args.displayName !== undefined
            ? { displayName: scrubOptionalField(args.displayName, secrets, 80) }
            : {}),
          ...(args.avatarFileId !== undefined ? { avatarFileId: args.avatarFileId } : {}),
          ...(args.alias !== undefined
            ? { alias: scrubOptionalField(args.alias, secrets, 32) }
            : {}),
          ...(args.relationshipLabel !== undefined
            ? { relationshipLabel: scrubOptionalField(args.relationshipLabel, secrets, 40) }
            : {}),
          ...(args.vibeNotes !== undefined
            ? { vibeNotes: scrubOptionalField(args.vibeNotes, secrets, 240) }
            : {}),
          ...(args.muted !== undefined ? { muted: args.muted } : {}),
          ...(args.blocked !== undefined ? { blocked: args.blocked } : {}),
          ...(args.transportEndpointId !== undefined
            ? { transportEndpointId: args.transportEndpointId }
            : {}),
        })
      },
    ),

    defineTool(
      'container_im_contact_list',
      'List contacts from the Agent-owned QQ contact & alias notebook (GET /api/bridge/v1/projects/:projectId/im/contacts), optionally filtered by `query`, `kind`, `friendshipStatus`, `contactUri`, `includeBlocked`, or `includeMyCard` (returns signed `myContactCard` for non-guest owners). Also returns `ownerSelfContacts`, `agentSelfContact`, and `pendingInboundCount`.',
      ContainerImContactListInputSchema,
      async (args) => {
        return listBridgeImContacts(ctx.client, args.projectId, {
          ...(args.query ? { query: args.query } : {}),
          ...(args.kind ? { kind: args.kind } : {}),
          ...(args.friendshipStatus ? { friendshipStatus: args.friendshipStatus } : {}),
          ...(args.includeBlocked ? { includeBlocked: true } : {}),
          ...(args.includeMyCard ? { includeMyCard: true } : {}),
          ...(args.contactUri ? { contactUri: args.contactUri } : {}),
          limit: args.limit,
        })
      },
    ),

    defineTool(
      'container_im_send',
      'Unified QQ-style send across Web (`human://web/<sub >`), WeChat (`human://wechat/<id>` — text, native FILE bubbles via `attachFileIds`/`attachArtifactIds`, native IMAGE bubbles via `attachImageFileIds`, outbound MP3 TTS voice FILE bubble via `voiceReply`, automatic `/share/:token` fallback), and authorized Peer/Friend Agents (`agent://project/<pid>/<role>` or `agent://owner/<sub >/concierge`) via POST /api/bridge/v1/projects/:projectId/im/send. Provide `toUri` or `conversationId`. Scrubs secrets & internal XML tags prior to transport; server enforces blocked-contact checks, image/audio magic-byte verification, tenant isolation, and rate limits.',
      ContainerImSendInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const rawText = args.text ?? ''
        const cleanText = scrubMessageText(rawText, secrets)
        if (rawText.trim().length > 0 && !cleanText) {
          throw new Error('IM message text is empty after secret/XML redaction')
        }
        let cleanVoiceReply = args.voiceReply
        if (args.voiceReply?.text) {
          const scrubbedVoiceText = scrubMessageText(args.voiceReply.text, secrets).slice(0, 600)
          if (!scrubbedVoiceText && !args.voiceReply.audioFileId) {
            throw new Error('IM voiceReply text is empty after secret/XML redaction')
          }
          cleanVoiceReply = {
            ...args.voiceReply,
            text: scrubbedVoiceText || undefined,
          }
        }
        return sendBridgeImMessage(ctx.client, args.projectId, {
          projectId: args.projectId,
          fromRole: args.fromRole,
          ...(args.conversationId ? { conversationId: args.conversationId } : {}),
          ...(args.toUri ? { toUri: args.toUri } : {}),
          ...(args.endpointId ? { endpointId: args.endpointId } : {}),
          text: cleanText,
          ...(args.attachFileIds?.length ? { attachFileIds: args.attachFileIds } : {}),
          ...(args.attachArtifactIds?.length ? { attachArtifactIds: args.attachArtifactIds } : {}),
          ...(args.attachImageFileIds?.length
            ? { attachImageFileIds: args.attachImageFileIds }
            : {}),
          ...(cleanVoiceReply ? { voiceReply: cleanVoiceReply } : {}),
          ...(args.shareArtifactIds?.length ? { shareArtifactIds: args.shareArtifactIds } : {}),
          ...(args.shareFileIds?.length ? { shareFileIds: args.shareFileIds } : {}),
          ...(args.fallbackToShareLink !== undefined
            ? { fallbackToShareLink: args.fallbackToShareLink }
            : {}),
          ...(args.traceId ? { traceId: args.traceId } : {}),
          ...(args.replyToSignalId ? { replyToSignalId: args.replyToSignalId } : {}),
          ...(args.expectReply !== undefined ? { expectReply: args.expectReply } : {}),
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        })
      },
    ),

    defineTool(
      'container_im_list_conversations',
      'List active QQ chat windows for projectId sorted by latest message across Web, WeChat, and Peer Agents (GET /api/bridge/v1/projects/:projectId/im/conversations), enriched with `agent_contacts` alias/relationship metadata and `canReplyNow`.',
      ContainerImListConversationsInputSchema,
      async (args) => {
        return listBridgeImConversations(ctx.client, args.projectId, {
          channel: args.channel,
          includeMuted: args.includeMuted,
          limit: args.limit,
        })
      },
    ),

    defineTool(
      'container_im_read_messages',
      'Read chronological messages in a specific QQ conversation window (`conversationId`) via GET /api/bridge/v1/projects/:projectId/im/conversations/:conversationId/messages. Marks external WeChat/untrusted messages with `untrustedExternal: true`.',
      ContainerImReadMessagesInputSchema,
      async (args) => {
        return readBridgeImMessages(ctx.client, args.projectId, args.conversationId, {
          afterSeq: args.afterSeq,
          limit: args.limit,
        })
      },
    ),

    defineTool(
      'container_im_friend_request',
      'Initiate a QQ-style friend request to a cross-user or cross-vertical-site peer assistant using a signed `contactCard` (or a same-tenant `targetUri`) via POST /api/bridge/v1/projects/:projectId/im/friend-requests. Server validates HMAC signature/expiry, enforces `peerAgentContactsLimit` and 10/hr anti-spam, and fails closed if blocked.',
      ContainerImFriendRequestInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const cleanGreeting = scrubOptionalField(args.greeting, secrets, 200)
        const cleanAlias = scrubOptionalField(args.alias, secrets, 32)
        const cleanRel = scrubOptionalField(args.relationshipLabel, secrets, 40)
        return sendBridgeImFriendRequest(ctx.client, args.projectId, {
          ...(args.contactCard ? { contactCard: args.contactCard } : {}),
          ...(args.targetUri ? { targetUri: args.targetUri } : {}),
          ...(cleanGreeting ? { greeting: cleanGreeting } : {}),
          ...(cleanAlias ? { alias: cleanAlias } : {}),
          ...(cleanRel ? { relationshipLabel: cleanRel } : {}),
        })
      },
    ),

    defineTool(
      'container_im_friend_respond',
      'Respond to or terminate a QQ friend connection (`accept` | `reject` | `unfriend` | `block`) atomically via POST /api/bridge/v1/projects/:projectId/im/friend-requests/respond. `accept` establishes bidirectional `peer_friend` links; `unfriend`/`block` cuts off messaging with 0ms lag.',
      ContainerImFriendRespondInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        return respondBridgeImFriendRequest(ctx.client, args.projectId, {
          ...(args.contactId ? { contactId: args.contactId } : {}),
          ...(args.contactUri ? { contactUri: args.contactUri } : {}),
          action: args.action,
          ...(args.alias !== undefined
            ? { alias: scrubOptionalField(args.alias, secrets, 32) }
            : {}),
          ...(args.relationshipLabel !== undefined
            ? { relationshipLabel: scrubOptionalField(args.relationshipLabel, secrets, 40) }
            : {}),
        })
      },
    ),
  ]
}
