// Universal Agent-to-Agent Event Mesh (`AgentEvents`) repository:
// - `sendMeshMessage`: ACL + authoritative hop/trace/rate/16KB guards + transactional signal & delivery insert + live SSE emit
// - `listMeshPeers`: same-tenant peer discovery (`mesh_peer_links` + `project_external_refs` + platform endpoints)
// - `listMeshDeliveries` & `ackMeshDelivery`: durable per-recipient Watch catch-up & monotonic acks
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import {
  AckMeshDeliveryRequestSchema,
  MESH_ENVELOPE_MAX_BYTES,
  MESH_MAX_HOPS_HARD_CAP,
  MESH_MAX_TRACE_MESSAGES,
  MeshDeliveryStatusSchema,
  MeshSendRequestSchema,
  formatEndpointUri,
  parseEndpointUri,
  parseMeshPeerLinkUri,
  type AckMeshDeliveryResponse,
  type ListMeshDeliveriesResponse,
  type ListMeshPeersResponse,
  type MeshAttachmentRef,
  type MeshDelivery,
  type MeshDeliveryStatus,
  type MeshPeerDescriptor,
  type MeshSameTenantPolicy,
  type MeshSendResponse,
  type MeshTrustLevel,
  type MeshWakeupPolicy,
  type PlatformSignal,
  type PlatformSignalActorRole,
  type PlatformSignalSource,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import { ensureAgentMeshSchema } from './agent-mesh-schema.ts'
import {
  authorizeMeshRouteTx,
  createMeshPeerLink,
  deleteMeshPeerLink,
  getMeshRateLimiter,
  listMeshPeerLinks,
  type MeshCallerAuth,
} from './mesh-acl.ts'
import {
  cleanOptionalId,
  emitPlatformSignalLive,
  mapPlatformSignalRow,
  sanitizeSignalPayload,
} from './platform-signals-repo.ts'

export { createMeshPeerLink, deleteMeshPeerLink, listMeshPeerLinks }

const MESH_PAYLOAD_MAX_CHARS = 12_000
const DELIVERY_STATUS_RANK: Record<MeshDeliveryStatus, number> = {
  pending: 0,
  deferred_quota: 1,
  delivered: 2,
  acked: 3,
  dropped: 3,
}
const WAKEUP_RANK: Record<MeshWakeupPolicy, number> = {
  passive_index: 0,
  when_idle: 1,
  urgent: 2,
}
const PEER_SOURCE_PRIORITY: Record<MeshPeerDescriptor['linkSource'], number> = {
  explicit_link: 4,
  external_ref: 3,
  same_tenant_policy: 2,
  same_project: 1,
  platform: 0,
}

function mapMeshDeliveryRow(row: Record<string, unknown>, signal?: PlatformSignal): MeshDelivery {
  return {
    id: String(row.id),
    signalId: String(row.signal_id),
    signalSeq: Number(row.signal_seq),
    traceId: String(row.trace_id),
    fromUri: String(row.from_uri),
    toUri: String(row.to_uri),
    targetProjectId: row.target_project_id ? String(row.target_project_id) : null,
    ownerSubject: row.owner_subject ? String(row.owner_subject) : null,
    wakeupPolicy: String(row.wakeup_policy) as MeshWakeupPolicy,
    trustLevel: String(row.trust_level) as MeshTrustLevel,
    status: String(row.status) as MeshDeliveryStatus,
    attempts: Number(row.attempts ?? 0),
    deliveredAt: toIsoOrNull(row.delivered_at),
    ackedAt: toIsoOrNull(row.acked_at),
    errorCode: row.error_code !== null && row.error_code !== undefined ? String(row.error_code) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    ...(signal ? { signal } : {}),
  }
}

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
  kind === 'platform_agent' ? 'platform_agent' : kind === 'project_agent' ? 'agent' : 'system'

export interface SendMeshMessageOptions {
  caller: MeshCallerAuth
  eventsBus?: EventEmitter
  sameTenantPolicy?: MeshSameTenantPolicy
  pairRateLimitPerMin?: number
  allowUrgentFromExternal?: boolean
  defaultActorId?: string
  bypassRateLimit?: boolean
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
  const idemKey = cleanOptionalId(parsed.idempotencyKey, 128)
  const rateLimiter = getMeshRateLimiter(pool)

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

    if (idemKey) {
      const existingSigRes = await client.query(
        `SELECT * FROM platform_signals WHERE idempotency_key = $1`,
        [idemKey],
      )
      if (existingSigRes.rows[0]) {
        const existingSig = mapPlatformSignalRow(existingSigRes.rows[0])
        if (existingSig.fromUri !== from.uri || existingSig.toUri !== to.uri) {
          throw new HttpError(
            409,
            'mesh_idempotency_conflict',
            `Idempotency key ${idemKey} is already bound to a different mesh route`,
          )
        }
        const delRes = await client.query(
          `SELECT * FROM mesh_deliveries WHERE signal_id = $1 AND to_uri = $2 LIMIT 1`,
          [existingSig.id, to.uri],
        )
        if (delRes.rows[0]) {
          return {
            signal: existingSig,
            delivery: mapMeshDeliveryRow(delRes.rows[0]),
            traceId: existingSig.traceId ?? String(delRes.rows[0].trace_id),
            hopCount: existingSig.hopCount ?? 0,
            maxHops: existingSig.maxHops ?? MESH_MAX_HOPS_HARD_CAP,
            deduplicated: true,
          }
        }
      }
    }

    if (!options.bypassRateLimit) {
      rateLimiter.consumeOrThrow(from.uri, to.uri, { pairPerMin: options.pairRateLimitPerMin })
    }

    let traceId: string
    let hopCount = 0
    let effectiveMaxHops = Math.min(parsed.maxHops, MESH_MAX_HOPS_HARD_CAP)

    if (parsed.replyToSignalId) {
      const parentRes = await client.query(
        `SELECT id, trace_id, hop_count, max_hops, subject FROM platform_signals WHERE id = $1 FOR UPDATE`,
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
      if (
        options.caller.kind === 'bridge' &&
        parent.subject &&
        acl.ownerSubject &&
        String(parent.subject) !== acl.ownerSubject
      ) {
        throw new HttpError(
          403,
          'mesh_cross_tenant_denied',
          'Cannot reply to a mesh signal belonging to another tenant',
        )
      }
      traceId = parent.trace_id
        ? String(parent.trace_id)
        : `trc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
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
    } else {
      traceId = parsed.traceId ?? `trc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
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
    ]

    const insertSql = `INSERT INTO platform_signals (
        id, topic, severity, status, source, project_id, thread_id, subject,
        actor_role, actor_id, title, summary, payload_json,
        untrusted_telemetry, scrub_applied, idempotency_key,
        from_uri, to_uri, trace_id, hop_count, max_hops, wakeup_policy, trust_level,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, 'pending', $4, $5, $6, $7,
        $8, $9, $10, $11, $12::jsonb,
        TRUE, $13, $14,
        $15, $16, $17, $18, $19, $20, $21,
        date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
      )${idemKey ? ' ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING' : ''}
      RETURNING *`

    const inserted = await client.query(insertSql, insertParams)
    if (!inserted.rows[0] && idemKey) {
      const existing = await client.query(
        `SELECT * FROM platform_signals WHERE idempotency_key = $1`,
        [idemKey],
      )
      const existingSig = mapPlatformSignalRow(existing.rows[0]!)
      const delRes = await client.query(
        `SELECT * FROM mesh_deliveries WHERE signal_id = $1 AND to_uri = $2 LIMIT 1`,
        [existingSig.id, to.uri],
      )
      return {
        signal: existingSig,
        delivery: mapMeshDeliveryRow(delRes.rows[0]!),
        traceId: existingSig.traceId ?? traceId,
        hopCount: existingSig.hopCount ?? hopCount,
        maxHops: existingSig.maxHops ?? effectiveMaxHops,
        deduplicated: true,
      }
    }

    const signal = mapPlatformSignalRow(inserted.rows[0]!)
    const deliveryRes = await client.query(
      `INSERT INTO mesh_deliveries (
         id, signal_id, signal_seq, trace_id, from_uri, to_uri,
         target_project_id, owner_subject, wakeup_policy, trust_level,
         status, attempts, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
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

// ---- Peer Discovery (Strictly Same-Tenant Scoped) -------------------------------------------------------

export async function listMeshPeers(
  pool: Pool,
  projectId: string,
  options: { sameTenantPolicy?: MeshSameTenantPolicy } = {},
): Promise<ListMeshPeersResponse> {
  await ensureAgentMeshSchema(pool)
  const sameTenantPolicy = options.sameTenantPolicy ?? 'explicit_links_only'

  const projRes = await pool.query(
    `SELECT id, subject, title FROM projects WHERE id = $1 AND purged_at IS NULL`,
    [projectId],
  )
  const projRow = projRes.rows[0]
  if (!projRow) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }

  const ownerSubject = String(projRow.subject)
  const selfUri = formatEndpointUri({ kind: 'project_agent', projectId, role: 'frontdesk' })
  const sibRes = await pool.query(
    `SELECT id, title FROM projects WHERE subject = $1 AND purged_at IS NULL AND id <> $2`,
    [ownerSubject, projectId],
  )
  const siblingTitleById = new Map<string, string>(
    sibRes.rows.map((r) => [String(r.id), String(r.title ?? '')]),
  )

  const peerMap = new Map<string, MeshPeerDescriptor>()
  const upsertPeer = (candidate: MeshPeerDescriptor) => {
    const existing = peerMap.get(candidate.uri)
    if (!existing) {
      peerMap.set(candidate.uri, candidate)
      return
    }
    const existingPrio = PEER_SOURCE_PRIORITY[existing.linkSource]
    const candPrio = PEER_SOURCE_PRIORITY[candidate.linkSource]
    if (
      candPrio > existingPrio ||
      (candPrio === existingPrio &&
        WAKEUP_RANK[candidate.maxWakeupPolicy] > WAKEUP_RANK[existing.maxWakeupPolicy])
    ) {
      peerMap.set(candidate.uri, candidate)
    }
  }

  const linksRes = await pool.query(
    `SELECT source_uri, target_uri, bidirectional, allowed_topics_json, max_wakeup_policy
     FROM mesh_peer_links WHERE owner_subject = $1 AND enabled = TRUE`,
    [ownerSubject],
  )
  for (const row of linksRes.rows) {
    let srcParsed: ReturnType<typeof parseMeshPeerLinkUri>
    let tgtParsed: ReturnType<typeof parseMeshPeerLinkUri>
    try {
      srcParsed = parseMeshPeerLinkUri(String(row.source_uri))
      tgtParsed = parseMeshPeerLinkUri(String(row.target_uri))
    } catch {
      continue
    }
    const allowedTopics = Array.isArray(row.allowed_topics_json)
      ? row.allowed_topics_json.filter((t: unknown): t is string => typeof t === 'string' && t.length > 0)
      : ['agent.mesh_message', 'agent.mesh_reply']
    const maxWakeupPolicy = String(row.max_wakeup_policy) as MeshWakeupPolicy

    const registerPeer = (peerPat: ReturnType<typeof parseMeshPeerLinkUri>) => {
      if (peerPat.kind === 'project_pattern') {
        if (peerPat.projectId === projectId) return
        const title = siblingTitleById.get(peerPat.projectId)
        if (title === undefined) return
        const role = peerPat.role === '*' ? 'frontdesk' : peerPat.role
        upsertPeer({
          uri: formatEndpointUri({ kind: 'project_agent', projectId: peerPat.projectId, role }),
          kind: 'project_agent',
          projectId: peerPat.projectId,
          projectTitle: title,
          role,
          agentId: null,
          linkSource: 'explicit_link',
          maxWakeupPolicy,
          allowedTopics,
        })
      } else {
        upsertPeer({
          uri: peerPat.uri,
          kind: 'platform_agent',
          projectId: null,
          projectTitle: null,
          role: null,
          agentId: peerPat.agentId,
          linkSource: 'explicit_link',
          maxWakeupPolicy,
          allowedTopics,
        })
      }
    }

    if (srcParsed.kind === 'project_pattern' && srcParsed.projectId === projectId) {
      registerPeer(tgtParsed)
    }
    if (Boolean(row.bidirectional) && tgtParsed.kind === 'project_pattern' && tgtParsed.projectId === projectId) {
      registerPeer(srcParsed)
    }
  }

  const extTbl = await pool.query(`SELECT to_regclass('public.project_external_refs') AS tbl`)
  if (extTbl.rows[0]?.tbl) {
    const extRes = await pool.query(
      `SELECT DISTINCT CASE WHEN project_id = $2 THEN source_project_id ELSE project_id END AS peer_project_id
       FROM project_external_refs
       WHERE owner_subject = $1 AND source_kind = 'project' AND source_project_id IS NOT NULL
         AND (project_id = $2 OR source_project_id = $2)`,
      [ownerSubject, projectId],
    )
    for (const r of extRes.rows) {
      const peerPid = r.peer_project_id ? String(r.peer_project_id) : ''
      const title = siblingTitleById.get(peerPid)
      if (!peerPid || peerPid === projectId || title === undefined) continue
      upsertPeer({
        uri: formatEndpointUri({ kind: 'project_agent', projectId: peerPid, role: 'frontdesk' }),
        kind: 'project_agent',
        projectId: peerPid,
        projectTitle: title,
        role: 'frontdesk',
        agentId: null,
        linkSource: 'external_ref',
        maxWakeupPolicy: 'when_idle',
        allowedTopics: ['agent.mesh_message', 'agent.mesh_reply'],
      })
    }
  }

  if (sameTenantPolicy === 'allow_same_tenant') {
    for (const [peerPid, title] of siblingTitleById.entries()) {
      upsertPeer({
        uri: formatEndpointUri({ kind: 'project_agent', projectId: peerPid, role: 'frontdesk' }),
        kind: 'project_agent',
        projectId: peerPid,
        projectTitle: title,
        role: 'frontdesk',
        agentId: null,
        linkSource: 'same_tenant_policy',
        maxWakeupPolicy: 'when_idle',
        allowedTopics: ['agent.mesh_message', 'agent.mesh_reply'],
      })
    }
  }

  for (const agentId of ['ops', 'coordinator'] as const) {
    upsertPeer({
      uri: formatEndpointUri({ kind: 'platform_agent', agentId }),
      kind: 'platform_agent',
      projectId: null,
      projectTitle: null,
      role: null,
      agentId,
      linkSource: 'platform',
      maxWakeupPolicy: 'when_idle',
      allowedTopics: ['agent.mesh_message', 'agent.mesh_reply'],
    })
  }

  const peers = [...peerMap.values()].sort(
    (a, b) =>
      PEER_SOURCE_PRIORITY[b.linkSource] - PEER_SOURCE_PRIORITY[a.linkSource] ||
      a.uri.localeCompare(b.uri),
  )

  return { ok: true, projectId, selfUri, peers }
}

// ---- Deliveries Catch-Up & Monotonic Ack ----------------------------------------------------------------

export interface ListMeshDeliveriesQuery {
  toUri?: string
  projectId?: string
  statuses?: MeshDeliveryStatus[]
  afterSeq?: number
  limit?: number
}

export async function listMeshDeliveries(
  pool: Pool,
  query: ListMeshDeliveriesQuery = {},
): Promise<ListMeshDeliveriesResponse> {
  await ensureAgentMeshSchema(pool)
  const afterSeq = Math.max(0, Math.floor(query.afterSeq ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))

  const conditions: string[] = ['d.signal_seq > $1']
  const params: unknown[] = [afterSeq]
  const pushParam = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  if (query.toUri) conditions.push(`d.to_uri = ${pushParam(parseEndpointUri(query.toUri).uri)}`)
  if (query.projectId) conditions.push(`d.target_project_id = ${pushParam(query.projectId)}`)
  if (query.statuses && query.statuses.length > 0) {
    const validated = query.statuses.map((s) => MeshDeliveryStatusSchema.parse(s))
    conditions.push(`d.status = ANY(${pushParam(validated)}::text[])`)
  }

  const limitParam = pushParam(limit + 1)
  const { rows } = await pool.query(
    `SELECT d.*, row_to_json(s.*) AS signal_row
     FROM mesh_deliveries d
     JOIN platform_signals s ON s.id = d.signal_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY d.signal_seq ASC
     LIMIT ${limitParam}`,
    params,
  )

  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const deliveries = pageRows.map((row) => {
    const sigRow =
      row.signal_row && typeof row.signal_row === 'object'
        ? (row.signal_row as Record<string, unknown>)
        : null
    return mapMeshDeliveryRow(row, sigRow ? mapPlatformSignalRow(sigRow) : undefined)
  })
  const lastSeq = deliveries.length > 0 ? deliveries[deliveries.length - 1]!.signalSeq : afterSeq

  return { ok: true, deliveries, lastSeq, hasMore }
}

export async function ackMeshDelivery(
  pool: Pool,
  deliveryId: string,
  rawBody: unknown,
): Promise<AckMeshDeliveryResponse> {
  const parsed = AckMeshDeliveryRequestSchema.parse(rawBody ?? {})
  await ensureAgentMeshSchema(pool)
  const safeErrorCode = parsed.errorCode ? cleanOptionalId(parsed.errorCode, 128) : null

  const txRes = await withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT * FROM mesh_deliveries WHERE id = $1 FOR UPDATE`,
      [deliveryId],
    )
    const row = existingRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'mesh_delivery_not_found', `Mesh delivery not found: ${deliveryId}`)
    }

    const currentStatus = String(row.status) as MeshDeliveryStatus
    const targetStatus = parsed.status
    if (
      currentStatus === 'acked' ||
      currentStatus === 'dropped' ||
      DELIVERY_STATUS_RANK[targetStatus] < DELIVERY_STATUS_RANK[currentStatus] ||
      (currentStatus === targetStatus && targetStatus !== 'deferred_quota')
    ) {
      return { delivery: mapMeshDeliveryRow(row), changed: false }
    }

    const incAttempts = targetStatus === 'delivered' || targetStatus === 'deferred_quota' ? 1 : 0
    const updated = await client.query(
      `UPDATE mesh_deliveries
       SET status = $2,
           attempts = attempts + $3,
           delivered_at = CASE WHEN $4 THEN COALESCE(delivered_at, date_trunc('milliseconds', NOW())) ELSE delivered_at END,
           acked_at = CASE WHEN $5 THEN COALESCE(acked_at, date_trunc('milliseconds', NOW())) ELSE acked_at END,
           error_code = COALESCE($6, error_code),
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 RETURNING *`,
      [
        deliveryId,
        targetStatus,
        incAttempts,
        targetStatus === 'delivered' || targetStatus === 'acked',
        targetStatus === 'acked',
        safeErrorCode,
      ],
    )

    return { delivery: mapMeshDeliveryRow(updated.rows[0]!), changed: true }
  })

  return { ok: true, delivery: txRes.delivery, changed: txRes.changed }
}
