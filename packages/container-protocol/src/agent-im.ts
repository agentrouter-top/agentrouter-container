// V5.1 `AgentEvents v2` — 「面向 Agent 的 QQ」 (Agent-Native Communication Primitives)
// Protocol schemas & deterministic conversation addressing (`conv:dm:...` / `conv:group:...`).
// All exported symbols use `IM_*` / `Im*` / `AgentContact*` prefixes to remain 100% collision-free.
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  EndpointUriSchema,
  formatEndpointUri,
  parseEndpointUri,
} from './agent-mesh.ts'

// ---- Enums & Addressing Constants -----------------------------------------------------------------------

export const IM_CONTACT_KINDS = ['human', 'peer_agent', 'platform_agent'] as const
export const ImContactKindSchema = z.enum(IM_CONTACT_KINDS)
export type ImContactKind = z.infer<typeof ImContactKindSchema>

export const IM_FRIENDSHIP_STATUSES = [
  'none',
  'pending_outbound',
  'pending_inbound',
  'accepted',
  'rejected',
  'blocked',
] as const
export const ImFriendshipStatusSchema = z.enum(IM_FRIENDSHIP_STATUSES)
export type ImFriendshipStatus = z.infer<typeof ImFriendshipStatusSchema>

export const IM_CHANNELS = ['web', 'wechat', 'peer_agent', 'platform'] as const
export const ImChannelSchema = z.enum(IM_CHANNELS)
export type ImChannel = z.infer<typeof ImChannelSchema>

export const IM_CONVERSATION_ID_RE = /^conv:(?:dm|group):[a-f0-9]{16,32}$/
export const IM_CONVERSATION_ID_SCHEMA = z
  .string()
  .trim()
  .regex(IM_CONVERSATION_ID_RE, 'Invalid conversationId (expected conv:dm:<hex> or conv:group:<hex>)')
export type ImConversationId = z.infer<typeof IM_CONVERSATION_ID_SCHEMA>

// ---- Deterministic Participant URI Normalization & Conversation Addressing ------------------------------

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

export function formatWechatHumanUri(ilinkUserId: string): string {
  return formatEndpointUri({ kind: 'human_actor', channel: 'wechat', actorId: ilinkUserId.trim() })
}

export function formatWebHumanUri(subject: string): string {
  return formatEndpointUri({ kind: 'human_actor', channel: 'web', actorId: subject.trim() })
}

export function formatOwnerConciergeUri(subject: string, role = 'concierge'): string {
  return formatEndpointUri({ kind: 'owner_agent', tenantSubject: subject.trim(), role })
}

/**
 * Normalizes legacy V1 `human://<encSub>/<channel>` to V2 `human://<channel>/<encSub>`
 * so V1 and V2 representations of the same human always share one deterministic chat window.
 */
export function canonicalizeImParticipantUri(rawUri: string): string {
  const parsed = parseEndpointUri(rawUri)
  if (parsed.kind === 'human') {
    return formatEndpointUri({
      kind: 'human_actor',
      channel: parsed.channel,
      actorId: parsed.tenantSubject,
    })
  }
  return parsed.uri
}

export const normalizeSenderUriToV2 = canonicalizeImParticipantUri

/**
 * Symmetric DM chat window identifier: `computeDmConversationId(A, B) === computeDmConversationId(B, A)`.
 */
export function computeDmConversationId(uriA: string, uriB: string): string {
  const a = canonicalizeImParticipantUri(uriA)
  const b = canonicalizeImParticipantUri(uriB)
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  const hex16 = sha256Hex(`xuzhang:im:dm:v1:${lo}\0${hi}`).slice(0, 16)
  return `conv:dm:${hex16}`
}

/** Forward-compatible group chat window identifier. */
export function computeGroupConversationId(groupSeed: string): string {
  const trimmed = groupSeed.trim()
  if (!trimmed) {
    throw new Error('groupSeed must not be empty')
  }
  const hex16 = sha256Hex(`xuzhang:im:group:v1:${trimmed}`).slice(0, 16)
  return `conv:group:${hex16}`
}

// ---- Agent-Owned Contact & Alias Notebook Schemas -------------------------------------------------------

export const AgentContactSchema = z.object({
  id: z.string().min(1).max(64), // imc_<12-hex>
  ownerSubject: z.string().min(1).max(256),
  contactUri: EndpointUriSchema,
  contactKind: ImContactKindSchema,
  displayName: z.string().max(80).nullable().default(null),
  avatarFileId: z.string().max(128).nullable().default(null),
  alias: z.string().max(32).nullable().default(null),
  relationshipLabel: z.string().max(40).nullable().default(null),
  vibeNotes: z.string().max(240).nullable().default(null),
  isOwnerSelf: z.boolean().default(false),
  isAgentSelf: z.boolean().default(false),
  muted: z.boolean().default(false),
  blocked: z.boolean().default(false),
  friendshipStatus: ImFriendshipStatusSchema.default('none'),
  friendRequestNote: z.string().max(200).nullable().default(null),
  peerLinkId: z.string().max(64).nullable().default(null),
  peerAppId: z.string().max(64).nullable().default(null),
  transportEndpointId: z.string().max(64).nullable().default(null),
  revision: z.number().int().positive(),
  updatedBy: z.enum(['agent', 'owner', 'system']),
  lastInteractionAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type AgentContact = z.infer<typeof AgentContactSchema>

export const ImContactUpsertRequestSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  contactUri: EndpointUriSchema,
  displayName: z.string().trim().max(80).nullable().optional(),
  avatarFileId: z.string().trim().min(1).max(128).nullable().optional(),
  alias: z.string().trim().max(32).nullable().optional(),
  relationshipLabel: z.string().trim().max(40).nullable().optional(),
  vibeNotes: z.string().trim().max(240).nullable().optional(),
  muted: z.boolean().optional(),
  blocked: z.boolean().optional(),
  transportEndpointId: z.string().trim().min(1).max(64).nullable().optional(),
})
export type ImContactUpsertRequest = z.input<typeof ImContactUpsertRequestSchema>

export const ImContactPatchRequestSchema = z.object({
  displayName: z.string().trim().max(80).nullable().optional(),
  avatarFileId: z.string().trim().min(1).max(128).nullable().optional(),
  alias: z.string().trim().max(32).nullable().optional(),
  relationshipLabel: z.string().trim().max(40).nullable().optional(),
  vibeNotes: z.string().trim().max(240).nullable().optional(),
  muted: z.boolean().optional(),
  blocked: z.boolean().optional(),
})
export type ImContactPatchRequest = z.input<typeof ImContactPatchRequestSchema>

export const ImContactUpsertResponseSchema = z.object({
  ok: z.literal(true),
  contact: AgentContactSchema,
  created: z.boolean().default(false),
})
export type ImContactUpsertResponse = z.infer<typeof ImContactUpsertResponseSchema>

export const ImContactListResponseSchema = z.object({
  ok: z.literal(true),
  contacts: z.array(AgentContactSchema),
  ownerSelfContacts: z.array(AgentContactSchema).optional(),
  agentSelfProfile: AgentContactSchema.nullable().optional(),
  agentSelfContact: AgentContactSchema.nullable().optional(),
  pendingInboundCount: z.number().int().nonnegative().optional(),
  myContactCard: z.string().max(1024).nullable().optional(),
})
export type ImContactListResponse = z.infer<typeof ImContactListResponseSchema>

export const ImResetOwnerDefaultsResponseSchema = z.object({
  ok: z.literal(true),
  resetCount: z.number().int().nonnegative(),
  contacts: z.array(AgentContactSchema),
})
export type ImResetOwnerDefaultsResponse = z.infer<typeof ImResetOwnerDefaultsResponseSchema>

// ---- Unified QQ Conversation & Message Schemas ----------------------------------------------------------

export const ImMessageAttachmentSchema = z.object({
  kind: z.enum(['file', 'image', 'voice', 'artifact', 'share_link']),
  fileId: z.string().max(128).optional(),
  artifactId: z.string().max(128).optional(),
  filename: z.string().max(260),
  mimeType: z.string().max(160),
  bytes: z.number().int().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().optional(),
  shareUrl: z.string().max(2048).optional(),
  deliveryMode: z
    .enum([
      'native_image',
      'native_voice',
      'voice_mp3_file',
      'voice_mp3_file_fallback',
      'native_attachment',
      'share_link_fallback',
      'web_attachment',
      'mesh_ref',
      'skipped',
    ])
    .optional(),
})
export type ImMessageAttachment = z.infer<typeof ImMessageAttachmentSchema>

export const ImConversationSummarySchema = z.object({
  conversationId: IM_CONVERSATION_ID_SCHEMA,
  channel: ImChannelSchema,
  selfUri: EndpointUriSchema,
  counterpartyUri: EndpointUriSchema,
  contact: AgentContactSchema.nullable().default(null),
  lastMessageSeq: z.number().int().nonnegative(),
  lastMessagePreview: z.string().max(200),
  lastMessageAt: z.string().datetime(),
  unreadCount: z.number().int().nonnegative().default(0),
  canReplyNow: z.boolean().default(true),
  transportEndpointId: z.string().max(64).nullable().default(null),
})
export type ImConversationSummary = z.infer<typeof ImConversationSummarySchema>

export const ImListConversationsResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1).max(128),
  selfUri: EndpointUriSchema,
  conversations: z.array(ImConversationSummarySchema),
})
export type ImListConversationsResponse = z.infer<typeof ImListConversationsResponseSchema>

export const ImMessageRecordSchema = z.object({
  id: z.string().min(1).max(64),
  seq: z.number().int().positive(),
  conversationId: IM_CONVERSATION_ID_SCHEMA,
  channel: ImChannelSchema,
  direction: z.enum(['inbound', 'outbound']),
  senderUri: EndpointUriSchema,
  recipientUri: EndpointUriSchema,
  text: z.string().max(4000),
  attachments: z.array(ImMessageAttachmentSchema).max(16).default([]),
  untrustedExternal: z.boolean().default(false),
  createdAt: z.string().datetime(),
})
export type ImMessageRecord = z.infer<typeof ImMessageRecordSchema>
export const ImMessageSchema = ImMessageRecordSchema
export type ImMessage = ImMessageRecord

export const ImReadMessagesResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1).max(128),
  conversationId: IM_CONVERSATION_ID_SCHEMA,
  messages: z.array(ImMessageRecordSchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean().default(false),
})
export type ImReadMessagesResponse = z.infer<typeof ImReadMessagesResponseSchema>

// ---- Unified QQ Send Request / Response Schemas ---------------------------------------------------------

export const ImVoiceReplySchema = z
  .object({
    text: z.string().trim().min(1).max(600).optional(),
    audioFileId: z.string().trim().min(1).max(128).optional(),
    voiceId: z.string().trim().min(1).max(64).optional(),
    maxDurationSec: z.number().int().min(1).max(60).optional().default(60),
  })
  .superRefine((val, ctx) => {
    if (!val.text && !val.audioFileId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text'],
        message: 'Either voiceReply.text or voiceReply.audioFileId is required',
      })
    }
  })
export type ImVoiceReply = z.input<typeof ImVoiceReplySchema>

export const ImSendRequestBaseSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  fromRole: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_-]{0,47}$/, 'fromRole must be lowercase alphanumeric/underscore/hyphen')
    .default('frontdesk'),
  conversationId: IM_CONVERSATION_ID_SCHEMA.optional(),
  toUri: EndpointUriSchema.optional(),
  endpointId: z.string().trim().min(1).max(64).optional(),
  text: z.string().trim().max(4000).optional().default(''),
  attachFileIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  attachArtifactIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  attachImageFileIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  voiceReply: ImVoiceReplySchema.optional(),
  shareArtifactIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  shareFileIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  fallbackToShareLink: z.boolean().optional().default(true),
  traceId: z.string().trim().regex(/^trc_[a-f0-9]{12,32}$/).optional(),
  replyToSignalId: z.string().trim().min(1).max(64).optional(),
  expectReply: z.boolean().optional().default(false),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export function hasImSendContent(input: {
  text?: string
  attachFileIds?: string[]
  attachArtifactIds?: string[]
  attachImageFileIds?: string[]
  voiceReply?: { text?: string; audioFileId?: string } | null
  shareArtifactIds?: string[]
  shareFileIds?: string[]
}): boolean {
  return Boolean(
    (input.text && input.text.trim().length > 0) ||
      (input.attachFileIds && input.attachFileIds.length > 0) ||
      (input.attachArtifactIds && input.attachArtifactIds.length > 0) ||
      (input.attachImageFileIds && input.attachImageFileIds.length > 0) ||
      (input.voiceReply &&
        ((input.voiceReply.text && input.voiceReply.text.trim().length > 0) ||
          (input.voiceReply.audioFileId && input.voiceReply.audioFileId.trim().length > 0))) ||
      (input.shareArtifactIds && input.shareArtifactIds.length > 0) ||
      (input.shareFileIds && input.shareFileIds.length > 0),
  )
}

export const ImSendRequestSchema = ImSendRequestBaseSchema.superRefine((val, ctx) => {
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
export type ImSendRequest = z.input<typeof ImSendRequestSchema>

export const ImSendSharedLinkSchema = z.object({
  kind: z.enum(['artifact', 'file']),
  sourceId: z.string().min(1).max(128),
  artifactId: z.string().min(1).max(128),
  shareId: z.string().min(1).max(64),
  title: z.string().min(1).max(260),
  sharePath: z.string().min(1).max(512),
  url: z.string().min(1).max(2048),
  reused: z.boolean().default(false),
})
export type ImSendSharedLink = z.infer<typeof ImSendSharedLinkSchema>

export const ImVoiceDeliverySummarySchema = z.object({
  deliveryMode: z.enum(['voice_mp3_file', 'web_attachment', 'share_link_fallback', 'skipped']),
  filename: z.string().max(260).optional(),
  mimeType: z.string().max(160).optional(),
  bytes: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  ttsSeconds: z.number().int().nonnegative().optional(),
  fileId: z.string().max(128).optional(),
  shareUrl: z.string().max(2048).optional(),
  skippedReason: z.string().max(64).optional(),
  fallbackReason: z.string().max(64).optional(),
  errorDetail: z.string().max(240).optional(),
})
export type ImVoiceDeliverySummary = z.infer<typeof ImVoiceDeliverySummarySchema>

export const ImSendResponseSchema = z.object({
  ok: z.literal(true),
  channel: ImChannelSchema,
  conversationId: IM_CONVERSATION_ID_SCHEMA,
  fromUri: EndpointUriSchema,
  toUri: EndpointUriSchema,
  messageId: z.string().min(1).max(64),
  seq: z.number().int().nonnegative().optional(),
  endpointId: z.string().max(64).nullable().optional(),
  signalId: z.string().max(64).nullable().optional(),
  deliveryId: z.string().max(64).nullable().optional(),
  traceId: z.string().max(64).nullable().optional(),
  deduplicated: z.boolean().default(false),
  scrubApplied: z.boolean().default(false),
  attachments: z.array(ImMessageAttachmentSchema).default([]),
  sharedLinks: z.array(ImSendSharedLinkSchema).default([]),
  voiceDelivery: ImVoiceDeliverySummarySchema.optional(),
  deliveredAt: z.string().datetime(),
})
export type ImSendResponse = z.infer<typeof ImSendResponseSchema>

// ---- QQ Friend Card & Cross-User / Cross-Site Friend Handshake Schemas (PR-Q2) --------------------------

export const IM_FRIEND_ACTIONS = ['accept', 'reject', 'unfriend', 'block'] as const
export const ImFriendActionSchema = z.enum(IM_FRIEND_ACTIONS)
export type ImFriendAction = z.infer<typeof ImFriendActionSchema>

export const ImFriendCardPayloadSchema = z.object({
  v: z.literal(1),
  uri: EndpointUriSchema,
  sub: z.string().min(1).max(256),
  app: z.string().min(1).max(64),
  name: z.string().max(80).optional(),
  exp: z.number().int().positive(),
})
export type ImFriendCardPayload = z.infer<typeof ImFriendCardPayloadSchema>

export const ImFriendCardSchema = z.object({
  ok: z.literal(true),
  contactCard: z.string().min(1).max(1024),
  agentUri: EndpointUriSchema,
  displayName: z.string().max(80).nullable().default(null),
  expiresAt: z.string().datetime(),
})
export type ImFriendCard = z.infer<typeof ImFriendCardSchema>

export const ImFriendRequestBaseSchema = z.object({
  contactCard: z.string().trim().min(1).max(1024).optional(),
  targetUri: EndpointUriSchema.optional(),
  greeting: z.string().trim().max(200).optional(),
  alias: z.string().trim().max(32).optional(),
  relationshipLabel: z.string().trim().max(40).optional(),
})

export const ImFriendRequestSchema = ImFriendRequestBaseSchema.superRefine((val, ctx) => {
  if (!val.contactCard && !val.targetUri) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['contactCard'],
      message: 'Either contactCard or targetUri is required',
    })
  }
})
export type ImFriendRequest = z.input<typeof ImFriendRequestSchema>

export const ImFriendRequestResponseSchema = z.object({
  ok: z.literal(true),
  contact: AgentContactSchema,
  created: z.boolean().optional(),
  alreadyFriends: z.boolean().optional(),
})
export type ImFriendRequestResponse = z.infer<typeof ImFriendRequestResponseSchema>

export const ImFriendRespondBaseSchema = z.object({
  contactId: z.string().trim().min(1).max(64).optional(),
  contactUri: EndpointUriSchema.optional(),
  action: ImFriendActionSchema,
  alias: z.string().trim().max(32).nullable().optional(),
  relationshipLabel: z.string().trim().max(40).nullable().optional(),
})

export const ImFriendRespondSchema = ImFriendRespondBaseSchema
export type ImFriendRespond = z.input<typeof ImFriendRespondSchema>

export const ImFriendRespondResponseSchema = z.object({
  ok: z.literal(true),
  contact: AgentContactSchema,
  action: ImFriendActionSchema,
  peerLinkId: z.string().max(64).nullable().optional(),
})
export type ImFriendRespondResponse = z.infer<typeof ImFriendRespondResponseSchema>

// ---- KV-Cache-Safe Tail Sender Context DTO --------------------------------------------------------------

export const ImSenderContextSchema = z.object({
  conversationId: IM_CONVERSATION_ID_SCHEMA,
  senderUri: EndpointUriSchema,
  channel: ImChannelSchema,
  isOwner: z.boolean().default(false),
  contactRevision: z.number().int().nonnegative().default(0),
  updatedBy: z.enum(['agent', 'owner', 'system']).default('system'),
  alias: z.string().max(32).nullable().default(null),
  relationshipLabel: z.string().max(40).nullable().default(null),
  vibeNotes: z.string().max(240).nullable().default(null),
  displayName: z.string().max(80).nullable().default(null),
})
export type ImSenderContext = z.infer<typeof ImSenderContextSchema>
