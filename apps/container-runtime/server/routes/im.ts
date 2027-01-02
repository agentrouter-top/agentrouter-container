// HTTP Routes for V5.1 `AgentEvents v2` ("Agent QQ"):
// - Bridge Plane (`/api/bridge/v1/projects/:projectId/im/{contacts,conversations,conversations/:id/messages,send}`)
//   strictly authenticated via `requireBridgeAuth` + `X-Bridge-Project-Id` scope guard!
// - Customer Web Plane (`/api/container/v1/im/contacts`, `PATCH /contacts/:id`,
//   `POST /reset-owner-defaults`, `GET /contacts/:id/avatar`)
//   strictly customer-authenticated (rejects Bridge tokens with 401), strict owner isolation,
//   and safe raster-only avatar serving with `X-Content-Type-Options: nosniff`.
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  EndpointUriSchema,
  ImChannelSchema,
  ImContactKindSchema,
  ImFriendshipStatusSchema,
  formatWechatHumanUri,
  type ImChannel,
  type ImContactKind,
  type ImFriendshipStatus,
} from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../auth.ts'
import type { ExternalIngestDomain } from '../domains/external-ingest/index.ts'
import { parseWechatStoredCredentials } from '../domains/external-ingest/wechat-ilink-connector.ts'
import {
  listContacts,
  patchContactById,
  resetOwnerDefaults,
  resolveContactAvatarBytes,
  upsertContact,
} from '../domains/im/im-contacts-repo.ts'
import {
  listConversations,
  readConversationMessages,
} from '../domains/im/im-conversations-repo.ts'
import { sendImMessage } from '../domains/im/im-send-service.ts'
import {
  OpenAiCompatibleTtsSynthesizer,
  type TtsSynthesizer,
} from '../domains/im/tts-voice-service.ts'
import { HttpError } from '../errors.ts'
import {
  contentDispositionInline,
  decodePathParam,
  headerStr,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'
import {
  mintOptionalBridgeMyCard,
  tryRouteBridgeImFriends,
  tryRouteCustomerImFriends,
} from './im-friends.ts'

const BRIDGE_IM_CONTACTS_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/im\/contacts$/
const BRIDGE_IM_CONVERSATIONS_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/im\/conversations$/
const BRIDGE_IM_MESSAGES_RE =
  /^\/api\/bridge\/v1\/projects\/([^/]+)\/im\/conversations\/([^/]+)\/messages$/
const BRIDGE_IM_SEND_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/im\/send$/

const CUSTOMER_IM_CONTACTS_PATH = '/api/container/v1/im/contacts'
const CUSTOMER_IM_RESET_PATHS = new Set([
  '/api/container/v1/im/reset-owner-defaults',
  '/api/container/v1/im/contacts/reset-owner-defaults',
])
const CUSTOMER_IM_CONTACT_ITEM_RE = /^\/api\/container\/v1\/im\/contacts\/([^/]+)$/
const CUSTOMER_IM_CONTACT_AVATAR_RE = /^\/api\/container\/v1\/im\/contacts\/([^/]+)\/avatar$/

function enforceBridgeProjectScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
): string | null {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'IM')
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'IM')
  if (scopedProjectId && scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${scopedProjectId} cannot access IM for ${projectId}`,
    )
  }
  return scopedProjectId
}

function parseIntQuery(
  raw: string | null,
  fieldName: string,
  min: number,
  max: number,
): number | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const n = Number(trimmed)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'invalid_query', `${fieldName} must be an integer between ${min} and ${max}`)
  }
  return n
}

function resolvePublicBaseUrl(ctx: RouteContext, req: IncomingMessage): string | undefined {
  let publicBaseUrl: string | undefined = ctx.config.publicBaseUrl?.trim() || undefined
  if (!publicBaseUrl) {
    const rawFwdProto = headerStr(req, 'x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    if (rawFwdProto && rawFwdProto !== 'http' && rawFwdProto !== 'https') {
      throw new HttpError(400, 'invalid_public_base_url', 'Invalid X-Forwarded-Proto header')
    }
    const directHost = req.headers.host?.trim()
    if (directHost) {
      publicBaseUrl = `${rawFwdProto || 'http'}://${directHost}`
    }
  }
  return publicBaseUrl
}

async function resolveOwnerWechatUris(
  ctx: RouteContext,
  ownerSubject: string,
  externalIngest?: ExternalIngestDomain,
): Promise<Set<string>> {
  const out = new Set<string>()
  if (!externalIngest) return out
  try {
    const { rows } = await ctx.store.pool.query(
      `SELECT id, encrypted_credentials_json
       FROM external_endpoints
       WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status <> 'revoked'`,
      [ownerSubject],
    )
    for (const row of rows) {
      if (!row.encrypted_credentials_json) continue
      try {
        const raw = externalIngest.vault.decryptEndpointCredentials(
          String(row.encrypted_credentials_json),
          { endpointId: String(row.id), ownerSubject, kind: 'wechat_ilink' },
        )
        const creds = parseWechatStoredCredentials(raw)
        if (creds?.ilink_user_id) {
          out.add(formatWechatHumanUri(creds.ilink_user_id))
        }
      } catch {
        // ignore unparseable vault blob
      }
    }
  } catch {
    // non-fatal if external_endpoints table is absent in minimal tests
  }
  return out
}

export async function tryRouteBridgeIm(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  options: { externalIngest?: ExternalIngestDomain; ttsSynthesizer?: TtsSynthesizer | null } = {},
): Promise<boolean> {
  if (
    await tryRouteBridgeImFriends(ctx, method, pathname, req, res, (bridgeAuth, r, pid) => {
      enforceBridgeProjectScope(ctx, bridgeAuth, r, pid)
    })
  ) {
    return true
  }

  const contactsMatch = pathname.match(BRIDGE_IM_CONTACTS_RE)
  const convsMatch = contactsMatch ? null : pathname.match(BRIDGE_IM_CONVERSATIONS_RE)
  const msgsMatch = contactsMatch || convsMatch ? null : pathname.match(BRIDGE_IM_MESSAGES_RE)
  const sendMatch =
    contactsMatch || convsMatch || msgsMatch ? null : pathname.match(BRIDGE_IM_SEND_RE)

  const match = contactsMatch ?? convsMatch ?? msgsMatch ?? sendMatch
  if (!match) return false

  const bridgeAuth = ctx.auth.requireBridgeAuth(req)
  const projectId = decodePathParam(match[1]!)
  const scopedProjectId = enforceBridgeProjectScope(ctx, bridgeAuth, req, projectId)
  const actorId = headerStr(req, 'x-agent-id')?.trim() || 'bridge'

  if (
    (method === 'POST' || method === 'PUT') &&
    bridgeAuth.kind === 'project_lease' &&
    typeof ctx.store?.assertLeaseEpochForMutation === 'function'
  ) {
    await ctx.store.assertLeaseEpochForMutation(projectId, bridgeAuth.leaseEpoch)
  }

  if (contactsMatch) {
    const project = await ctx.store.getProjectOrThrow(projectId)
    if (method === 'GET') {
      const rawKind = url.searchParams.get('kind')?.trim()
      const kind: ImContactKind | undefined = rawKind ? ImContactKindSchema.parse(rawKind) : undefined
      const rawStatus = url.searchParams.get('friendshipStatus')?.trim()
      const friendshipStatus: ImFriendshipStatus | undefined = rawStatus
        ? ImFriendshipStatusSchema.parse(rawStatus)
        : undefined
      const includeBlocked = url.searchParams.get('includeBlocked') === 'true'
      const includeMyCard = url.searchParams.get('includeMyCard') === 'true'
      const rawContactUri = url.searchParams.get('contactUri')?.trim()
      const contactUri = rawContactUri ? EndpointUriSchema.parse(rawContactUri) : undefined
      const query = url.searchParams.get('query')?.trim() || undefined
      const limit = parseIntQuery(url.searchParams.get('limit'), 'limit', 1, 200)
      const result = await listContacts(ctx.store.pool, project.subject, {
        query,
        kind,
        friendshipStatus,
        includeBlocked,
        contactUri,
        limit,
      })
      if (includeMyCard) {
        result.myContactCard = await mintOptionalBridgeMyCard(ctx, project.subject)
      }
      sendJson(res, 200, result)
      return true
    }

    if (method === 'PUT' || method === 'POST') {
      const rawBody = await readJsonBody(req, 64 * 1024)
      const ownerWechatUris = await resolveOwnerWechatUris(
        ctx,
        project.subject,
        options.externalIngest,
      )
      const result = await upsertContact(ctx.store.pool, project.subject, rawBody, {
        updatedBy: 'agent',
        ownerWechatUris,
        storage: ctx.store.storage,
      })
      sendJson(res, result.created ? 201 : 200, result)
      return true
    }

    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (convsMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const project = await ctx.store.getProjectOrThrow(projectId)
    const rawChannel = url.searchParams.get('channel')?.trim()
    let channel: 'all' | ImChannel = 'all'
    if (rawChannel && rawChannel !== 'all') {
      channel = ImChannelSchema.parse(rawChannel)
    }
    const includeMuted = url.searchParams.get('includeMuted') === 'true'
    const limit = parseIntQuery(url.searchParams.get('limit'), 'limit', 1, 100)
    const externalIngest = options.externalIngest
    const result = await listConversations(ctx.store.pool, project.subject, projectId, {
      channel,
      includeMuted,
      limit,
      ...(externalIngest
        ? {
            checkWechatReplyWindow: async (endpointId) => {
              if (!endpointId) return false
              const rec = await externalIngest.channelAuthority.getChannelRecordById(endpointId)
              if (!rec || rec.ownerSubject !== project.subject) return false
              return externalIngest.channelReply.hasValidReplyWindow(rec)
            },
          }
        : {}),
    })
    sendJson(res, 200, result)
    return true
  }

  if (msgsMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const project = await ctx.store.getProjectOrThrow(projectId)
    const conversationId = decodePathParam(msgsMatch[2]!)
    const afterSeq = parseIntQuery(url.searchParams.get('afterSeq'), 'afterSeq', 0, 1_000_000_000)
    const limit = parseIntQuery(url.searchParams.get('limit'), 'limit', 1, 100)
    const result = await readConversationMessages(
      ctx.store.pool,
      project.subject,
      projectId,
      conversationId,
      { afterSeq, limit },
    )
    sendJson(res, 200, result)
    return true
  }

  if (sendMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const rawBody = await readJsonBody(req, 128 * 1024)
    const ttsSynthesizer =
      options.ttsSynthesizer !== undefined
        ? options.ttsSynthesizer
        : ctx.config.ttsEnabled
          ? new OpenAiCompatibleTtsSynthesizer({
              baseUrl: ctx.config.ttsBaseUrl,
              apiKey: ctx.config.ttsApiKey,
              model: ctx.config.ttsModel,
              voice: ctx.config.ttsVoice,
              timeoutMs: ctx.config.ttsTimeoutMs,
              enabled: ctx.config.ttsEnabled,
            })
          : null
    const result = await sendImMessage(
      {
        pool: ctx.store.pool,
        store: ctx.store,
        storage: ctx.store.storage,
        externalIngest: options.externalIngest,
        ttsSynthesizer,
        sameTenantPolicy: ctx.config.meshSameTenantPolicy,
        pairRateLimitPerMin: ctx.config.meshRateLimitPairPerMin,
        extraSecrets: [
          ctx.config.bridgeToken,
          ctx.config.sessionSecret,
          ...(ctx.config.operatorToken ? [ctx.config.operatorToken] : []),
          ...(ctx.config.adminToken ? [ctx.config.adminToken] : []),
          ...(ctx.config.ttsApiKey ? [ctx.config.ttsApiKey] : []),
          ...(ctx.config.imFriendCardSecret ? [ctx.config.imFriendCardSecret] : []),
        ],
      },
      {
        projectId,
        rawBody,
        caller: { kind: 'bridge', actorId, scopedProjectId },
        publicBaseUrl: resolvePublicBaseUrl(ctx, req),
      },
    )
    sendJson(res, 200, result)
    return true
  }

  return false
}

export async function tryRouteCustomerIm(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  options: { externalIngest?: ExternalIngestDomain } = {},
): Promise<boolean> {
  if (await tryRouteCustomerImFriends(ctx, customer, method, pathname, req, res)) {
    return true
  }

  const isContacts = pathname === CUSTOMER_IM_CONTACTS_PATH
  const isReset = CUSTOMER_IM_RESET_PATHS.has(pathname)
  const avatarMatch = !isContacts && !isReset ? pathname.match(CUSTOMER_IM_CONTACT_AVATAR_RE) : null
  const itemMatch =
    !isContacts && !isReset && !avatarMatch ? pathname.match(CUSTOMER_IM_CONTACT_ITEM_RE) : null

  if (!isContacts && !isReset && !avatarMatch && !itemMatch) return false

  if (ctx.auth.isBridgeRequest(req)) {
    throw new HttpError(
      401,
      'bridge_token_forbidden',
      'Customer authentication is required for IM contact settings',
    )
  }

  if (isContacts) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const rawKind = url.searchParams.get('kind')?.trim()
    const kind: ImContactKind | undefined = rawKind ? ImContactKindSchema.parse(rawKind) : undefined
    const includeBlocked = url.searchParams.get('includeBlocked') !== 'false'
    const query = url.searchParams.get('query')?.trim() || undefined
    const limit = parseIntQuery(url.searchParams.get('limit'), 'limit', 1, 200)
    const result = await listContacts(ctx.store.pool, customer.subject, {
      query,
      kind,
      includeBlocked,
      limit,
    })
    sendJson(res, 200, result)
    return true
  }

  if (isReset) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const ownerWechatUris = await resolveOwnerWechatUris(
      ctx,
      customer.subject,
      options.externalIngest,
    )
    const result = await resetOwnerDefaults(ctx.store.pool, customer.subject, { ownerWechatUris })
    sendJson(res, 200, result)
    return true
  }

  if (avatarMatch) {
    if (method !== 'GET' && method !== 'HEAD') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const contactId = decodePathParam(avatarMatch[1]!)
    const avatar = await resolveContactAvatarBytes(
      ctx.store.pool,
      ctx.store.storage,
      customer.subject,
      contactId,
    )
    res.writeHead(200, {
      'Content-Type': avatar.mimeType,
      'Content-Length': String(avatar.bytes.byteLength),
      'Content-Disposition': contentDispositionInline(avatar.filename),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, max-age=300',
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(avatar.bytes))
    return true
  }

  if (itemMatch) {
    if (method !== 'PATCH') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const contactId = decodePathParam(itemMatch[1]!)
    const rawBody = await readJsonBody(req, 64 * 1024)
    const result = await patchContactById(ctx.store.pool, customer.subject, contactId, rawBody, {
      storage: ctx.store.storage,
    })
    sendJson(res, 200, result)
    return true
  }

  return false
}
