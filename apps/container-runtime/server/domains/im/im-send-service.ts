// Unified QQ IM Send Router (`im-send-service.ts`).
// Routes text + native files + native WeChat images + read-only share links cleanly across:
//   1. `human://wechat/...` -> delegates to PR #108/#113/#115 `ExternalIngestDomain.replyExternalChannel`
//      (native files + native WeChat IMAGE bubbles + 45s/60s CDN budget + `/share/:token` fallback)
//      + writes 0-wakeup `im.outbound_message` audit row for 2-way conversation history.
//   2. `human://web/...` -> posts clean message & validated attachments to owning project stream.
//   3. `agent://project/...` / `agent://platform/...` -> delegates to PR #101 `sendMeshMessage`
//      with validated `MeshAttachmentRef[]` and optional PR #98 read-only share links.
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  ImSendRequestSchema,
  ImSendResponseSchema,
  canonicalizeImParticipantUri,
  computeDmConversationId,
  formatEndpointUri,
  formatWebHumanUri,
  formatWechatHumanUri,
  parseEndpointUri,
  tryParseEndpointUri,
  type EventAttachment,
  type ImMessageAttachment,
  type ImSendResponse,
  type MeshAttachmentRef,
  type MeshSameTenantPolicy,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import type { ExternalIngestDomain } from '../external-ingest/index.ts'
import {
  validateRequestedAttachmentTargets,
  type ValidatedAttachmentTarget,
} from '../external-ingest/channel-reply-attachments.ts'
import { scrubOutboundWechatText } from '../external-ingest/channel-reply-helpers.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import type { MeshCallerAuth } from '../signals/mesh-acl.ts'
import { getContactByPeerUri, touchContactInteraction } from './im-contacts-repo.ts'
import { ensureAgentImSchema } from './im-schema.ts'
import {
  assertImageTargetsAreVerifiedRasters,
  dedupeIds,
  mintReadOnlyShareLinksForPeer,
  resolveWechatEndpointForTarget,
} from './im-send-helpers.ts'

export interface SendImMessageDeps {
  pool: Pool
  store: ContainerStore
  storage?: SandboxStorage
  externalIngest?: ExternalIngestDomain
  sameTenantPolicy?: MeshSameTenantPolicy
  pairRateLimitPerMin?: number
  extraSecrets?: readonly string[]
  now?: () => Date
}

export interface SendImMessageInput {
  projectId: string
  rawBody: unknown
  caller: MeshCallerAuth
  publicBaseUrl?: string | null
}

async function resolveConversationCounterparty(
  pool: Pool,
  ownerSubject: string,
  projectId: string,
  selfUri: string,
  conversationId: string,
): Promise<{ toUri: string; endpointId: string | null } | null> {
  const webUri = formatWebHumanUri(ownerSubject)
  if (computeDmConversationId(selfUri, webUri) === conversationId) {
    return { toUri: webUri, endpointId: null }
  }

  const projectPrefix = `agent://project/${projectId}/%`
  const sigRes = await pool.query(
    `SELECT topic, from_uri, to_uri, sender_uri, payload_json
     FROM platform_signals
     WHERE subject = $1 AND conversation_id = $2
       AND (project_id = $3 OR from_uri LIKE $4 OR to_uri LIKE $4)
     ORDER BY seq DESC
     LIMIT 1`,
    [ownerSubject, conversationId, projectId, projectPrefix],
  )
  const sig = sigRes.rows[0]
  if (sig) {
    const payload =
      sig.payload_json && typeof sig.payload_json === 'object' && !Array.isArray(sig.payload_json)
        ? (sig.payload_json as Record<string, unknown>)
        : {}
    const endpointId =
      typeof payload.replyEndpointId === 'string'
        ? payload.replyEndpointId
        : typeof payload.endpointId === 'string'
          ? payload.endpointId
          : null
    const accept = (raw: string | null, rejectSystemFrom = false) => {
      if (!raw) return null
      const parsed = tryParseEndpointUri(raw)
      if (!parsed) return null
      if (rejectSystemFrom && (parsed.kind === 'external_source' || parsed.kind === 'system')) {
        return null
      }
      const canonical = canonicalizeImParticipantUri(raw)
      if (canonical === selfUri || computeDmConversationId(selfUri, canonical) !== conversationId) {
        return null
      }
      return { toUri: canonical, endpointId }
    }
    const found =
      accept(sig.sender_uri ? String(sig.sender_uri) : null) ??
      accept(sig.from_uri ? String(sig.from_uri) : null, true) ??
      accept(sig.to_uri ? String(sig.to_uri) : null)
    if (found) return found
  }

  const contactsRes = await pool.query(
    `SELECT contact_uri, transport_endpoint_id FROM agent_contacts WHERE owner_subject = $1`,
    [ownerSubject],
  )
  for (const row of contactsRes.rows) {
    const uri = String(row.contact_uri)
    if (!tryParseEndpointUri(uri)) continue
    if (computeDmConversationId(selfUri, uri) === conversationId) {
      return {
        toUri: canonicalizeImParticipantUri(uri),
        endpointId: row.transport_endpoint_id ? String(row.transport_endpoint_id) : null,
      }
    }
  }

  return null
}

export async function sendImMessage(
  deps: SendImMessageDeps,
  input: SendImMessageInput,
): Promise<ImSendResponse> {
  const parsed = ImSendRequestSchema.parse(input.rawBody ?? {})
  const projectId = input.projectId.trim()
  if (parsed.projectId && parsed.projectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Request projectId "${parsed.projectId}" does not match route projectId "${projectId}"`,
    )
  }
  if (
    input.caller.kind === 'bridge' &&
    input.caller.scopedProjectId &&
    input.caller.scopedProjectId !== projectId
  ) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${input.caller.scopedProjectId} cannot send IM on behalf of ${projectId}`,
    )
  }

  await ensureAgentImSchema(deps.pool)
  const project = await deps.store.getProjectOrThrow(projectId)
  const ownerSubject = project.subject
  const selfUri = formatEndpointUri({ kind: 'project_agent', projectId, role: parsed.fromRole })

  let canonicalToUri: string
  let resolvedEndpointHint: string | null = parsed.endpointId ?? null
  if (parsed.toUri) {
    canonicalToUri = canonicalizeImParticipantUri(parsed.toUri)
    const expectedConvId = computeDmConversationId(selfUri, canonicalToUri)
    if (parsed.conversationId && parsed.conversationId !== expectedConvId) {
      throw new HttpError(
        400,
        'conversation_uri_mismatch',
        `Provided conversationId does not match (selfUri, toUri) window`,
      )
    }
  } else {
    const resolved = await resolveConversationCounterparty(
      deps.pool,
      ownerSubject,
      projectId,
      selfUri,
      parsed.conversationId!,
    )
    if (!resolved) {
      throw new HttpError(
        404,
        'conversation_not_found',
        `Conversation not found or has no resolvable recipient: ${parsed.conversationId}`,
      )
    }
    canonicalToUri = resolved.toUri
    if (!resolvedEndpointHint && resolved.endpointId) {
      resolvedEndpointHint = resolved.endpointId
    }
  }

  const conversationId = computeDmConversationId(selfUri, canonicalToUri)
  const contact = await getContactByPeerUri(deps.pool, ownerSubject, canonicalToUri)
  if (contact?.blocked) {
    throw new HttpError(403, 'im_contact_blocked', 'Recipient contact is blocked')
  }

  const parsedTo = parseEndpointUri(canonicalToUri)
  const isWechatTarget = parsedTo.kind === 'human_actor' && parsedTo.channel === 'wechat'
  const isWebTarget = parsedTo.kind === 'human_actor' && parsedTo.channel === 'web'
  const isPeerTarget = parsedTo.kind === 'project_agent' || parsedTo.kind === 'platform_agent'
  if (!isWechatTarget && !isWebTarget && !isPeerTarget) {
    throw new HttpError(
      400,
      'unsupported_im_recipient',
      `IM sending is not supported for target endpoint kind "${parsedTo.kind}"`,
    )
  }
  if (isWebTarget && parsedTo.actorId !== ownerSubject) {
    throw new HttpError(403, 'forbidden', 'Cannot send Web IM message to a different tenant subject')
  }

  // Resolve & verify WeChat endpoint + re-check blocked status on actual decrypted recipient BEFORE reading any storage bytes
  let verifiedWechatEndpointId: string | null = null
  if (isWechatTarget) {
    if (!deps.externalIngest) {
      throw new HttpError(
        503,
        'external_ingest_unavailable',
        'WeChat channel service is not enabled on this server',
      )
    }
    const resolvedWx = await resolveWechatEndpointForTarget(
      deps.pool,
      deps.externalIngest,
      ownerSubject,
      parsedTo.actorId,
      resolvedEndpointHint,
      contact?.transportEndpointId,
    )
    const verifiedUri = formatWechatHumanUri(resolvedWx.verifiedIlinkUserId)
    const verifiedContact =
      verifiedUri === canonicalToUri
        ? contact
        : await getContactByPeerUri(deps.pool, ownerSubject, verifiedUri)
    if (verifiedContact?.blocked) {
      throw new HttpError(403, 'im_contact_blocked', 'Recipient contact is blocked')
    }
    verifiedWechatEndpointId = resolvedWx.endpointId
  }

  const extraSecrets = deps.extraSecrets ?? []
  const scrubbedTextRes = parsed.text
    ? scrubOutboundWechatText(parsed.text, extraSecrets)
    : { text: '', scrubApplied: false }
  const cleanText = scrubbedTextRes.text
  const nowIso = (deps.now ?? (() => new Date()))().toISOString()

  const combinedFileIds = dedupeIds([parsed.attachFileIds, parsed.attachImageFileIds])
  const explicitImageIds = dedupeIds([parsed.attachImageFileIds])
  const attachArtifactIds = dedupeIds([parsed.attachArtifactIds])
  const manualReleaseActive = project.deliveryReleaseMode === 'manual_release'

  // Pre-validate explicit `attachImageFileIds` across ALL transports (extension + bounded size before any disk read)
  let preValidatedTargets: ValidatedAttachmentTarget[] = []
  if (combinedFileIds.length > 0 || attachArtifactIds.length > 0) {
    preValidatedTargets = await validateRequestedAttachmentTargets({
      pool: deps.pool,
      projectId,
      manualReleaseActive,
      attachArtifactIds,
      attachFileIds: combinedFileIds,
      maxAttachments: 5,
    })
    await assertImageTargetsAreVerifiedRasters({
      imageFileIds: explicitImageIds,
      targets: preValidatedTargets,
      projectId,
      ownerSubject,
      isWechatTarget,
      fallbackToShareLink: parsed.fallbackToShareLink !== false,
      storage: deps.storage,
      store: deps.store,
    })
  }

  // ---- Route 1: WeChat (`human://wechat/<encIlinkUserId>`) -----------------------------------------------
  if (isWechatTarget && verifiedWechatEndpointId && deps.externalIngest) {
    const endpointId = verifiedWechatEndpointId
    const replyRes = await deps.externalIngest.replyExternalChannel({
      endpointId,
      rawBody: {
        projectId,
        text: cleanText,
        ...(combinedFileIds.length > 0 ? { attachFileIds: combinedFileIds } : {}),
        ...(attachArtifactIds.length > 0 ? { attachArtifactIds } : {}),
        ...(parsed.shareArtifactIds?.length ? { shareArtifactIds: parsed.shareArtifactIds } : {}),
        ...(parsed.shareFileIds?.length ? { shareFileIds: parsed.shareFileIds } : {}),
        fallbackToShareLink: parsed.fallbackToShareLink,
        ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
      },
      scopedProjectId: input.caller.kind === 'bridge' ? input.caller.scopedProjectId : null,
      publicBaseUrl: input.publicBaseUrl,
    })

    const attachments: ImMessageAttachment[] = replyRes.attachments.map((att) => ({
      kind: att.mediaKind === 'image' ? 'image' : 'file',
      fileId: att.fileId,
      ...(att.artifactId ? { artifactId: att.artifactId } : {}),
      filename: att.filename,
      mimeType: att.mediaKind === 'image' ? 'image/*' : 'application/octet-stream',
      bytes: att.bytes ?? 0,
      ...(att.shareUrl ? { shareUrl: att.shareUrl } : {}),
      deliveryMode:
        att.mode === 'native_attachment' && att.mediaKind === 'image'
          ? 'native_image'
          : att.mode,
    }))

    // Record 0-wakeup scrubbed audit row in `platform_signals` for 2-way conversation history
    const sigId = `sig_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const idemKey = parsed.idempotencyKey ? `im_out:${ownerSubject}:${parsed.idempotencyKey}` : null
    const auditPreview = cleanText.slice(0, 1000) || (attachments.length > 0 ? `[发送 ${attachments.length} 个附件]` : '[已发送]')
    const insertRes = await deps.pool.query(
      `INSERT INTO platform_signals (
         id, topic, severity, status, source, project_id, subject,
         actor_role, actor_id, title, summary, payload_json,
         untrusted_telemetry, scrub_applied, idempotency_key,
         from_uri, to_uri, conversation_id, sender_uri, wakeup_policy, trust_level,
         created_at, updated_at
       ) VALUES (
         $1, 'im.outbound_message', 'info', 'acked', 'agent_mcp', $2, $3,
         'agent', $4, 'IM 出站消息', $5, $6::jsonb,
         TRUE, $7, $8,
         $9, $10, $11, $9, 'passive_index', 'trusted_project',
         date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
       )${idemKey ? ' ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING' : ''}
       RETURNING id, seq`,
      [
        sigId,
        projectId,
        ownerSubject,
        input.caller.actorId ?? selfUri,
        auditPreview,
        JSON.stringify({
          channel: 'wechat',
          endpointId,
          textPreview: cleanText.slice(0, 1000),
          attachments,
          sharedLinks: replyRes.sharedLinks,
        }),
        scrubbedTextRes.scrubApplied || replyRes.scrubApplied,
        idemKey,
        selfUri,
        canonicalToUri,
        conversationId,
      ],
    )
    const auditRow = insertRes.rows[0]
    await touchContactInteraction(deps.pool, ownerSubject, canonicalToUri)

    return ImSendResponseSchema.parse({
      ok: true,
      channel: 'wechat',
      conversationId,
      fromUri: selfUri,
      toUri: canonicalToUri,
      messageId: auditRow ? String(auditRow.id) : sigId,
      ...(auditRow ? { seq: Number(auditRow.seq) } : {}),
      endpointId,
      deduplicated: replyRes.deduplicated,
      scrubApplied: scrubbedTextRes.scrubApplied || replyRes.scrubApplied,
      attachments,
      sharedLinks: replyRes.sharedLinks,
      deliveredAt: replyRes.deliveredAt,
    })
  }

  // ---- Route 2: Web Project Stream (`human://web/<encSubject>`) -----------------------------------------
  if (isWebTarget) {
    const webAttachments: EventAttachment[] = preValidatedTargets.map((t) => ({
      fileId: t.fileId,
      filename: t.filename,
      mimeType: t.mimeType,
      bytes: t.bytes,
      kind: 'file',
    }))
    const sharedLinks = await mintReadOnlyShareLinksForPeer({
      pool: deps.pool,
      store: deps.store,
      projectId,
      ownerSubject,
      manualReleaseActive,
      shareArtifactIds: parsed.shareArtifactIds ?? [],
      shareFileIds: parsed.shareFileIds ?? [],
      publicBaseUrl: input.publicBaseUrl,
    })
    const linkLines =
      sharedLinks.length > 0
        ? `\n\n${sharedLinks.map((l) => `• ${l.title}: ${l.url}`).join('\n')}`
        : ''
    const body =
      `${cleanText}${linkLines}`.trim() ||
      (webAttachments.length > 0 ? `已发送 ${webAttachments.length} 个文件。` : '已发送。')

    const posted = await deps.store.postAgentEvent(projectId, input.caller.actorId ?? undefined, {
      ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
      actor: { agentRole: parsed.fromRole },
      payload: {
        kind: 'text',
        body,
        format: 'markdown',
        attachments: webAttachments,
        meta: {
          imChannel: 'web',
          senderUri: selfUri,
          recipientUri: canonicalToUri,
          conversationId,
        },
      },
    })
    await touchContactInteraction(deps.pool, ownerSubject, canonicalToUri)

    const outAttachments: ImMessageAttachment[] = preValidatedTargets.map((t) => ({
      kind: explicitImageIds.includes(t.fileId) || t.mimeType.startsWith('image/') ? 'image' : 'file',
      fileId: t.fileId,
      ...(t.artifactId ? { artifactId: t.artifactId } : {}),
      filename: t.filename,
      mimeType: t.mimeType,
      bytes: t.bytes,
      deliveryMode: 'web_attachment',
    }))

    return ImSendResponseSchema.parse({
      ok: true,
      channel: 'web',
      conversationId,
      fromUri: selfUri,
      toUri: canonicalToUri,
      messageId: posted.event.id,
      seq: posted.event.seq,
      deduplicated: posted.deduplicated,
      scrubApplied: scrubbedTextRes.scrubApplied,
      attachments: outAttachments,
      sharedLinks,
      deliveredAt: posted.event.createdAt || nowIso,
    })
  }

  // ---- Route 3: Peer Agent / Platform Agent (`agent://project/*` or `agent://platform/*`) ---------------
  if (parsedTo.kind === 'project_agent' || parsedTo.kind === 'platform_agent') {
    const meshAttachments: MeshAttachmentRef[] = preValidatedTargets.map((t) => ({
      kind: t.artifactId ? 'artifact' : 'sandbox_file',
      fileId: t.fileId,
      ...(t.artifactId ? { artifactId: t.artifactId } : {}),
      projectId,
      relPath: t.path,
      filename: t.filename,
      mimeType: t.mimeType,
      bytes: t.bytes,
      ...(t.sha256 ? { sha256: t.sha256 } : {}),
    }))
    const sharedLinks = await mintReadOnlyShareLinksForPeer({
      pool: deps.pool,
      store: deps.store,
      projectId,
      ownerSubject,
      manualReleaseActive,
      shareArtifactIds: parsed.shareArtifactIds ?? [],
      shareFileIds: parsed.shareFileIds ?? [],
      publicBaseUrl: input.publicBaseUrl,
    })

    const meshSummary =
      cleanText.slice(0, 2000) ||
      (meshAttachments.length > 0
        ? `分享了 ${meshAttachments.length} 个文件引用`
        : sharedLinks.length > 0
          ? `分享了 ${sharedLinks.length} 个只读交付链接`
          : '协作消息')
    const meshTitle = meshSummary.replace(/[\r\n]+/g, ' ').slice(0, 80) || '协作消息'

    const meshRes = await sendMeshMessage(
      deps.pool,
      {
        fromUri: selfUri,
        toUri: canonicalToUri,
        topic: parsed.replyToSignalId ? 'agent.mesh_reply' : 'agent.mesh_message',
        severity: 'medium',
        title: meshTitle,
        summary: meshSummary,
        payload: {
          imChannel: parsedTo.kind === 'platform_agent' ? 'platform' : 'peer_agent',
          conversationId,
          ...(sharedLinks.length > 0
            ? {
                sharedLinks: sharedLinks.map((l) => ({
                  artifactId: l.artifactId,
                  title: l.title,
                  url: l.url,
                })),
              }
            : {}),
        },
        attachments: meshAttachments,
        ...(parsed.traceId ? { traceId: parsed.traceId } : {}),
        ...(parsed.replyToSignalId ? { replyToSignalId: parsed.replyToSignalId } : {}),
        expectReply: parsed.expectReply,
        wakeupPolicy: 'when_idle',
        ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
      },
      {
        caller: input.caller,
        eventsBus: deps.store.eventsBus,
        sameTenantPolicy: deps.sameTenantPolicy,
        pairRateLimitPerMin: deps.pairRateLimitPerMin,
        conversationId,
        senderUri: selfUri,
      },
    )
    await touchContactInteraction(deps.pool, ownerSubject, canonicalToUri)

    const outAttachments: ImMessageAttachment[] = preValidatedTargets.map((t) => ({
      kind: explicitImageIds.includes(t.fileId) || t.mimeType.startsWith('image/') ? 'image' : 'file',
      fileId: t.fileId,
      ...(t.artifactId ? { artifactId: t.artifactId } : {}),
      filename: t.filename,
      mimeType: t.mimeType,
      bytes: t.bytes,
      deliveryMode: 'mesh_ref',
    }))

    return ImSendResponseSchema.parse({
      ok: true,
      channel: parsedTo.kind === 'platform_agent' ? 'platform' : 'peer_agent',
      conversationId,
      fromUri: selfUri,
      toUri: canonicalToUri,
      messageId: meshRes.signal.id,
      seq: meshRes.signal.seq,
      signalId: meshRes.signal.id,
      deliveryId: meshRes.delivery.id,
      traceId: meshRes.traceId,
      deduplicated: meshRes.deduplicated,
      scrubApplied: scrubbedTextRes.scrubApplied || meshRes.signal.scrubApplied,
      attachments: outAttachments,
      sharedLinks,
      deliveredAt: meshRes.signal.createdAt || nowIso,
    })
  }

  throw new HttpError(
    400,
    'unsupported_im_recipient',
    `IM sending is not supported for target endpoint kind "${parsedTo.kind}"`,
  )
}
