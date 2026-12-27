// Unified QQ Conversation & Message Read Repository (`im-conversations-repo.ts`).
// Aggregates per-conversation chat windows across:
//   1. Project Web chat (`project_events` text messages)
//   2. WeChat inbound (`external.ingest.batch`) & outbound (`im.outbound_message`) signals
//   3. Peer Agent mesh (`agent.mesh_message` / `agent.mesh_reply`) signals
// Strictly scoped to `ownerSubject` & verified `projectId` (zero cross-tenant IDOR).
import type { Pool } from 'pg'
import {
  IM_CONVERSATION_ID_SCHEMA,
  canonicalizeImParticipantUri,
  computeDmConversationId,
  formatEndpointUri,
  formatOwnerConciergeUri,
  formatWebHumanUri,
  tryParseEndpointUri,
  type AgentContact,
  type ImChannel,
  type ImConversationSummary,
  type ImListConversationsResponse,
  type ImMessageAttachment,
  type ImMessageRecord,
  type ImReadMessagesResponse,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import { mapAgentContactRow } from './im-contacts-repo.ts'
import { ensureAgentImSchema } from './im-schema.ts'

export interface ListConversationsOptions {
  channel?: 'all' | ImChannel
  includeMuted?: boolean
  limit?: number
  checkWechatReplyWindow?: (endpointId: string | null) => Promise<boolean>
}

export interface ReadConversationMessagesOptions {
  afterSeq?: number
  limit?: number
}

function readObj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

function truncatePreview(raw: string, maxLen = 200): string {
  const clean = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`
}

function parseWebEventAttachments(raw: unknown): ImMessageAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: ImMessageAttachment[] = []
  for (const item of raw.slice(0, 16)) {
    const obj = readObj(item)
    const filename = typeof obj.filename === 'string' && obj.filename ? obj.filename : ''
    const mimeType = typeof obj.mimeType === 'string' && obj.mimeType ? obj.mimeType : ''
    if (!filename || !mimeType) continue
    const isImg = mimeType.toLowerCase().startsWith('image/')
    out.push({
      kind: obj.kind === 'voice' ? 'voice' : isImg ? 'image' : 'file',
      ...(typeof obj.fileId === 'string' && obj.fileId ? { fileId: obj.fileId } : {}),
      filename: filename.slice(0, 260),
      mimeType: mimeType.slice(0, 160),
      bytes: typeof obj.bytes === 'number' && Number.isFinite(obj.bytes) && obj.bytes >= 0 ? Math.floor(obj.bytes) : 0,
      ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
        ? { durationMs: Math.floor(obj.durationMs) }
        : {}),
      deliveryMode: 'web_attachment',
    })
  }
  return out
}

function parseSignalAttachments(raw: unknown, defaultDeliveryMode: ImMessageAttachment['deliveryMode']): ImMessageAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: ImMessageAttachment[] = []
  for (const item of raw.slice(0, 16)) {
    const obj = readObj(item)
    const filename = typeof obj.filename === 'string' && obj.filename ? obj.filename : ''
    const mimeType =
      typeof obj.mimeType === 'string' && obj.mimeType
        ? obj.mimeType
        : 'application/octet-stream'
    if (!filename) continue
    const isImg = mimeType.toLowerCase().startsWith('image/') || obj.kind === 'image'
    const kind: ImMessageAttachment['kind'] =
      obj.kind === 'voice' || obj.kind === 'image' || obj.kind === 'artifact' || obj.kind === 'share_link'
        ? obj.kind
        : isImg
          ? 'image'
          : 'file'
    out.push({
      kind,
      ...(typeof obj.fileId === 'string' && obj.fileId ? { fileId: obj.fileId } : {}),
      ...(typeof obj.artifactId === 'string' && obj.artifactId ? { artifactId: obj.artifactId } : {}),
      filename: filename.slice(0, 260),
      mimeType: mimeType.slice(0, 160),
      bytes: typeof obj.bytes === 'number' && Number.isFinite(obj.bytes) && obj.bytes >= 0 ? Math.floor(obj.bytes) : 0,
      ...(typeof obj.shareUrl === 'string' && obj.shareUrl ? { shareUrl: obj.shareUrl.slice(0, 2048) } : {}),
      ...(typeof obj.deliveryMode === 'string'
        ? { deliveryMode: obj.deliveryMode as ImMessageAttachment['deliveryMode'] }
        : defaultDeliveryMode
          ? { deliveryMode: defaultDeliveryMode }
          : {}),
    })
  }
  return out
}

function parseSharedLinksAsAttachments(raw: unknown): ImMessageAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: ImMessageAttachment[] = []
  for (const item of raw.slice(0, 16)) {
    const obj = readObj(item)
    const url = typeof obj.url === 'string' && obj.url.trim() ? obj.url.trim().slice(0, 2048) : ''
    if (!url) continue
    const title =
      typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 260) : '只读交付链接'
    out.push({
      kind: 'share_link',
      ...(typeof obj.artifactId === 'string' && obj.artifactId ? { artifactId: obj.artifactId } : {}),
      filename: title,
      mimeType: 'text/uri-list',
      bytes: 0,
      shareUrl: url,
      deliveryMode: 'share_link_fallback',
    })
  }
  return out
}

async function assertOwnedProject(
  pool: Pool,
  ownerSubject: string,
  projectId: string,
): Promise<{ id: string; subject: string }> {
  const res = await pool.query(
    `SELECT id, subject FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
    [projectId],
  )
  const row = res.rows[0]
  if (!row) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  if (String(row.subject) !== ownerSubject) {
    throw new HttpError(403, 'forbidden', 'Project belongs to a different tenant subject')
  }
  return { id: String(row.id), subject: String(row.subject) }
}

interface ExtractedSignalConversation {
  conversationId: string
  channel: ImChannel
  direction: 'inbound' | 'outbound'
  selfUri: string
  counterpartyUri: string
  senderUri: string
  recipientUri: string
  text: string
  attachments: ImMessageAttachment[]
  untrustedExternal: boolean
  transportEndpointId: string | null
  id: string
  seq: number
  createdAt: string
}

function rowBelongsToProject(
  row: Record<string, unknown>,
  projectId: string,
  rawFromUri: string | null,
  rawToUri: string | null,
): boolean {
  if (row.project_id && String(row.project_id) === projectId) return true
  const parsedFrom = rawFromUri ? tryParseEndpointUri(rawFromUri) : null
  if (parsedFrom?.kind === 'project_agent' && parsedFrom.projectId === projectId) return true
  const parsedTo = rawToUri ? tryParseEndpointUri(rawToUri) : null
  if (parsedTo?.kind === 'project_agent' && parsedTo.projectId === projectId) return true
  return false
}

function extractSignalConversationRecord(
  row: Record<string, unknown>,
  projectId: string,
  defaultSelfUri: string,
  ownerSubject?: string,
): ExtractedSignalConversation | null {
  const topic = String(row.topic ?? '')
  const payload = readObj(row.payload_json)
  const meshMeta = readObj(payload.mesh)
  const rawFromUri = row.from_uri ? String(row.from_uri) : null
  const rawToUri = row.to_uri ? String(row.to_uri) : null
  const rawSenderUri =
    (row.sender_uri ? String(row.sender_uri) : null) ??
    (typeof payload.senderUri === 'string' && payload.senderUri ? payload.senderUri : null)
  const rawConvId =
    (row.conversation_id ? String(row.conversation_id) : null) ??
    (typeof payload.conversationId === 'string' && payload.conversationId ? payload.conversationId : null)
  const id = String(row.id)
  const seq = Number(row.seq)
  const createdAt = toIso(row.created_at)

  // 1. WeChat inbound batch signal (strictly project-scoped!)
  if (topic === 'external.ingest.batch') {
    if (!rowBelongsToProject(row, projectId, rawFromUri, rawToUri)) return null
    const sourceKind = String(payload.sourceKind ?? '')
    if (sourceKind !== 'wechat_ilink') return null
    if (!rawSenderUri || !tryParseEndpointUri(rawSenderUri)) return null
    const senderUri = canonicalizeImParticipantUri(rawSenderUri)
    const recipientUri =
      rawToUri && tryParseEndpointUri(rawToUri) ? canonicalizeImParticipantUri(rawToUri) : defaultSelfUri
    const conversationId =
      rawConvId && IM_CONVERSATION_ID_SCHEMA.safeParse(rawConvId).success
        ? rawConvId
        : computeDmConversationId(recipientUri, senderUri)
    const endpointId =
      typeof payload.replyEndpointId === 'string'
        ? payload.replyEndpointId
        : typeof payload.endpointId === 'string'
          ? payload.endpointId
          : null
    const attachments = parseSignalAttachments(meshMeta.attachments ?? payload.attachments, undefined)
    const itemCount = Number(payload.itemCount ?? attachments.length ?? 0)
    const text = `微信收件已归档（${itemCount} 项资料）`
    return {
      conversationId,
      channel: 'wechat',
      direction: 'inbound',
      selfUri: recipientUri,
      counterpartyUri: senderUri,
      senderUri,
      recipientUri,
      text,
      attachments,
      untrustedExternal: true,
      transportEndpointId: endpointId,
      id,
      seq,
      createdAt,
    }
  }

  // 2. Outbound IM audit record (strictly project-scoped!)
  if (topic === 'im.outbound_message') {
    if (!rowBelongsToProject(row, projectId, rawFromUri, rawToUri)) return null
    if (!rawFromUri || !rawToUri) return null
    if (!tryParseEndpointUri(rawFromUri) || !tryParseEndpointUri(rawToUri)) return null
    const fromUri = canonicalizeImParticipantUri(rawFromUri)
    const toUri = canonicalizeImParticipantUri(rawToUri)
    const conversationId =
      rawConvId && IM_CONVERSATION_ID_SCHEMA.safeParse(rawConvId).success
        ? rawConvId
        : computeDmConversationId(fromUri, toUri)
    const channelRaw = String(payload.channel ?? 'wechat')
    const channel: ImChannel =
      channelRaw === 'web' || channelRaw === 'peer_agent' || channelRaw === 'platform'
        ? channelRaw
        : 'wechat'
    const text =
      typeof payload.textPreview === 'string' && payload.textPreview.trim()
        ? payload.textPreview
        : String(row.summary ?? '')
    return {
      conversationId,
      channel,
      direction: 'outbound',
      selfUri: fromUri,
      counterpartyUri: toUri,
      senderUri: fromUri,
      recipientUri: toUri,
      text: text.slice(0, 4000),
      attachments: parseSignalAttachments(payload.attachments, 'native_attachment'),
      untrustedExternal: false,
      transportEndpointId: typeof payload.endpointId === 'string' ? payload.endpointId : null,
      id,
      seq,
      createdAt,
    }
  }

  // 3. Peer Agent mesh message/reply & cross-user friend signals
  if (
    topic === 'agent.mesh_message' ||
    topic === 'agent.mesh_reply' ||
    topic === 'agent.friend_request' ||
    topic === 'agent.friend_accepted'
  ) {
    if (!rawFromUri || !rawToUri) return null
    const parsedFrom = tryParseEndpointUri(rawFromUri)
    const parsedTo = tryParseEndpointUri(rawToUri)
    if (!parsedFrom || !parsedTo) return null
    const fromIsMe =
      (parsedFrom.kind === 'project_agent' && parsedFrom.projectId === projectId) ||
      (Boolean(ownerSubject) && parsedFrom.kind === 'owner_agent' && parsedFrom.tenantSubject === ownerSubject)
    const toIsMe =
      (parsedTo.kind === 'project_agent' && parsedTo.projectId === projectId) ||
      (Boolean(ownerSubject) && parsedTo.kind === 'owner_agent' && parsedTo.tenantSubject === ownerSubject)
    if (!fromIsMe && !toIsMe) return null

    const fromUri = canonicalizeImParticipantUri(rawFromUri)
    const toUri = canonicalizeImParticipantUri(rawToUri)
    const selfUri = fromIsMe ? fromUri : toUri
    const counterpartyUri = fromIsMe ? toUri : fromUri
    const counterpartyParsed = fromIsMe ? parsedTo : parsedFrom
    const channel: ImChannel =
      counterpartyParsed.kind === 'platform_agent' ? 'platform' : 'peer_agent'
    const conversationId =
      rawConvId && IM_CONVERSATION_ID_SCHEMA.safeParse(rawConvId).success
        ? rawConvId
        : computeDmConversationId(fromUri, toUri)
    const summaryText = String(row.summary ?? row.title ?? '').slice(0, 4000)
    const trustStr = String(row.trust_level ?? '')

    const meshAtts = parseSignalAttachments(meshMeta.attachments, 'mesh_ref')
    const shareLinkAtts = parseSharedLinksAsAttachments(payload.sharedLinks)
    const seenShareUrls = new Set(meshAtts.map((a) => a.shareUrl).filter(Boolean))
    const combinedAtts = [
      ...meshAtts,
      ...shareLinkAtts.filter((a) => !a.shareUrl || !seenShareUrls.has(a.shareUrl)),
    ].slice(0, 16)

    return {
      conversationId,
      channel,
      direction: fromIsMe ? 'outbound' : 'inbound',
      selfUri,
      counterpartyUri,
      senderUri: fromUri,
      recipientUri: toUri,
      text: summaryText,
      attachments: combinedAtts,
      untrustedExternal: trustStr === 'untrusted_external' || trustStr === 'peer_friend',
      transportEndpointId: null,
      id,
      seq,
      createdAt,
    }
  }

  return null
}

export async function listConversations(
  pool: Pool,
  ownerSubject: string,
  projectId: string,
  options: ListConversationsOptions = {},
): Promise<ImListConversationsResponse> {
  await ensureAgentImSchema(pool)
  await assertOwnedProject(pool, ownerSubject, projectId)

  const selfUri = formatEndpointUri({ kind: 'project_agent', projectId, role: 'frontdesk' })
  const webCounterpartyUri = formatWebHumanUri(ownerSubject)
  const webConvId = computeDmConversationId(selfUri, webCounterpartyUri)

  const contactRes = await pool.query(
    `SELECT * FROM agent_contacts WHERE owner_subject = $1`,
    [ownerSubject],
  )
  const contactsByUri = new Map<string, AgentContact>()
  for (const row of contactRes.rows) {
    const c = mapAgentContactRow(row)
    contactsByUri.set(c.contactUri, c)
  }

  const summaries = new Map<string, ImConversationSummary>()

  // 1. Web project chat window (latest text event)
  const webRes = await pool.query(
    `SELECT seq, payload, created_at
     FROM project_events
     WHERE project_id = $1 AND payload->>'kind' = 'text'
     ORDER BY seq DESC
     LIMIT 1`,
    [projectId],
  )
  if (webRes.rows[0]) {
    const row = webRes.rows[0]
    const payload = readObj(row.payload)
    const contact = contactsByUri.get(webCounterpartyUri) ?? null
    summaries.set(webConvId, {
      conversationId: webConvId,
      channel: 'web',
      selfUri,
      counterpartyUri: webCounterpartyUri,
      contact,
      lastMessageSeq: Number(row.seq),
      lastMessagePreview: truncatePreview(String(payload.body ?? '')),
      lastMessageAt: toIso(row.created_at),
      unreadCount: 0,
      canReplyNow: !(contact?.blocked ?? false),
      transportEndpointId: null,
    })
  }

  // 2. WeChat & Peer Agent windows from `platform_signals`
  const projectUriPrefix = `agent://project/${projectId}/%`
  const ownerConciergeUri = formatOwnerConciergeUri(ownerSubject, 'concierge')
  const sigRes = await pool.query(
    `SELECT *
     FROM platform_signals
     WHERE topic IN ('external.ingest.batch', 'im.outbound_message', 'agent.mesh_message', 'agent.mesh_reply', 'agent.friend_request', 'agent.friend_accepted')
       AND (
         (subject = $1 AND (project_id = $2 OR from_uri LIKE $3 OR to_uri LIKE $3 OR to_uri = $4))
         OR from_uri = $4
       )
     ORDER BY seq DESC
     LIMIT 200`,
    [ownerSubject, projectId, projectUriPrefix, ownerConciergeUri],
  )

  for (const row of sigRes.rows) {
    const extracted = extractSignalConversationRecord(row, projectId, selfUri, ownerSubject)
    if (!extracted) continue
    const existing = summaries.get(extracted.conversationId)
    if (existing && existing.lastMessageAt >= extracted.createdAt && existing.lastMessageSeq >= extracted.seq) {
      if (!existing.transportEndpointId && extracted.transportEndpointId) {
        existing.transportEndpointId = extracted.transportEndpointId
      }
      continue
    }
    const contact = contactsByUri.get(extracted.counterpartyUri) ?? null
    const transportEndpointId =
      extracted.transportEndpointId ??
      existing?.transportEndpointId ??
      contact?.transportEndpointId ??
      null
    summaries.set(extracted.conversationId, {
      conversationId: extracted.conversationId,
      channel: extracted.channel,
      selfUri: extracted.selfUri,
      counterpartyUri: extracted.counterpartyUri,
      contact,
      lastMessageSeq: extracted.seq,
      lastMessagePreview: truncatePreview(extracted.text),
      lastMessageAt: extracted.createdAt,
      unreadCount: 0,
      canReplyNow: !(contact?.blocked ?? false),
      transportEndpointId,
    })
  }

  const channelFilter = options.channel ?? 'all'
  const includeMuted = options.includeMuted === true
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))

  const filtered: ImConversationSummary[] = []
  for (const item of summaries.values()) {
    if (channelFilter !== 'all' && item.channel !== channelFilter) continue
    if (!includeMuted && item.contact?.muted) continue
    if (item.channel === 'wechat' && item.canReplyNow && options.checkWechatReplyWindow) {
      item.canReplyNow = await options.checkWechatReplyWindow(item.transportEndpointId)
    }
    filtered.push(item)
  }

  filtered.sort((a, b) => {
    if (a.lastMessageAt !== b.lastMessageAt) {
      return a.lastMessageAt > b.lastMessageAt ? -1 : 1
    }
    return b.lastMessageSeq - a.lastMessageSeq
  })

  return {
    ok: true,
    projectId,
    selfUri,
    conversations: filtered.slice(0, limit),
  }
}

export async function readConversationMessages(
  pool: Pool,
  ownerSubject: string,
  projectId: string,
  conversationId: string,
  options: ReadConversationMessagesOptions = {},
): Promise<ImReadMessagesResponse> {
  const validConvId = IM_CONVERSATION_ID_SCHEMA.parse(conversationId)
  await ensureAgentImSchema(pool)
  await assertOwnedProject(pool, ownerSubject, projectId)

  const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0))
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)))
  const selfUri = formatEndpointUri({ kind: 'project_agent', projectId, role: 'frontdesk' })
  const webCounterpartyUri = formatWebHumanUri(ownerSubject)
  const webConvId = computeDmConversationId(selfUri, webCounterpartyUri)

  const messages: ImMessageRecord[] = []
  let hasMore = false

  if (validConvId === webConvId) {
    const evRes = await pool.query(
      `SELECT seq, id, actor_role, actor_id, actor_meta, payload, created_at
       FROM project_events
       WHERE project_id = $1 AND payload->>'kind' = 'text' AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [projectId, afterSeq, limit + 1],
    )
    if (evRes.rows.length > limit) hasMore = true
    for (const row of evRes.rows.slice(0, limit)) {
      const payload = readObj(row.payload)
      const actorMeta = readObj(row.actor_meta)
      const isCustomer = String(row.actor_role) === 'customer'
      const rawSender =
        typeof actorMeta.senderUri === 'string' && tryParseEndpointUri(actorMeta.senderUri)
          ? canonicalizeImParticipantUri(actorMeta.senderUri)
          : isCustomer
            ? formatWebHumanUri(String(row.actor_id || ownerSubject))
            : selfUri
      const recipientUri = isCustomer ? selfUri : webCounterpartyUri
      messages.push({
        id: String(row.id),
        seq: Number(row.seq),
        conversationId: validConvId,
        channel: 'web',
        direction: isCustomer ? 'inbound' : 'outbound',
        senderUri: rawSender,
        recipientUri,
        text: String(payload.body ?? '').slice(0, 4000),
        attachments: parseWebEventAttachments(payload.attachments),
        untrustedExternal: false,
        createdAt: toIso(row.created_at),
      })
    }
  } else {
    const projectUriPrefix = `agent://project/${projectId}/%`
    const ownerConciergeUri = formatOwnerConciergeUri(ownerSubject, 'concierge')
    const sigRes = await pool.query(
      `SELECT *
       FROM platform_signals
       WHERE seq > $2
         AND topic IN ('external.ingest.batch', 'im.outbound_message', 'agent.mesh_message', 'agent.mesh_reply', 'agent.friend_request', 'agent.friend_accepted')
         AND (
           (subject = $1 AND (project_id = $4 OR from_uri LIKE $5 OR to_uri LIKE $5 OR to_uri = $7))
           OR from_uri = $7
         )
         AND (conversation_id = $3 OR conversation_id IS NULL)
       ORDER BY seq ASC
       LIMIT $6`,
      [ownerSubject, afterSeq, validConvId, projectId, projectUriPrefix, limit + 50, ownerConciergeUri],
    )
    const matched: ImMessageRecord[] = []
    for (const row of sigRes.rows) {
      const extracted = extractSignalConversationRecord(row, projectId, selfUri, ownerSubject)
      if (!extracted || extracted.conversationId !== validConvId) continue
      matched.push({
        id: extracted.id,
        seq: extracted.seq,
        conversationId: extracted.conversationId,
        channel: extracted.channel,
        direction: extracted.direction,
        senderUri: extracted.senderUri,
        recipientUri: extracted.recipientUri,
        text: extracted.text,
        attachments: extracted.attachments,
        untrustedExternal: extracted.untrustedExternal,
        createdAt: extracted.createdAt,
      })
    }
    if (matched.length > limit) hasMore = true
    messages.push(...matched.slice(0, limit))
  }

  const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : afterSeq
  return {
    ok: true,
    projectId,
    conversationId: validConvId,
    messages,
    lastSeq,
    hasMore,
  }
}
