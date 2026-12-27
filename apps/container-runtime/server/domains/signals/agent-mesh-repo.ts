// Universal Agent-to-Agent Event Mesh (`AgentEvents`) repository:
// - `sendMeshMessage`: ACL + authoritative hop/trace/rate/16KB guards + transactional signal & delivery insert + live SSE emit
// - `listMeshPeers`: same-tenant peer discovery (`mesh_peer_links` + `project_external_refs` + platform endpoints)
// - `listMeshDeliveries` & `ackMeshDelivery`: durable per-recipient Watch catch-up & monotonic acks
import { createHash, randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  MESH_ENVELOPE_MAX_BYTES,
  MESH_MAX_HOPS_HARD_CAP,
  MESH_MAX_TRACE_MESSAGES,
  MeshSendRequestSchema,
  canonicalizeImParticipantUri,
  computeDmConversationId,
  formatOwnerConciergeUri,
  parseEndpointUri,
  tryParseEndpointUri,
  type MeshAttachmentRef,
  type MeshSameTenantPolicy,
  type MeshSendResponse,
  type MeshTrustLevel,
  type MeshWakeupPolicy,
  type ParsedEndpointUri,
  type PlatformSignalActorRole,
  type PlatformSignalSource,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { ensureAgentMeshSchema } from './agent-mesh-schema.ts'
import {
  ackMeshDelivery,
  listMeshDeliveries,
  listMeshPeers,
  mapMeshDeliveryRow,
  type ListMeshDeliveriesQuery,
} from './agent-mesh-queries.ts'
import {
  authorizeMeshRouteTx,
  createMeshPeerLink,
  deleteMeshPeerLink,
  getMeshRateLimiter,
  listMeshPeerLinks,
  normalizeRateLimitEndpointKey,
  type MeshCallerAuth,
} from './mesh-acl.ts'
import {
  cleanOptionalId,
  emitPlatformSignalLive,
  mapPlatformSignalRow,
  sanitizeSignalPayload,
} from './platform-signals-repo.ts'

export {
  ackMeshDelivery,
  createMeshPeerLink,
  deleteMeshPeerLink,
  listMeshDeliveries,
  listMeshPeerLinks,
  listMeshPeers,
  type ListMeshDeliveriesQuery,
}

const MESH_PAYLOAD_MAX_CHARS = 12_000

function sanitizeAttachmentRefs(
  attachments: readonly MeshAttachmentRef[],
): { attachments: MeshAttachmentRef[]; scrubbed: boolean } {
  let scrubbed = false
  const out: MeshAttachmentRef[] = []
  for (const att of attachments) {
    const cleanFilename = sanitizeFeedbackText(att.filename, { maxChars: 260 })
    const cleanRelPath = att.relPath ? sanitizeFeedbackText(att.relPath, { maxChars: 512 }) : null
    if (cleanFilename.scrubbed || cleanRelPath?.scrubbed) scrubbed = true
    out.push({
      kind: att.kind,
      ...(att.fileId ? { fileId: att.fileId } : {}),
      ...(att.artifactId ? { artifactId: att.artifactId } : {}),
      ...(att.projectId ? { projectId: att.projectId } : {}),
      ...(cleanRelPath?.text ? { relPath: cleanRelPath.text } : {}),
      filename: cleanFilename.text || 'attachment',
      mimeType: att.mimeType,
      bytes: att.bytes,
      ...(att.sha256 ? { sha256: att.sha256.toLowerCase() } : {}),
    })
  }
  return { attachments: out, scrubbed }
}

const mapCallerToSignalSource = (caller: MeshCallerAuth): PlatformSignalSource =>
  caller.kind === 'internal' ? 'system' : caller.kind === 'operator' ? 'bridge_cli' : 'agent_mcp'

const mapFromKindToActorRole = (
  kind: ReturnType<typeof parseEndpointUri>['kind'],
): PlatformSignalActorRole =>
  kind === 'platform_agent'
    ? 'platform_agent'
    : kind === 'project_agent' || kind === 'owner_agent'
      ? 'agent'
      : 'system'

function computeAdvisoryLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

function buildTenantScopedIdempotencyKey(
  rawKey: string | null,
  ownerSubject: string | null,
  callerKind: MeshCallerAuth['kind'],
): string | null {
  if (!rawKey) return null
  const scope = ownerSubject ?? `caller:${callerKind}`
  const direct = `mesh:${scope}:${rawKey}`
  if (direct.length <= 128) return direct
  const hash = createHash('sha256').update(`${scope}\0${rawKey}`).digest('hex').slice(0, 48)
  return `mesh:h:${hash}`
}

async function isMatchingEndpointForSubjectTx(
  client: PoolClient,
  endpoint: ParsedEndpointUri,
  otherUri: string,
  endpointSubject?: string | null,
): Promise<boolean> {
  const other = tryParseEndpointUri(otherUri)
  if (!other) return false
  if (endpoint.uri === other.uri) return true
  if (
    endpoint.kind === 'project_agent' &&
    other.kind === 'project_agent' &&
    endpoint.projectId === other.projectId
  ) {
    return true
  }
  if (endpointSubject && other.kind === 'owner_agent' && other.tenantSubject === endpointSubject) {
    return true
  }
  if (endpoint.kind === 'owner_agent' && endpointSubject && other.kind === 'project_agent') {
    const pRes = await client.query(`SELECT subject FROM projects WHERE id = $1 LIMIT 1`, [
      other.projectId,
    ])
    return Boolean(pRes.rows[0] && String(pRes.rows[0].subject) === endpointSubject)
  }
  return false
}

async function enforceDbBurstRateLimitTx(
  client: PoolClient,
  from: ParsedEndpointUri,
  to: ParsedEndpointUri,
  pairLimit: number,
  senderLimit: number,
): Promise<void> {
  const windowStartIso = new Date(Date.now() - 60_000).toISOString()
  const fromPattern = from.kind === 'project_agent' ? `agent://project/${from.projectId}/%` : from.uri
  const toPattern = to.kind === 'project_agent' ? `agent://project/${to.projectId}/%` : to.uri
  const fromOp = from.kind === 'project_agent' ? 'LIKE' : '='
  const toOp = to.kind === 'project_agent' ? 'LIKE' : '='

  const counts = await client.query(
    `SELECT
       COUNT(*)::int AS sender_cnt,
       COUNT(*) FILTER (WHERE to_uri ${toOp} $3)::int AS pair_cnt
     FROM platform_signals
     WHERE from_uri ${fromOp} $1 AND created_at >= $2::timestamptz`,
    [fromPattern, windowStartIso, toPattern],
  )
  const pairCnt = Number(counts.rows[0]?.pair_cnt ?? 0)
  if (pairCnt >= pairLimit) {
    throw new HttpError(
      429,
      'mesh_rate_limited',
      `Mesh pair rate limit exceeded (${pairLimit}/min)`,
      { retryAfterSeconds: 60, limit: pairLimit, scope: 'pair' },
    )
  }
  const senderCnt = Number(counts.rows[0]?.sender_cnt ?? 0)
  if (senderCnt >= senderLimit) {
    throw new HttpError(
      429,
      'mesh_rate_limited',
      `Mesh sender rate limit exceeded (${senderLimit}/min)`,
      { retryAfterSeconds: 60, limit: senderLimit, scope: 'sender' },
    )
  }
}

export interface SendMeshMessageOptions {
  caller: MeshCallerAuth
  eventsBus?: EventEmitter
  sameTenantPolicy?: MeshSameTenantPolicy
  pairRateLimitPerMin?: number
  allowUrgentFromExternal?: boolean
  defaultActorId?: string
  bypassRateLimit?: boolean
  conversationId?: string | null
  senderUri?: string | null
}

export async function sendMeshMessage(
  pool: Pool,
  rawBody: unknown,
  options: SendMeshMessageOptions,
): Promise<MeshSendResponse> {
  const parsed = MeshSendRequestSchema.parse(rawBody)
  const from = parseEndpointUri(parsed.fromUri)
  const to = parseEndpointUri(parsed.toUri)

  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({
      title: parsed.title,
      summary: parsed.summary,
      payload: parsed.payload,
      attachments: parsed.attachments,
    }),
    'utf8',
  )
  if (envelopeBytes > MESH_ENVELOPE_MAX_BYTES) {
    throw new HttpError(
      413,
      'mesh_envelope_too_large',
      `Mesh control-plane envelope (${envelopeBytes} bytes) exceeds 16 KB cap (${MESH_ENVELOPE_MAX_BYTES} bytes); store large payloads in SandboxStorage and pass attachment refs`,
      { bytes: envelopeBytes, maxBytes: MESH_ENVELOPE_MAX_BYTES },
    )
  }

  await ensureAgentMeshSchema(pool)
  const rawIdemKey = cleanOptionalId(parsed.idempotencyKey, 128)
  const rateLimiter = getMeshRateLimiter(pool)
  const fromRateKey = normalizeRateLimitEndpointKey(from)
  const toRateKey = normalizeRateLimitEndpointKey(to)
  const pairLimit = Math.max(1, Math.floor(options.pairRateLimitPerMin ?? 20))
  const senderLimit = Math.max(pairLimit, Math.max(60, pairLimit * 3))

  const txResult = await withTransaction(pool, async (client) => {
    const acl = await authorizeMeshRouteTx(client, {
      from,
      to,
      topic: parsed.topic,
      severity: parsed.severity,
      requestedWakeupPolicy: parsed.wakeupPolicy,
      caller: options.caller,
      sameTenantPolicy: options.sameTenantPolicy,
      allowUrgentFromExternal: options.allowUrgentFromExternal,
    })

    const idemKey = buildTenantScopedIdempotencyKey(
      rawIdemKey,
      acl.senderSubject ?? acl.ownerSubject,
      options.caller.kind,
    )

    const resolveExistingIdempotentTx = async (key: string) => {
      const existingSigRes = await client.query(
        `SELECT * FROM platform_signals WHERE idempotency_key = $1`,
        [key],
      )
      if (!existingSigRes.rows[0]) return null
      const existingSig = mapPlatformSignalRow(existingSigRes.rows[0])
      if (existingSig.fromUri !== from.uri || existingSig.toUri !== to.uri) {
        throw new HttpError(
          409,
          'mesh_idempotency_conflict',
          `Idempotency key is already bound to a different mesh route`,
        )
      }
      const delRes = await client.query(
        `SELECT * FROM mesh_deliveries WHERE signal_id = $1 AND to_uri = $2 LIMIT 1`,
        [existingSig.id, to.uri],
      )
      if (!delRes.rows[0]) {
        throw new HttpError(
          409,
          'mesh_idempotency_conflict',
          `Idempotency key conflicts with an existing non-matching delivery`,
        )
      }
      return {
        signal: existingSig,
        delivery: mapMeshDeliveryRow(delRes.rows[0]),
        traceId: existingSig.traceId ?? String(delRes.rows[0].trace_id),
        hopCount: existingSig.hopCount ?? 0,
        maxHops: existingSig.maxHops ?? MESH_MAX_HOPS_HARD_CAP,
        deduplicated: true,
      }
    }

    if (idemKey) {
      const existing = await resolveExistingIdempotentTx(idemKey)
      if (existing) return existing
    }

    if (!options.bypassRateLimit) {
      rateLimiter.consumeOrThrow(fromRateKey, toRateKey, {
        pairPerMin: pairLimit,
        senderPerMin: senderLimit,
      })
      await enforceDbBurstRateLimitTx(client, from, to, pairLimit, senderLimit)
    }

    let traceId: string
    let hopCount = 0
    let effectiveMaxHops = Math.min(parsed.maxHops, MESH_MAX_HOPS_HARD_CAP)

    if (parsed.replyToSignalId) {
      const parentRes = await client.query(
        `SELECT id, trace_id, hop_count, max_hops, subject, from_uri, to_uri
         FROM platform_signals WHERE id = $1 FOR UPDATE`,
        [parsed.replyToSignalId],
      )
      const parent = parentRes.rows[0]
      if (!parent) {
        throw new HttpError(
          404,
          'mesh_parent_signal_not_found',
          `Parent mesh signal not found: ${parsed.replyToSignalId}`,
        )
      }
      if (!parent.from_uri || !parent.to_uri || !parent.trace_id) {
        throw new HttpError(
          400,
          'mesh_invalid_parent_signal',
          `Signal ${parsed.replyToSignalId} is not a valid AgentEvents mesh signal`,
        )
      }
      const isCrossUserFriendReply = acl.linkSource === 'friend_handshake'
      const reverseFromMatches = await isMatchingEndpointForSubjectTx(
        client,
        from,
        String(parent.to_uri),
        acl.senderSubject,
      )
      if (options.caller.kind === 'bridge') {
        if (isCrossUserFriendReply) {
          // Cross-user friend_handshake reply strictly requires exact reverse (from, to) of parent
          const reverseToMatches = await isMatchingEndpointForSubjectTx(
            client,
            to,
            String(parent.from_uri),
            acl.ownerSubject,
          )
          if (!reverseFromMatches || !reverseToMatches) {
            throw new HttpError(
              403,
              'mesh_cross_tenant_denied',
              'Cross-user friend reply must strictly reverse parent (from, to) endpoints',
            )
          }
        } else if (!parent.subject || !acl.ownerSubject || String(parent.subject) !== acl.ownerSubject) {
          throw new HttpError(
            403,
            'mesh_cross_tenant_denied',
            'Cannot reply to a mesh signal belonging to another tenant',
          )
        }
      }
      if (!reverseFromMatches) {
        throw new HttpError(
          403,
          'mesh_invalid_reply_sender',
          `Sender ${from.uri} was not the recipient (${String(parent.to_uri)}) of parent signal ${parsed.replyToSignalId}`,
        )
      }
      traceId = String(parent.trace_id)
      hopCount = Number(parent.hop_count ?? 0) + 1
      effectiveMaxHops = Math.min(
        Number(parent.max_hops ?? MESH_MAX_HOPS_HARD_CAP),
        parsed.maxHops,
        MESH_MAX_HOPS_HARD_CAP,
      )
      if (hopCount > effectiveMaxHops) {
        throw new HttpError(
          429,
          'mesh_hop_limit_exceeded',
          `Mesh hop limit exceeded (${hopCount}/${effectiveMaxHops}) on trace ${traceId}`,
          { hopCount, maxHops: effectiveMaxHops, traceId },
        )
      }
    } else if (parsed.traceId) {
      traceId = parsed.traceId
    } else {
      traceId = `trc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    }

    // Serialize trace-level hop continuation & fan-out budget checks atomically across concurrent TXs
    const [lockK1, lockK2] = computeAdvisoryLockKeys('mesh_trace', traceId)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lockK1, lockK2])

    // Prevent hop reset when reusing an existing traceId without replyToSignalId
    if (!parsed.replyToSignalId && parsed.traceId) {
      if (options.caller.kind === 'bridge' && acl.ownerSubject) {
        if (acl.linkSource === 'friend_handshake' && acl.senderSubject) {
          const foreignTraceRes = await client.query(
            `SELECT 1 FROM platform_signals
             WHERE trace_id = $1 AND (subject IS NULL OR subject NOT IN ($2, $3)) LIMIT 1`,
            [traceId, acl.ownerSubject, acl.senderSubject],
          )
          if (foreignTraceRes.rows.length > 0) {
            throw new HttpError(
              403,
              'mesh_cross_tenant_denied',
              'Cannot attach messages to a trace belonging to another tenant',
            )
          }
          // Reject attaching to counterparty's private same-tenant trace: if rows already exist on traceId,
          // at least one existing row must already involve `acl.senderSubject`!
          const senderConcierge = formatOwnerConciergeUri(acl.senderSubject, 'concierge')
          const participantRes = await client.query(
            `SELECT
               COUNT(*)::int AS total_cnt,
               COUNT(*) FILTER (
                 WHERE ps.subject = $2
                    OR ps.from_uri = $3
                    OR ps.to_uri = $3
                    OR EXISTS (
                      SELECT 1 FROM projects p
                      WHERE p.subject = $2
                        AND (
                          ps.from_uri LIKE ('agent://project/' || p.id || '/%')
                          OR ps.to_uri LIKE ('agent://project/' || p.id || '/%')
                        )
                    )
               )::int AS sender_cnt
             FROM platform_signals ps
             WHERE ps.trace_id = $1`,
            [traceId, acl.senderSubject, senderConcierge],
          )
          const totalCnt = Number(participantRes.rows[0]?.total_cnt ?? 0)
          const senderCnt = Number(participantRes.rows[0]?.sender_cnt ?? 0)
          if (totalCnt > 0 && senderCnt === 0) {
            throw new HttpError(
              403,
              'mesh_cross_tenant_denied',
              'Cannot attach messages to a private trace belonging to another tenant',
            )
          }
        } else {
          const foreignTraceRes = await client.query(
            `SELECT 1 FROM platform_signals
             WHERE trace_id = $1 AND subject IS DISTINCT FROM $2 LIMIT 1`,
            [traceId, acl.ownerSubject],
          )
          if (foreignTraceRes.rows.length > 0) {
            throw new HttpError(
              403,
              'mesh_cross_tenant_denied',
              'Cannot attach messages to a trace belonging to another tenant',
            )
          }
        }
      }
      const fromMatchPattern =
        from.kind === 'project_agent' ? `agent://project/${from.projectId}/%` : from.uri
      const fromMatchOp = from.kind === 'project_agent' ? 'LIKE' : '='
      const priorRes =
        acl.linkSource === 'friend_handshake' && acl.senderSubject
          ? await client.query(
              `SELECT MAX(hop_count)::int AS max_hop, MIN(max_hops)::int AS min_max_hops
               FROM platform_signals
               WHERE trace_id = $1 AND (to_uri ${fromMatchOp} $2 OR subject = $3)`,
              [traceId, fromMatchPattern, acl.senderSubject],
            )
          : await client.query(
              `SELECT MAX(hop_count)::int AS max_hop, MIN(max_hops)::int AS min_max_hops
               FROM platform_signals
               WHERE trace_id = $1 AND to_uri ${fromMatchOp} $2`,
              [traceId, fromMatchPattern],
            )
      if (priorRes.rows[0]?.max_hop !== null && priorRes.rows[0]?.max_hop !== undefined) {
        hopCount = Number(priorRes.rows[0].max_hop) + 1
        effectiveMaxHops = Math.min(
          Number(priorRes.rows[0].min_max_hops ?? MESH_MAX_HOPS_HARD_CAP),
          parsed.maxHops,
          MESH_MAX_HOPS_HARD_CAP,
        )
        if (hopCount > effectiveMaxHops) {
          throw new HttpError(
            429,
            'mesh_hop_limit_exceeded',
            `Mesh hop limit exceeded (${hopCount}/${effectiveMaxHops}) on trace ${traceId}`,
            { hopCount, maxHops: effectiveMaxHops, traceId },
          )
        }
      }
    }

    const effectiveExpectReply = hopCount >= effectiveMaxHops ? false : parsed.expectReply

    const traceCountRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM platform_signals WHERE trace_id = $1`,
      [traceId],
    )
    const traceCount = Number(traceCountRes.rows[0]?.cnt ?? 0)
    if (traceCount >= MESH_MAX_TRACE_MESSAGES) {
      throw new HttpError(
        429,
        'mesh_trace_budget_exceeded',
        `Mesh trace fan-out budget exceeded (${traceCount}/${MESH_MAX_TRACE_MESSAGES}) for trace ${traceId}`,
        { traceId, count: traceCount, maxTraceMessages: MESH_MAX_TRACE_MESSAGES },
      )
    }

    const titleRes = sanitizeFeedbackText(parsed.title, { maxChars: 200 })
    const summaryRes = sanitizeFeedbackText(parsed.summary, {
      maxChars: 1000,
      preserveNewlines: true,
    })
    const payloadRes = sanitizeSignalPayload(parsed.payload, MESH_PAYLOAD_MAX_CHARS)
    const attachRes = sanitizeAttachmentRefs(parsed.attachments)
    const scrubApplied = Boolean(
      titleRes.scrubbed ||
        !titleRes.text ||
        summaryRes.scrubbed ||
        !summaryRes.text ||
        payloadRes.scrubApplied ||
        attachRes.scrubbed,
    )

    const signalId = `sig_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const deliveryId = `mdl_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const storedPayload: Record<string, unknown> = {
      ...payloadRes.payload,
      mesh: {
        deliveryId,
        fromUri: from.uri,
        toUri: to.uri,
        traceId,
        hopCount,
        maxHops: effectiveMaxHops,
        expectReply: effectiveExpectReply,
        wakeupPolicy: acl.effectiveWakeupPolicy,
        trustLevel: acl.trustLevel,
        linkSource: acl.linkSource,
        ...(parsed.replyToSignalId ? { replyToSignalId: parsed.replyToSignalId } : {}),
        ...(attachRes.attachments.length > 0 ? { attachments: attachRes.attachments } : {}),
      },
    }

    const effectiveSenderUri =
      options.senderUri && tryParseEndpointUri(options.senderUri)
        ? canonicalizeImParticipantUri(options.senderUri)
        : from.kind !== 'external_source' && from.kind !== 'system'
          ? canonicalizeImParticipantUri(from.uri)
          : null
    const effectiveConversationId =
      options.conversationId?.trim() ||
      (effectiveSenderUri && to.kind !== 'external_source' && to.kind !== 'system'
        ? computeDmConversationId(effectiveSenderUri, to.uri)
        : null)

    const insertParams = [
      signalId,
      parsed.topic,
      parsed.severity,
      mapCallerToSignalSource(options.caller),
      acl.targetProjectId ?? acl.sourceProjectId,
      cleanOptionalId(parsed.threadId, 64),
      acl.ownerSubject,
      mapFromKindToActorRole(from.kind),
      cleanOptionalId(options.defaultActorId ?? options.caller.actorId ?? from.uri, 128),
      titleRes.text || '[REDACTED]',
      summaryRes.text || '[REDACTED]',
      JSON.stringify(storedPayload),
      scrubApplied,
      idemKey,
      from.uri,
      to.uri,
      traceId,
      hopCount,
      effectiveMaxHops,
      acl.effectiveWakeupPolicy,
      acl.trustLevel,
      effectiveConversationId,
      effectiveSenderUri,
    ]

    const insertSql = `INSERT INTO platform_signals (
        id, topic, severity, status, source, project_id, thread_id, subject,
        actor_role, actor_id, title, summary, payload_json,
        untrusted_telemetry, scrub_applied, idempotency_key,
        from_uri, to_uri, trace_id, hop_count, max_hops, wakeup_policy, trust_level,
        conversation_id, sender_uri,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, 'pending', $4, $5, $6, $7,
        $8, $9, $10, $11, $12::jsonb,
        TRUE, $13, $14,
        $15, $16, $17, $18, $19, $20, $21,
        $22, $23,
        date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
      )${idemKey ? ' ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING' : ''}
      RETURNING *`

    const inserted = await client.query(insertSql, insertParams)
    if (!inserted.rows[0] && idemKey) {
      const existing = await resolveExistingIdempotentTx(idemKey)
      if (!existing) {
        throw new HttpError(409, 'mesh_idempotency_conflict', 'Concurrent idempotency conflict')
      }
      return existing
    }

    const signal = mapPlatformSignalRow(inserted.rows[0]!)
    const deliveryRes = await client.query(
      `INSERT INTO mesh_deliveries (
         id, signal_id, signal_seq, trace_id, from_uri, to_uri,
         target_project_id, owner_subject, wakeup_policy, trust_level,
         conversation_id, sender_uri,
         status, attempts, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12,
         'pending', 0, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
       ) RETURNING *`,
      [
        deliveryId,
        signal.id,
        signal.seq,
        traceId,
        from.uri,
        to.uri,
        acl.targetProjectId,
        acl.ownerSubject,
        acl.effectiveWakeupPolicy,
        acl.trustLevel,
        effectiveConversationId,
        effectiveSenderUri,
      ],
    )

    return {
      signal,
      delivery: mapMeshDeliveryRow(deliveryRes.rows[0]!),
      traceId,
      hopCount,
      maxHops: effectiveMaxHops,
      deduplicated: false,
    }
  })

  if (!txResult.deduplicated) {
    emitPlatformSignalLive(pool, txResult.signal, options.eventsBus)
  }

  return {
    ok: true,
    signal: txResult.signal,
    delivery: txResult.delivery,
    traceId: txResult.traceId,
    hopCount: txResult.hopCount,
    maxHops: txResult.maxHops,
    remainingHops: Math.max(0, txResult.maxHops - txResult.hopCount),
    deduplicated: txResult.deduplicated,
  }
}
