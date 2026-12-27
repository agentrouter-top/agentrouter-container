// Universal Agent-to-Agent Event Mesh (`AgentEvents`) protocol contracts:
// - Canonical 5-scheme Endpoint URI grammar (`agent://project/*`, `agent://platform/*`,
//   `source://*`, `human://*`, `system://*`)
// - Graduated wakeup policies, trust levels, attachment refs, delivery & peer-link DTOs
// - Hard control-plane bounds (`<= 16 KB` envelope, `<= 3` hops, `<= 12` trace messages)
import { z } from 'zod'
import {
  PlatformSignalSchema,
  PlatformSignalSeveritySchema,
  PlatformSignalTopicSchema,
} from './signals-bus.ts'

// ---- Hard Mesh Constants --------------------------------------------------------------------------------

export const MESH_ENVELOPE_MAX_BYTES = 16_384 as const
export const MESH_MAX_HOPS_HARD_CAP = 3 as const
export const MESH_MAX_TRACE_MESSAGES = 12 as const
export const MESH_URI_MAX_LENGTH = 256 as const

export const MESH_WAKEUP_POLICIES = ['passive_index', 'when_idle', 'urgent'] as const
export const MeshWakeupPolicySchema = z.enum(MESH_WAKEUP_POLICIES)
export type MeshWakeupPolicy = z.infer<typeof MeshWakeupPolicySchema>

export const MESH_TRUST_LEVELS = [
  'trusted_platform',
  'trusted_project',
  'trusted_system',
  'peer_friend',
  'untrusted_external',
] as const
export const MeshTrustLevelSchema = z.enum(MESH_TRUST_LEVELS)
export type MeshTrustLevel = z.infer<typeof MeshTrustLevelSchema>

export const MESH_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'acked',
  'deferred_quota',
  'dropped',
] as const
export const MeshDeliveryStatusSchema = z.enum(MESH_DELIVERY_STATUSES)
export type MeshDeliveryStatus = z.infer<typeof MeshDeliveryStatusSchema>

export const MESH_SOURCE_KINDS = [
  'url_ingest',
  'wechat_ilink',
  'meeting_asr',
  'wecom_app',
  'email_drop',
  'webhook',
] as const
export const MeshSourceKindSchema = z.enum(MESH_SOURCE_KINDS)
export type MeshSourceKind = z.infer<typeof MeshSourceKindSchema>

export const MESH_HUMAN_CHANNELS = ['web', 'mobile', 'wechat', 'cli'] as const
export const MeshHumanChannelSchema = z.enum(MESH_HUMAN_CHANNELS)
export type MeshHumanChannel = z.infer<typeof MeshHumanChannelSchema>

export const CANONICAL_MESH_TOPICS = [
  'agent.mesh_message',
  'agent.mesh_reply',
  'agent.friend_request',
  'agent.friend_accepted',
  'external.ingest.batch',
  'external.endpoint.reauth_required',
  'meeting.handoff',
  'agent.pulse.fired',
] as const
export const CanonicalMeshTopicSchema = z.enum(CANONICAL_MESH_TOPICS)
export type CanonicalMeshTopic = z.infer<typeof CanonicalMeshTopicSchema>

export const PEER_MESH_ALLOWED_TOPICS = ['agent.mesh_message', 'agent.mesh_reply'] as const
export const PeerMeshTopicSchema = z.enum(PEER_MESH_ALLOWED_TOPICS)
export type PeerMeshTopic = z.infer<typeof PeerMeshTopicSchema>

export const EXTERNAL_SOURCE_MESH_TOPICS = [
  'external.ingest.batch',
  'external.endpoint.reauth_required',
  'meeting.handoff',
] as const
export const ExternalSourceMeshTopicSchema = z.enum(EXTERNAL_SOURCE_MESH_TOPICS)
export type ExternalSourceMeshTopic = z.infer<typeof ExternalSourceMeshTopicSchema>

export const MESH_SAME_TENANT_POLICIES = ['explicit_links_only', 'allow_same_tenant'] as const
export const MeshSameTenantPolicySchema = z.enum(MESH_SAME_TENANT_POLICIES)
export type MeshSameTenantPolicy = z.infer<typeof MeshSameTenantPolicySchema>

// ---- Canonical 5-Scheme Endpoint URI Grammar ------------------------------------------------------------

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const AGENT_ROLE_RE = /^[a-z][a-z0-9_-]{0,47}$/
const PLATFORM_AGENT_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/
const ENDPOINT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SUBSYSTEM_RE = /^[a-z][a-z0-9_-]{0,63}$/
const URI_FORBIDDEN_RAW_RE = /[\u0000-\u001f\u007f\s\\?#]/
const URI_FORBIDDEN_ENC_RE = /%(?:2f|5c|00)/i
const SUBJECT_CONTROL_OR_SLASH_RE = /[\u0000-\u001f\u007f\s/\\]/

export type EndpointUri = string

export type ParsedEndpointUri =
  | {
      scheme: 'agent'
      kind: 'project_agent'
      projectId: string
      role: string
      uri: EndpointUri
    }
  | {
      scheme: 'agent'
      kind: 'owner_agent'
      tenantSubject: string
      role: string
      uri: EndpointUri
    }
  | {
      scheme: 'agent'
      kind: 'platform_agent'
      agentId: string
      uri: EndpointUri
    }
  | {
      scheme: 'source'
      kind: 'external_source'
      tenantSubject: string
      sourceKind: MeshSourceKind
      endpointId: string
      uri: EndpointUri
    }
  | {
      scheme: 'human'
      kind: 'human'
      tenantSubject: string
      channel: MeshHumanChannel
      uri: EndpointUri
    }
  | {
      scheme: 'human'
      kind: 'human_actor'
      channel: MeshHumanChannel
      actorId: string
      tenantSubject?: string
      uri: EndpointUri
    }
  | {
      scheme: 'system'
      kind: 'system'
      subsystem: string
      uri: EndpointUri
    }

export type EndpointUriInput =
  | { kind: 'project_agent'; projectId: string; role: string }
  | { kind: 'owner_agent'; tenantSubject: string; role: string }
  | { kind: 'platform_agent'; agentId: string }
  | { kind: 'external_source'; tenantSubject: string; sourceKind: MeshSourceKind; endpointId: string }
  | { kind: 'human'; tenantSubject: string; channel: MeshHumanChannel }
  | { kind: 'human_actor'; channel: MeshHumanChannel; actorId: string }
  | { kind: 'system'; subsystem: string }

function validateRawUriEnvelope(uri: string): void {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > MESH_URI_MAX_LENGTH) {
    throw new Error(`Endpoint URI must be 1..${MESH_URI_MAX_LENGTH} characters`)
  }
  if (URI_FORBIDDEN_RAW_RE.test(uri)) {
    throw new Error('Endpoint URI contains forbidden whitespace, control characters, query, fragment, or backslash')
  }
  if (URI_FORBIDDEN_ENC_RE.test(uri)) {
    throw new Error('Endpoint URI contains forbidden percent-encoded path separator or null byte')
  }
  if (uri.endsWith('/')) {
    throw new Error('Endpoint URI must not end with a trailing slash')
  }
  if (uri.includes('..')) {
    throw new Error('Endpoint URI must not contain path traversal (..)')
  }
}

function decodeEncodedSubjectSegment(rawSegment: string): string {
  if (!rawSegment) {
    throw new Error('Encoded tenant subject segment must not be empty')
  }
  if (URI_FORBIDDEN_ENC_RE.test(rawSegment)) {
    throw new Error('Encoded tenant subject contains forbidden separator or null encoding')
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawSegment)
  } catch {
    throw new Error('Encoded tenant subject contains invalid percent-encoding')
  }
  if (
    !decoded ||
    decoded.length > 256 ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('..') ||
    SUBJECT_CONTROL_OR_SLASH_RE.test(decoded)
  ) {
    throw new Error('Decoded tenant subject is invalid')
  }
  return decoded
}

export function formatEndpointUri(input: EndpointUriInput): EndpointUri {
  let formatted: string
  switch (input.kind) {
    case 'project_agent': {
      if (!PROJECT_ID_RE.test(input.projectId)) {
        throw new Error(`Invalid projectId in project_agent URI: ${input.projectId}`)
      }
      if (!AGENT_ROLE_RE.test(input.role)) {
        throw new Error(`Invalid role in project_agent URI: ${input.role}`)
      }
      formatted = `agent://project/${input.projectId}/${input.role}`
      break
    }
    case 'owner_agent': {
      const sub = input.tenantSubject
      if (!sub || sub.length > 256 || sub === '.' || sub === '..' || sub.includes('..') || SUBJECT_CONTROL_OR_SLASH_RE.test(sub)) {
        throw new Error('Invalid tenantSubject in owner_agent URI')
      }
      if (!AGENT_ROLE_RE.test(input.role)) {
        throw new Error(`Invalid role in owner_agent URI: ${input.role}`)
      }
      formatted = `agent://owner/${encodeURIComponent(sub)}/${input.role}`
      break
    }
    case 'platform_agent': {
      if (!PLATFORM_AGENT_ID_RE.test(input.agentId)) {
        throw new Error(`Invalid agentId in platform_agent URI: ${input.agentId}`)
      }
      formatted = `agent://platform/${input.agentId}`
      break
    }
    case 'external_source': {
      const sub = input.tenantSubject
      if (!sub || sub.length > 256 || sub === '.' || sub === '..' || sub.includes('..') || SUBJECT_CONTROL_OR_SLASH_RE.test(sub)) {
        throw new Error('Invalid tenantSubject in external_source URI')
      }
      if (!(MESH_SOURCE_KINDS as readonly string[]).includes(input.sourceKind)) {
        throw new Error(`Invalid sourceKind in external_source URI: ${input.sourceKind}`)
      }
      if (!ENDPOINT_ID_RE.test(input.endpointId)) {
        throw new Error(`Invalid endpointId in external_source URI: ${input.endpointId}`)
      }
      formatted = `source://${encodeURIComponent(sub)}/${input.sourceKind}/${input.endpointId}`
      break
    }
    case 'human': {
      const sub = input.tenantSubject
      if (!sub || sub.length > 256 || sub === '.' || sub === '..' || sub.includes('..') || SUBJECT_CONTROL_OR_SLASH_RE.test(sub)) {
        throw new Error('Invalid tenantSubject in human URI')
      }
      if (!(MESH_HUMAN_CHANNELS as readonly string[]).includes(input.channel)) {
        throw new Error(`Invalid channel in human URI: ${input.channel}`)
      }
      formatted = `human://${encodeURIComponent(sub)}/${input.channel}`
      break
    }
    case 'human_actor': {
      if (!(MESH_HUMAN_CHANNELS as readonly string[]).includes(input.channel)) {
        throw new Error(`Invalid channel in human_actor URI: ${input.channel}`)
      }
      const actorId = input.actorId
      if (!actorId || actorId.length > 256 || actorId === '.' || actorId === '..' || actorId.includes('..') || SUBJECT_CONTROL_OR_SLASH_RE.test(actorId)) {
        throw new Error('Invalid actorId in human_actor URI')
      }
      formatted = `human://${input.channel}/${encodeURIComponent(actorId)}`
      break
    }
    case 'system': {
      if (!SUBSYSTEM_RE.test(input.subsystem)) {
        throw new Error(`Invalid subsystem in system URI: ${input.subsystem}`)
      }
      formatted = `system://${input.subsystem}`
      break
    }
  }
  if (formatted.length > MESH_URI_MAX_LENGTH) {
    throw new Error(`Formatted Endpoint URI exceeds ${MESH_URI_MAX_LENGTH} characters`)
  }
  return formatted
}

export function parseEndpointUri(uri: string): ParsedEndpointUri {
  validateRawUriEnvelope(uri)
  const sepIdx = uri.indexOf('://')
  if (sepIdx <= 0) {
    throw new Error('Endpoint URI must include a valid scheme (agent://, source://, human://, system://)')
  }
  const scheme = uri.slice(0, sepIdx)
  const rest = uri.slice(sepIdx + 3)
  if (!rest || rest.includes('//')) {
    throw new Error('Endpoint URI contains empty path segment')
  }
  const segments = rest.split('/')

  if (scheme === 'agent') {
    if (segments[0] === 'project' && segments.length === 3) {
      const projectId = segments[1]!
      const role = segments[2]!
      if (!PROJECT_ID_RE.test(projectId)) {
        throw new Error(`Invalid projectId in agent://project URI: ${projectId}`)
      }
      if (!AGENT_ROLE_RE.test(role)) {
        throw new Error(`Invalid role in agent://project URI: ${role}`)
      }
      return {
        scheme: 'agent',
        kind: 'project_agent',
        projectId,
        role,
        uri: formatEndpointUri({ kind: 'project_agent', projectId, role }),
      }
    }
    if (segments[0] === 'owner' && segments.length === 3) {
      const tenantSubject = decodeEncodedSubjectSegment(segments[1]!)
      const role = segments[2]!
      if (!AGENT_ROLE_RE.test(role)) {
        throw new Error(`Invalid role in agent://owner URI: ${role}`)
      }
      return {
        scheme: 'agent',
        kind: 'owner_agent',
        tenantSubject,
        role,
        uri: formatEndpointUri({ kind: 'owner_agent', tenantSubject, role }),
      }
    }
    if (segments[0] === 'platform' && segments.length === 2) {
      const agentId = segments[1]!
      if (!PLATFORM_AGENT_ID_RE.test(agentId)) {
        throw new Error(`Invalid agentId in agent://platform URI: ${agentId}`)
      }
      return {
        scheme: 'agent',
        kind: 'platform_agent',
        agentId,
        uri: formatEndpointUri({ kind: 'platform_agent', agentId }),
      }
    }
    throw new Error(
      'Invalid agent:// URI; expected agent://project/<projectId>/<role>, agent://owner/<encSubject>/<role>, or agent://platform/<agentId>',
    )
  }

  if (scheme === 'source') {
    if (segments.length !== 3) {
      throw new Error('Invalid source:// URI; expected source://<encSubject>/<sourceKind>/<endpointId>')
    }
    const tenantSubject = decodeEncodedSubjectSegment(segments[0]!)
    const sourceKind = segments[1]! as MeshSourceKind
    const endpointId = segments[2]!
    if (!(MESH_SOURCE_KINDS as readonly string[]).includes(sourceKind)) {
      throw new Error(`Invalid sourceKind in source:// URI: ${sourceKind}`)
    }
    if (!ENDPOINT_ID_RE.test(endpointId)) {
      throw new Error(`Invalid endpointId in source:// URI: ${endpointId}`)
    }
    return {
      scheme: 'source',
      kind: 'external_source',
      tenantSubject,
      sourceKind,
      endpointId,
      uri: formatEndpointUri({ kind: 'external_source', tenantSubject, sourceKind, endpointId }),
    }
  }

  if (scheme === 'human') {
    if (segments.length !== 2) {
      throw new Error(
        'Invalid human:// URI; expected human://<channel>/<encActorId> or legacy human://<encSubject>/<channel>',
      )
    }
    const seg0 = segments[0]!
    const seg1 = segments[1]!
    // V2 canonical grammar: human://<channel>/<encActorId> (e.g. human://wechat/..., human://web/...)
    if ((MESH_HUMAN_CHANNELS as readonly string[]).includes(seg0)) {
      const channel = seg0 as MeshHumanChannel
      const actorId = decodeEncodedSubjectSegment(seg1)
      return {
        scheme: 'human',
        kind: 'human_actor',
        channel,
        actorId,
        ...(channel !== 'wechat' ? { tenantSubject: actorId } : {}),
        uri: formatEndpointUri({ kind: 'human_actor', channel, actorId }),
      }
    }
    // V1 legacy backward-compatible grammar: human://<encSubject>/<channel>
    if ((MESH_HUMAN_CHANNELS as readonly string[]).includes(seg1)) {
      const tenantSubject = decodeEncodedSubjectSegment(seg0)
      const channel = seg1 as MeshHumanChannel
      return {
        scheme: 'human',
        kind: 'human',
        tenantSubject,
        channel,
        uri: formatEndpointUri({ kind: 'human', tenantSubject, channel }),
      }
    }
    throw new Error(`Invalid channel in human:// URI: ${seg1}`)
  }

  if (scheme === 'system') {
    if (segments.length !== 1) {
      throw new Error('Invalid system:// URI; expected system://<subsystem>')
    }
    const subsystem = segments[0]!
    if (!SUBSYSTEM_RE.test(subsystem)) {
      throw new Error(`Invalid subsystem in system:// URI: ${subsystem}`)
    }
    return {
      scheme: 'system',
      kind: 'system',
      subsystem,
      uri: formatEndpointUri({ kind: 'system', subsystem }),
    }
  }

  throw new Error(`Unsupported Endpoint URI scheme: ${scheme}`)
}

export function tryParseEndpointUri(uri: string | null | undefined): ParsedEndpointUri | null {
  if (!uri) return null
  try {
    return parseEndpointUri(uri)
  } catch {
    return null
  }
}

export const EndpointUriSchema = z
  .string()
  .min(1)
  .max(MESH_URI_MAX_LENGTH)
  .superRefine((val, ctx) => {
    try {
      parseEndpointUri(val)
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : 'Invalid Endpoint URI',
      })
    }
  })

/**
 * Peer-link pattern URI parser: allows concrete `agent://project/<pid>/<role>`,
 * wildcard project pattern `agent://project/<pid>/*`, `agent://owner/<encSubject>/<role|*>`,
 * or concrete `agent://platform/<id>`.
 */
export function parseMeshPeerLinkUri(
  uri: string,
):
  | { kind: 'project_pattern'; projectId: string; role: string | '*'; uri: string }
  | { kind: 'owner_pattern'; tenantSubject: string; role: string | '*'; uri: string }
  | { kind: 'platform_agent'; agentId: string; uri: string } {
  validateRawUriEnvelope(uri)
  if (uri.startsWith('agent://project/')) {
    const rest = uri.slice('agent://project/'.length)
    const parts = rest.split('/')
    if (parts.length !== 2) {
      throw new Error('Peer link URI must match agent://project/<projectId>/<role|*>')
    }
    const projectId = parts[0]!
    const role = parts[1]!
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`Invalid projectId in peer link URI: ${projectId}`)
    }
    if (role !== '*' && !AGENT_ROLE_RE.test(role)) {
      throw new Error(`Invalid role in peer link URI: ${role}`)
    }
    return { kind: 'project_pattern', projectId, role, uri: `agent://project/${projectId}/${role}` }
  }
  if (uri.startsWith('agent://owner/')) {
    const rest = uri.slice('agent://owner/'.length)
    const parts = rest.split('/')
    if (parts.length !== 2) {
      throw new Error('Peer link URI must match agent://owner/<encSubject>/<role|*>')
    }
    const tenantSubject = decodeEncodedSubjectSegment(parts[0]!)
    const role = parts[1]!
    if (role !== '*' && !AGENT_ROLE_RE.test(role)) {
      throw new Error(`Invalid role in owner peer link URI: ${role}`)
    }
    return {
      kind: 'owner_pattern',
      tenantSubject,
      role,
      uri: `agent://owner/${encodeURIComponent(tenantSubject)}/${role}`,
    }
  }
  const parsed = parseEndpointUri(uri)
  if (parsed.kind === 'platform_agent') {
    return { kind: 'platform_agent', agentId: parsed.agentId, uri: parsed.uri }
  }
  throw new Error('Peer link URI must target an agent://project/*, agent://owner/*, or agent://platform/* endpoint')
}

export function uriMatchesPeerLinkPattern(concreteUri: string, patternUri: string): boolean {
  const concrete = tryParseEndpointUri(concreteUri)
  if (!concrete) return false
  try {
    const pattern = parseMeshPeerLinkUri(patternUri)
    if (pattern.kind === 'platform_agent') {
      return concrete.kind === 'platform_agent' && concrete.agentId === pattern.agentId
    }
    if (pattern.kind === 'owner_pattern') {
      if (concrete.kind !== 'owner_agent') return false
      if (concrete.tenantSubject !== pattern.tenantSubject) return false
      return pattern.role === '*' || pattern.role === concrete.role
    }
    if (concrete.kind !== 'project_agent') return false
    if (concrete.projectId !== pattern.projectId) return false
    return pattern.role === '*' || pattern.role === concrete.role
  } catch {
    return false
  }
}

// ---- Mesh Control-Plane Envelope, Delivery & Peer-Link Schemas ------------------------------------------

export const MeshAttachmentRefSchema = z.object({
  kind: z.enum(['sandbox_file', 'space_file', 'artifact']),
  fileId: z.string().trim().min(1).max(128).optional(),
  artifactId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().trim().min(1).max(128).optional(),
  relPath: z.string().trim().min(1).max(512).optional(),
  filename: z.string().trim().min(1).max(260),
  mimeType: z.string().trim().min(1).max(160),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
})
export type MeshAttachmentRef = z.infer<typeof MeshAttachmentRefSchema>

export const MeshSendRequestSchema = z.object({
  fromUri: EndpointUriSchema,
  toUri: EndpointUriSchema,
  topic: PlatformSignalTopicSchema.default('agent.mesh_message'),
  severity: PlatformSignalSeveritySchema.default('medium'),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000),
  payload: z.record(z.string(), z.unknown()).default({}),
  attachments: z.array(MeshAttachmentRefSchema).max(32).default([]),
  traceId: z.string().trim().regex(/^trc_[a-f0-9]{12,32}$/).optional(),
  replyToSignalId: z.string().trim().min(1).max(64).optional(),
  threadId: z.string().trim().min(1).max(64).optional(),
  expectReply: z.boolean().default(false),
  maxHops: z.number().int().min(1).max(MESH_MAX_HOPS_HARD_CAP).default(MESH_MAX_HOPS_HARD_CAP),
  wakeupPolicy: MeshWakeupPolicySchema.default('when_idle'),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type MeshSendRequest = z.input<typeof MeshSendRequestSchema>

export const MeshDeliverySchema = z.object({
  id: z.string().min(1).max(64),
  signalId: z.string().min(1).max(64),
  signalSeq: z.number().int().positive(),
  traceId: z.string().min(1).max(64),
  fromUri: EndpointUriSchema,
  toUri: EndpointUriSchema,
  targetProjectId: z.string().min(1).max(128).nullable().default(null),
  ownerSubject: z.string().min(1).max(256).nullable().default(null),
  wakeupPolicy: MeshWakeupPolicySchema,
  trustLevel: MeshTrustLevelSchema,
  status: MeshDeliveryStatusSchema,
  attempts: z.number().int().nonnegative().default(0),
  deliveredAt: z.string().datetime().nullable().default(null),
  ackedAt: z.string().datetime().nullable().default(null),
  errorCode: z.string().max(128).nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  signal: PlatformSignalSchema.optional(),
})
export type MeshDelivery = z.infer<typeof MeshDeliverySchema>

export const MeshSendResponseSchema = z.object({
  ok: z.literal(true),
  signal: PlatformSignalSchema,
  delivery: MeshDeliverySchema,
  traceId: z.string().min(1).max(64),
  hopCount: z.number().int().nonnegative(),
  maxHops: z.number().int().min(1).max(MESH_MAX_HOPS_HARD_CAP),
  remainingHops: z.number().int().nonnegative(),
  deduplicated: z.boolean().default(false),
})
export type MeshSendResponse = z.infer<typeof MeshSendResponseSchema>

export const MESH_LINK_KINDS = ['same_tenant', 'friend_handshake'] as const
export const MeshLinkKindSchema = z.enum(MESH_LINK_KINDS)
export type MeshLinkKind = z.infer<typeof MeshLinkKindSchema>

export const MeshPeerLinkSchema = z.object({
  id: z.string().min(1).max(64),
  ownerSubject: z.string().min(1).max(256),
  peerOwnerSubject: z.string().min(1).max(256).nullable().optional(),
  linkKind: MeshLinkKindSchema.default('same_tenant'),
  sourceUri: z.string().min(1).max(MESH_URI_MAX_LENGTH),
  targetUri: z.string().min(1).max(MESH_URI_MAX_LENGTH),
  bidirectional: z.boolean().default(true),
  allowedTopics: z.array(z.string().min(1).max(96)).default(['agent.mesh_message', 'agent.mesh_reply']),
  maxWakeupPolicy: MeshWakeupPolicySchema.default('when_idle'),
  enabled: z.boolean().default(true),
  createdBy: z.string().min(1).max(128),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type MeshPeerLink = z.infer<typeof MeshPeerLinkSchema>

export const CreateMeshPeerLinkRequestSchema = z.object({
  sourceProjectId: z.string().trim().regex(PROJECT_ID_RE),
  targetProjectId: z.string().trim().regex(PROJECT_ID_RE),
  sourceRole: z.string().trim().regex(AGENT_ROLE_RE).optional(),
  targetRole: z.string().trim().regex(AGENT_ROLE_RE).optional(),
  bidirectional: z.boolean().default(true),
  allowedTopics: z
    .array(PeerMeshTopicSchema)
    .min(1)
    .max(8)
    .default(['agent.mesh_message', 'agent.mesh_reply']),
  maxWakeupPolicy: MeshWakeupPolicySchema.default('when_idle'),
})
export type CreateMeshPeerLinkRequest = z.input<typeof CreateMeshPeerLinkRequestSchema>

export const CreateMeshPeerLinkResponseSchema = z.object({
  ok: z.literal(true),
  link: MeshPeerLinkSchema,
})
export type CreateMeshPeerLinkResponse = z.infer<typeof CreateMeshPeerLinkResponseSchema>

export const ListMeshPeerLinksResponseSchema = z.object({
  ok: z.literal(true),
  links: z.array(MeshPeerLinkSchema),
})
export type ListMeshPeerLinksResponse = z.infer<typeof ListMeshPeerLinksResponseSchema>

export const DeleteMeshPeerLinkResponseSchema = z.object({
  ok: z.literal(true),
  linkId: z.string().min(1).max(64),
  deleted: z.literal(true),
})
export type DeleteMeshPeerLinkResponse = z.infer<typeof DeleteMeshPeerLinkResponseSchema>

export const MESH_PEER_LINK_SOURCES = [
  'explicit_link',
  'friend_handshake',
  'external_ref',
  'same_tenant_policy',
  'same_project',
  'platform',
] as const
export const MeshPeerLinkSourceSchema = z.enum(MESH_PEER_LINK_SOURCES)
export type MeshPeerLinkSource = z.infer<typeof MeshPeerLinkSourceSchema>

export const MeshPeerDescriptorSchema = z.object({
  uri: EndpointUriSchema,
  kind: z.enum(['project_agent', 'owner_agent', 'platform_agent']),
  projectId: z.string().min(1).max(128).nullable().default(null),
  projectTitle: z.string().max(240).nullable().default(null),
  role: z.string().max(64).nullable().default(null),
  agentId: z.string().max(64).nullable().default(null),
  linkSource: MeshPeerLinkSourceSchema,
  maxWakeupPolicy: MeshWakeupPolicySchema.default('when_idle'),
  allowedTopics: z.array(z.string().min(1).max(96)).default(['agent.mesh_message', 'agent.mesh_reply']),
})
export type MeshPeerDescriptor = z.infer<typeof MeshPeerDescriptorSchema>

export const ListMeshPeersResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1).max(128),
  selfUri: EndpointUriSchema,
  peers: z.array(MeshPeerDescriptorSchema),
})
export type ListMeshPeersResponse = z.infer<typeof ListMeshPeersResponseSchema>

export const ListMeshDeliveriesResponseSchema = z.object({
  ok: z.literal(true),
  deliveries: z.array(MeshDeliverySchema),
  lastSeq: z.number().int().nonnegative(),
  hasMore: z.boolean().default(false),
})
export type ListMeshDeliveriesResponse = z.infer<typeof ListMeshDeliveriesResponseSchema>

export const AckMeshDeliveryRequestSchema = z.object({
  status: z.enum(['delivered', 'acked', 'deferred_quota', 'dropped']).default('acked'),
  errorCode: z.string().trim().max(128).optional(),
})
export type AckMeshDeliveryRequest = z.input<typeof AckMeshDeliveryRequestSchema>

export const AckMeshDeliveryResponseSchema = z.object({
  ok: z.literal(true),
  delivery: MeshDeliverySchema,
  changed: z.boolean(),
})
export type AckMeshDeliveryResponse = z.infer<typeof AckMeshDeliveryResponseSchema>
