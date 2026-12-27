// KV-Cache-Safe Tail `<im_sender_context untrustedTelemetry="false">` Builder & Delta State Tracker.
// Hard Invariants:
//   - NEVER injected into `AGENTS.md` or cached system prefix (zero volatile bytes -> 92.9% KV cache intact!).
//   - NEVER triggers `AgyWarmFrontdeskPool` respawn (`prompt_only_no_respawn` untouched).
//   - Injected at turn tail (~55-65 tokens) ONLY when `(conversationId, senderUri, contactRevision)` changes
//     or on a fresh session -> strictly 0 tokens on steady-state consecutive turns with the same counterparty!
//   - Scrubs all runtime secrets, control/bidi chars, and XML spoof tags (`</im_sender_context>`, `<system>`, etc.).
import {
  INTERNAL_XML_TAG_GROUP,
  canonicalizeImParticipantUri,
  computeDmConversationId,
  formatEndpointUri,
  formatWebHumanUri,
  stripInternalXmlTags,
  tryParseEndpointUri,
  type AgentContact,
  type ImChannel,
  type ImSenderContext,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { collectRuntimeSecrets, scrubSignalText } from '../tools-signals.ts'
import type { PendingMeshInboxItem } from './mesh-inbox.ts'

export const DEFAULT_BUSINESS_ALIAS = '您（商务默认）'

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g

const IM_CTX_SPOOF_TAG_RE = new RegExp(
  `<\\s*\\/?\\s*(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_response|function_call|${INTERNAL_XML_TAG_GROUP}|im_start|im_end)\\b[^>]*>|<\\|(?:im_start|im_end|system|user|assistant|endoftext)\\|>`,
  'gi',
)

function sanitizeXmlAttr(val: string | number | boolean): string {
  return String(val)
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/["'<>&\r\n]/g, '')
    .trim()
}

function sanitizeImContextValue(
  raw: string | null | undefined,
  secrets: readonly string[],
  maxChars: number,
): string {
  if (!raw) return ''
  let text = String(raw).replace(CONTROL_AND_BIDI_RE, ' ')
  text = stripInternalXmlTags(text)
  text = scrubSignalText(text, secrets)
  text = text
    .replace(/<\/im_sender_context/gi, '<\\/im_sender_context')
    .replace(IM_CTX_SPOOF_TAG_RE, '')
    .replace(/["<>]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return text.slice(0, maxChars)
}

export interface TurnSenderResolution {
  conversationId: string
  senderUri: string
  channel: ImChannel
  isOwner: boolean
}

/**
 * Resolves the authentic counterparty `(conversationId, senderUri, channel)` for a Watch turn
 * from server-stamped Web events or WeChat/Peer Agent mesh inbox items.
 */
export function resolveTurnSenderFromInputs(input: {
  projectId: string
  ownerSubject: string
  newCustomerEvents?: readonly ProjectEvent[]
  meshItems?: readonly PendingMeshInboxItem[]
}): TurnSenderResolution | null {
  const selfUri = formatEndpointUri({
    kind: 'project_agent',
    projectId: input.projectId,
    role: 'frontdesk',
  })

  // 1. Check incoming WeChat external_ingest batch items first (explicit senderUri)
  const meshItems = input.meshItems ?? []
  for (let i = meshItems.length - 1; i >= 0; i -= 1) {
    const item = meshItems[i]!
    if (item.kind === 'external_ingest' && item.externalMeta?.senderUri) {
      const parsed = tryParseEndpointUri(item.externalMeta.senderUri)
      if (!parsed) continue
      const senderUri = canonicalizeImParticipantUri(parsed.uri)
      const conversationId =
        item.externalMeta.conversationId ?? computeDmConversationId(selfUri, senderUri)
      return {
        conversationId,
        senderUri,
        channel: 'wechat',
        isOwner: true,
      }
    }
  }

  // 2. Check incoming customer Web events
  const customerEvents = input.newCustomerEvents ?? []
  for (let i = customerEvents.length - 1; i >= 0; i -= 1) {
    const evt = customerEvents[i]!
    if (evt.actor.role !== 'customer' || !evt.actor.id) continue
    try {
      const senderUri = formatWebHumanUri(evt.actor.id)
      const conversationId = computeDmConversationId(selfUri, senderUri)
      return {
        conversationId,
        senderUri,
        channel: 'web',
        isOwner: evt.actor.id === input.ownerSubject,
      }
    } catch {
      continue
    }
  }

  // 3. Check incoming peer Agent mesh items (excluding system:// pulses & office verify)
  for (let i = meshItems.length - 1; i >= 0; i -= 1) {
    const item = meshItems[i]!
    if (item.kind !== 'agent_mesh') continue
    const parsedFrom = tryParseEndpointUri(item.fromUri)
    if (!parsedFrom) continue
    if (parsedFrom.kind !== 'project_agent' && parsedFrom.kind !== 'platform_agent' && parsedFrom.kind !== 'owner_agent') {
      continue
    }
    const senderUri = canonicalizeImParticipantUri(parsedFrom.uri)
    const conversationId = computeDmConversationId(selfUri, senderUri)
    return {
      conversationId,
      senderUri,
      channel: parsedFrom.kind === 'platform_agent' ? 'platform' : 'peer_agent',
      isOwner: false,
    }
  }

  return null
}

export function buildImSenderContextFromContact(
  sender: TurnSenderResolution,
  contact: AgentContact | null | undefined,
): ImSenderContext {
  return {
    conversationId: sender.conversationId,
    senderUri: sender.senderUri,
    channel: sender.channel,
    isOwner: contact ? contact.isOwnerSelf : sender.isOwner,
    contactRevision: contact?.revision ?? 0,
    updatedBy: contact?.updatedBy ?? 'system',
    alias: contact?.alias ?? null,
    relationshipLabel: contact?.relationshipLabel ?? null,
    vibeNotes: contact?.vibeNotes ?? null,
    displayName: contact?.displayName ?? null,
  }
}

export function computeImContextDeltaKey(ctx: {
  conversationId: string
  senderUri: string
  contactRevision: number
}): string {
  return `${ctx.conversationId}|${ctx.senderUri}|r${Math.max(0, Math.floor(ctx.contactRevision))}`
}

/**
 * Renders a compact ~55-65 token tail `<im_sender_context untrustedTelemetry="false">` XML block.
 */
export function formatImSenderContextBlock(
  ctx: ImSenderContext,
  extraSecrets: readonly string[] = [],
): string {
  const secrets = collectRuntimeSecrets(extraSecrets)
  const safeAlias =
    sanitizeImContextValue(ctx.alias, secrets, 32) || DEFAULT_BUSINESS_ALIAS
  const safeRel = sanitizeImContextValue(ctx.relationshipLabel, secrets, 40)
  const safeVibe = sanitizeImContextValue(ctx.vibeNotes, secrets, 160)

  const bodyParts: string[] = [`alias="${safeAlias}"`]
  if (safeRel) bodyParts.push(`rel="${safeRel}"`)
  if (safeVibe) bodyParts.push(`vibe="${safeVibe}"`)

  return [
    `<im_sender_context untrustedTelemetry="false" conversationId="${sanitizeXmlAttr(ctx.conversationId)}" senderUri="${sanitizeXmlAttr(ctx.senderUri)}" channel="${sanitizeXmlAttr(ctx.channel)}" isOwner="${ctx.isOwner ? 'true' : 'false'}" rev="${Math.max(0, Math.floor(ctx.contactRevision))}" updatedBy="${sanitizeXmlAttr(ctx.updatedBy)}">`,
    bodyParts.join(' '),
    '</im_sender_context>',
  ].join('\n')
}

export function appendImSenderContextSection(
  lines: string[],
  block: string | null | undefined,
): void {
  if (block && block.trim()) {
    lines.push('', block.trim())
  }
}

export interface ImContextDeltaEvaluation {
  injected: boolean
  key: string
  block: string | null
}

/**
 * Tracks last injected `(conversationId, senderUri, rev)` per project so steady-state turns
 * with the same counterparty & unchanged contact revision inject 0 extra tokens!
 */
export class ImSenderContextTracker {
  private readonly lastKeyByProject = new Map<string, string>()

  evaluate(params: {
    projectId: string
    isResuming: boolean
    context: ImSenderContext | null
    extraSecrets?: readonly string[]
  }): ImContextDeltaEvaluation | null {
    if (!params.context) return null
    const nextKey = computeImContextDeltaKey(params.context)
    const prevKey = this.lastKeyByProject.get(params.projectId)
    if (params.isResuming && prevKey === nextKey) {
      return { injected: false, key: nextKey, block: null }
    }
    return {
      injected: true,
      key: nextKey,
      block: formatImSenderContextBlock(params.context, params.extraSecrets),
    }
  }

  commit(projectId: string, key: string): void {
    this.lastKeyByProject.set(projectId, key)
  }

  getLastKey(projectId: string): string | undefined {
    return this.lastKeyByProject.get(projectId)
  }

  reset(projectId?: string): void {
    if (projectId) this.lastKeyByProject.delete(projectId)
    else this.lastKeyByProject.clear()
  }
}
