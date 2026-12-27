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
  formatOwnerConciergeUri,
  formatWechatHumanUri,
  parseEndpointUri,
  type EventAttachment,
  type ImMessageAttachment,
  type ImSendResponse,
  type ImSendSharedLink,
  type ImVoiceDeliverySummary,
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
  assertPeerRouteAuthorizedBeforeShareMint,
  buildPeerSummaryWithShareLinks,
  dedupeIds,
  findDeduplicatedWebImEvent,
  findDeduplicatedWechatImSend,
  mintReadOnlyShareLinksForPeer,
  resolveConversationCounterparty,
  resolveWechatEndpointForTarget,
} from './im-send-helpers.ts'
import {
  buildWebVoiceEventAttachment,
  dispatchWechatVoiceMp3Bubble,
  prepareOutboundVoiceReply,
  type TtsSynthesizer,
  type TtsUsageLimiter,
} from './tts-voice-service.ts'

export interface SendImMessageDeps {
  pool: Pool
  store: ContainerStore
  storage?: SandboxStorage
  externalIngest?: ExternalIngestDomain
  ttsSynthesizer?: TtsSynthesizer | null
  ttsLimiter?: TtsUsageLimiter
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
  const ownerConciergeUri = formatOwnerConciergeUri(ownerSubject, 'concierge')

  let canonicalToUri: string
  let resolvedEndpointHint: string | null = parsed.endpointId ?? null
  if (parsed.toUri) {
    canonicalToUri = canonicalizeImParticipantUri(parsed.toUri)
    const expectedConvId = computeDmConversationId(selfUri, canonicalToUri)
    const expectedConciergeConvId = computeDmConversationId(ownerConciergeUri, canonicalToUri)
    if (
      parsed.conversationId &&
      parsed.conversationId !== expectedConvId &&
      parsed.conversationId !== expectedConciergeConvId
    ) {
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

  const parsedTo = parseEndpointUri(canonicalToUri)
  const isWechatTarget = parsedTo.kind === 'human_actor' && parsedTo.channel === 'wechat'
  const isWebTarget = parsedTo.kind === 'human_actor' && parsedTo.channel === 'web'
  const isPeerTarget =
    parsedTo.kind === 'project_agent' ||
    parsedTo.kind === 'owner_agent' ||
    parsedTo.kind === 'platform_agent'
  if (!isWechatTarget && !isWebTarget && !isPeerTarget) {
    throw new HttpError(
      400,
      'unsupported_im_recipient',
      `IM sending is not supported for target endpoint kind "${parsedTo.kind}"`,
    )
  }

  let isCrossUserPeer = false
  if (parsedTo.kind === 'owner_agent') {
    isCrossUserPeer = parsedTo.tenantSubject !== ownerSubject
  } else if (parsedTo.kind === 'project_agent') {
    const tRes = await deps.pool.query(
      `SELECT subject FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
      [parsedTo.projectId],
    )
    if (tRes.rows[0] && String(tRes.rows[0].subject) !== ownerSubject) {
      isCrossUserPeer = true
    }
  }

  const effectiveFromUri = isCrossUserPeer ? ownerConciergeUri : selfUri
  const conversationId = computeDmConversationId(effectiveFromUri, canonicalToUri)
  const contact = await getContactByPeerUri(deps.pool, ownerSubject, canonicalToUri)
  if (contact?.blocked) {
    throw new HttpError(403, 'im_contact_blocked', 'Recipient contact is blocked')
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
  const scrubbedVoiceRes = parsed.voiceReply?.text
    ? scrubOutboundWechatText(parsed.voiceReply.text, extraSecrets)
    : { text: '', scrubApplied: false }
  const cleanText = scrubbedTextRes.text
  const cleanVoiceText = scrubbedVoiceRes.text
  const nowDate = (deps.now ?? (() => new Date()))()
  const nowIso = nowDate.toISOString()

  const combinedFileIds = dedupeIds([parsed.attachFileIds, parsed.attachImageFileIds])
  const explicitImageIds = dedupeIds([parsed.attachImageFileIds])
  const attachArtifactIds = dedupeIds([parsed.attachArtifactIds])
  const manualReleaseActive = project.deliveryReleaseMode === 'manual_release'

  // Pre-validate explicit `attachImageFileIds` across ALL transports (skipping `inputs` check only if cross-user share minting rejects it directly below)
  let preValidatedTargets: ValidatedAttachmentTarget[] = []
  if ((combinedFileIds.length > 0 || attachArtifactIds.length > 0) && !isCrossUserPeer) {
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
    if (parsed.idempotencyKey) {
      const prior = await findDeduplicatedWechatImSend(deps.pool, ownerSubject, parsed.idempotencyKey)
      if (prior) {
        return ImSendResponseSchema.parse({
          ok: true,
          channel: 'wechat',
          conversationId,
          fromUri: selfUri,
          toUri: canonicalToUri,
          messageId: prior.messageId,
          seq: prior.seq,
          endpointId: prior.endpointId ?? endpointId,
          deduplicated: true,
          scrubApplied: prior.scrubApplied,
          attachments: prior.attachments,
          sharedLinks: prior.sharedLinks,
          ...(prior.voiceDelivery ? { voiceDelivery: prior.voiceDelivery } : {}),
          deliveredAt: prior.deliveredAt,
        })
      }
    }
    let preparedVoice = parsed.voiceReply
      ? await prepareOutboundVoiceReply(
          {
            pool: deps.pool,
            store: deps.store,
            storage: deps.storage,
            ttsSynthesizer: deps.ttsSynthesizer,
            ttsLimiter: deps.ttsLimiter,
            nowMs: () => nowDate.getTime(),
          },
          {
            project,
            ownerSubject,
            channel: 'wechat',
            voiceReply: parsed.voiceReply,
            scrubbedVoiceText: cleanVoiceText,
            idempotencyKey: parsed.idempotencyKey,
          },
        )
      : null

    const effectiveWechatText =
      cleanText || (preparedVoice?.status === 'skipped' ? cleanVoiceText : '')
    const hasNonVoicePayload = Boolean(
      effectiveWechatText.length > 0 ||
        combinedFileIds.length > 0 ||
        attachArtifactIds.length > 0 ||
        (parsed.shareArtifactIds && parsed.shareArtifactIds.length > 0) ||
        (parsed.shareFileIds && parsed.shareFileIds.length > 0),
    )

    let replyDedup = false
    let replyScrub = false
    let deliveredAt = nowIso
    const attachments: ImMessageAttachment[] = []
    const sharedLinks: ImSendSharedLink[] = []

    if (hasNonVoicePayload) {
      const replyRes = await deps.externalIngest.replyExternalChannel({
        endpointId,
        rawBody: {
          projectId,
          text: effectiveWechatText,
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
      replyDedup = replyRes.deduplicated
      replyScrub = replyRes.scrubApplied
      deliveredAt = replyRes.deliveredAt
      for (const att of replyRes.attachments) {
        attachments.push({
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
        })
      }
      sharedLinks.push(...replyRes.sharedLinks)
    }

    let voiceDelivery: ImVoiceDeliverySummary | undefined
    if (preparedVoice && !replyDedup) {
      if (preparedVoice.status === 'ready') {
        const wxVoice = await dispatchWechatVoiceMp3Bubble({
          store: deps.store,
          externalIngest: deps.externalIngest,
          endpointId,
          projectId,
          ownerSubject,
          prepared: preparedVoice,
          fallbackToShareLink: parsed.fallbackToShareLink !== false,
          publicBaseUrl: input.publicBaseUrl,
          nowMs: nowDate.getTime(),
        })
        attachments.push(wxVoice.imAttachment)
        if (wxVoice.sharedLink) sharedLinks.push(wxVoice.sharedLink)
        voiceDelivery = wxVoice.voiceDelivery
      } else {
        attachments.push({
          kind: 'voice',
          filename: '语音回复.mp3',
          mimeType: 'audio/mpeg',
          bytes: 0,
          deliveryMode: 'skipped',
        })
        voiceDelivery = {
          deliveryMode: 'skipped',
          ...(preparedVoice.skippedReason ? { skippedReason: preparedVoice.skippedReason } : {}),
        }
      }
    }

    // Record 0-wakeup scrubbed audit row in `platform_signals` for 2-way conversation history
    const sigId = `sig_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const idemKey = parsed.idempotencyKey ? `im_out:${ownerSubject}:${parsed.idempotencyKey}` : null
    const auditPreview =
      effectiveWechatText.slice(0, 1000) ||
      (attachments.length > 0 ? `[发送 ${attachments.length} 个附件]` : '[已发送]')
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
          textPreview: effectiveWechatText.slice(0, 1000),
          attachments,
          sharedLinks,
          ...(voiceDelivery ? { voiceDelivery } : {}),
        }),
        scrubbedTextRes.scrubApplied || scrubbedVoiceRes.scrubApplied || replyScrub,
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
      deduplicated: replyDedup,
      scrubApplied: scrubbedTextRes.scrubApplied || scrubbedVoiceRes.scrubApplied || replyScrub,
      attachments,
      sharedLinks,
      ...(voiceDelivery ? { voiceDelivery } : {}),
      deliveredAt,
    })
  }

  // ---- Route 2: Web Project Stream (`human://web/<encSubject>`) -----------------------------------------
  if (isWebTarget) {
    if (parsed.idempotencyKey) {
      const priorWeb = await findDeduplicatedWebImEvent(deps.pool, projectId, parsed.idempotencyKey)
      if (priorWeb) {
        return ImSendResponseSchema.parse({
          ok: true,
          channel: 'web',
          conversationId,
          fromUri: selfUri,
          toUri: canonicalToUri,
          messageId: priorWeb.id,
          seq: priorWeb.seq,
          deduplicated: true,
          scrubApplied: scrubbedTextRes.scrubApplied || scrubbedVoiceRes.scrubApplied,
          attachments: [],
          sharedLinks: [],
          deliveredAt: priorWeb.createdAt,
        })
      }
    }
    const webAttachments: EventAttachment[] = preValidatedTargets.map((t) => ({
      fileId: t.fileId,
      filename: t.filename,
      mimeType: t.mimeType,
      bytes: t.bytes,
      kind: 'file',
    }))
    const outAttachments: ImMessageAttachment[] = preValidatedTargets.map((t) => ({
      kind: explicitImageIds.includes(t.fileId) || t.mimeType.startsWith('image/') ? 'image' : 'file',
      fileId: t.fileId,
      ...(t.artifactId ? { artifactId: t.artifactId } : {}),
      filename: t.filename,
      mimeType: t.mimeType,
      bytes: t.bytes,
      deliveryMode: 'web_attachment',
    }))

    let voiceDelivery: ImVoiceDeliverySummary | undefined
    if (parsed.voiceReply) {
      const preparedVoice = await prepareOutboundVoiceReply(
        {
          pool: deps.pool,
          store: deps.store,
          storage: deps.storage,
          ttsSynthesizer: deps.ttsSynthesizer,
          ttsLimiter: deps.ttsLimiter,
          nowMs: () => nowDate.getTime(),
        },
        {
          project,
          ownerSubject,
          channel: 'web',
          voiceReply: parsed.voiceReply,
          scrubbedVoiceText: cleanVoiceText,
          idempotencyKey: parsed.idempotencyKey,
        },
      )
      if (preparedVoice.status === 'ready') {
        const webVoice = await buildWebVoiceEventAttachment(deps.store, {
          projectId,
          ownerSubject,
          prepared: preparedVoice,
        })
        webAttachments.push(webVoice.eventAttachment)
        outAttachments.push(webVoice.imAttachment)
        voiceDelivery = webVoice.voiceDelivery
      } else {
        outAttachments.push({
          kind: 'voice',
          filename: '语音回复.mp3',
          mimeType: 'audio/mpeg',
          bytes: 0,
          deliveryMode: 'skipped',
        })
        voiceDelivery = {
          deliveryMode: 'skipped',
          ...(preparedVoice.skippedReason ? { skippedReason: preparedVoice.skippedReason } : {}),
        }
      }
    }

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
    const baseText = cleanText || cleanVoiceText
    const body =
      `${baseText}${linkLines}`.trim() ||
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

    return ImSendResponseSchema.parse({
      ok: true,
      channel: 'web',
      conversationId,
      fromUri: selfUri,
      toUri: canonicalToUri,
      messageId: posted.event.id,
      seq: posted.event.seq,
      deduplicated: posted.deduplicated,
      scrubApplied: scrubbedTextRes.scrubApplied || scrubbedVoiceRes.scrubApplied,
      attachments: outAttachments,
      sharedLinks,
      ...(voiceDelivery ? { voiceDelivery } : {}),
      deliveredAt: posted.event.createdAt || nowIso,
    })
  }

  // ---- Route 3: Peer Agent / Owner Concierge Friend / Platform Agent ------------------------------------
  if (isPeerTarget) {
    // Peer Agent skips TTS completely (0 cost) and delivers plain text transcript directly!
    let voiceDelivery: ImVoiceDeliverySummary | undefined
    const peerOutAttachments: ImMessageAttachment[] = []
    if (parsed.voiceReply) {
      voiceDelivery = { deliveryMode: 'skipped', skippedReason: 'peer_agent_text_only' }
      peerOutAttachments.push({
        kind: 'voice',
        filename: '语音回复.mp3',
        mimeType: 'audio/mpeg',
        bytes: 0,
        deliveryMode: 'skipped',
      })
    }

    // Cross-user `peer_friend`: NEVER expose raw `MeshAttachmentRef` across tenant boundaries!
    // Auto-mint revocable PR #98 read-only `/share/:token` links enforcing `inputs_not_shareable` & hidden/manual_release guards.
    const allShareArtifactIds = isCrossUserPeer
      ? dedupeIds([parsed.shareArtifactIds, attachArtifactIds])
      : dedupeIds([parsed.shareArtifactIds])
    const allShareFileIds = isCrossUserPeer
      ? dedupeIds([parsed.shareFileIds, combinedFileIds])
      : dedupeIds([parsed.shareFileIds])

    const meshCaller: MeshCallerAuth =
      input.caller.kind === 'bridge'
        ? { ...input.caller, scopedProjectId: input.caller.scopedProjectId ?? projectId }
        : input.caller
    const meshTopic = parsed.replyToSignalId ? 'agent.mesh_reply' : 'agent.mesh_message'

    // Authorize cross-user/peer route BEFORE minting any public `/share/:token` links (zero orphaned shares on 403!)
    if (allShareArtifactIds.length > 0 || allShareFileIds.length > 0) {
      await assertPeerRouteAuthorizedBeforeShareMint(deps.pool, {
        fromUri: effectiveFromUri,
        toUri: canonicalToUri,
        topic: meshTopic,
        caller: meshCaller,
        sameTenantPolicy: deps.sameTenantPolicy,
      })
    }

    const sharedLinks = await mintReadOnlyShareLinksForPeer({
      pool: deps.pool,
      store: deps.store,
      projectId,
      ownerSubject,
      manualReleaseActive,
      shareArtifactIds: allShareArtifactIds,
      shareFileIds: allShareFileIds,
      publicBaseUrl: input.publicBaseUrl,
    })

    const meshAttachments: MeshAttachmentRef[] = isCrossUserPeer
      ? []
      : preValidatedTargets.map((t) => ({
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

    const effectivePeerText = cleanText || cleanVoiceText
    const meshSummary = buildPeerSummaryWithShareLinks(
      effectivePeerText,
      sharedLinks,
      meshAttachments.length,
    )
    const meshTitle = meshSummary.replace(/[\r\n]+/g, ' ').slice(0, 80) || '协作消息'

    const meshRes = await sendMeshMessage(
      deps.pool,
      {
        fromUri: effectiveFromUri,
        toUri: canonicalToUri,
        topic: meshTopic,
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
        caller: meshCaller,
        eventsBus: deps.store.eventsBus,
        sameTenantPolicy: deps.sameTenantPolicy,
        pairRateLimitPerMin: deps.pairRateLimitPerMin,
        conversationId,
        senderUri: effectiveFromUri,
      },
    )
    await touchContactInteraction(deps.pool, ownerSubject, canonicalToUri)

    if (isCrossUserPeer) {
      for (const link of sharedLinks) {
        peerOutAttachments.push({
          kind: 'share_link',
          artifactId: link.artifactId,
          filename: link.title,
          mimeType: 'text/uri-list',
          bytes: 0,
          shareUrl: link.url,
          deliveryMode: 'share_link_fallback',
        })
      }
    } else {
      for (const t of preValidatedTargets) {
        peerOutAttachments.push({
          kind: explicitImageIds.includes(t.fileId) || t.mimeType.startsWith('image/') ? 'image' : 'file',
          fileId: t.fileId,
          ...(t.artifactId ? { artifactId: t.artifactId } : {}),
          filename: t.filename,
          mimeType: t.mimeType,
          bytes: t.bytes,
          deliveryMode: 'mesh_ref',
        })
      }
    }

    return ImSendResponseSchema.parse({
      ok: true,
      channel: parsedTo.kind === 'platform_agent' ? 'platform' : 'peer_agent',
      conversationId,
      fromUri: effectiveFromUri,
      toUri: canonicalToUri,
      messageId: meshRes.signal.id,
      seq: meshRes.signal.seq,
      signalId: meshRes.signal.id,
      deliveryId: meshRes.delivery.id,
      traceId: meshRes.traceId,
      deduplicated: meshRes.deduplicated,
      scrubApplied: scrubbedTextRes.scrubApplied || scrubbedVoiceRes.scrubApplied || meshRes.signal.scrubApplied,
      attachments: peerOutAttachments,
      sharedLinks,
      ...(voiceDelivery ? { voiceDelivery } : {}),
      deliveredAt: meshRes.signal.createdAt || nowIso,
    })
  }

  throw new HttpError(
    400,
    'unsupported_im_recipient',
    `IM sending is not supported for target endpoint kind "${parsedTo.kind}"`,
  )
}
