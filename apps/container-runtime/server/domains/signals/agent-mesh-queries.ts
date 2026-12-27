// AgentEvents Mesh read & acknowledgement queries (`listMeshPeers`, `listMeshDeliveries`,
// `ackMeshDelivery`) + shared row mapper (`mapMeshDeliveryRow`).
// Extracted from `agent-mesh-repo.ts` to keep every server module strictly <= 800 lines.
import type { Pool } from 'pg'
import {
  AckMeshDeliveryRequestSchema,
  MeshDeliveryStatusSchema,
  formatEndpointUri,
  parseEndpointUri,
  parseMeshPeerLinkUri,
  type AckMeshDeliveryResponse,
  type ListMeshDeliveriesResponse,
  type ListMeshPeersResponse,
  type MeshDelivery,
  type MeshDeliveryStatus,
  type MeshPeerDescriptor,
  type MeshSameTenantPolicy,
  type MeshTrustLevel,
  type MeshWakeupPolicy,
  type PlatformSignal,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import { ensureAgentMeshSchema } from './agent-mesh-schema.ts'
import { cleanOptionalId, mapPlatformSignalRow } from './platform-signals-repo.ts'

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
  friend_handshake: 4,
  external_ref: 3,
  same_tenant_policy: 2,
  same_project: 1,
  platform: 0,
}

export function mapMeshDeliveryRow(
  row: Record<string, unknown>,
  signal?: PlatformSignal,
): MeshDelivery {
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
    errorCode:
      row.error_code !== null && row.error_code !== undefined ? String(row.error_code) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    ...(signal ? { signal } : {}),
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
    `SELECT * FROM mesh_peer_links WHERE owner_subject = $1 AND enabled = TRUE`,
    [ownerSubject],
  )
  const friendContactMeta = new Map<string, { label: string | null; blocked: boolean }>()
  const hasFriendLinks = linksRes.rows.some((r) => r.link_kind === 'friend_handshake')
  if (hasFriendLinks) {
    try {
      const cRes = await pool.query(
        `SELECT contact_uri, alias, display_name, blocked FROM agent_contacts WHERE owner_subject = $1`,
        [ownerSubject],
      )
      for (const c of cRes.rows) {
        const label =
          (c.alias ? String(c.alias) : null) ?? (c.display_name ? String(c.display_name) : null)
        friendContactMeta.set(String(c.contact_uri), { label, blocked: Boolean(c.blocked) })
      }
    } catch {
      // non-fatal if agent_contacts not bootstrapped
    }
  }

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
      ? row.allowed_topics_json.filter(
          (t: unknown): t is string => typeof t === 'string' && t.length > 0,
        )
      : ['agent.mesh_message', 'agent.mesh_reply']
    const maxWakeupPolicy = String(row.max_wakeup_policy) as MeshWakeupPolicy

    if (row.link_kind === 'friend_handshake') {
      const peerPat =
        srcParsed.kind === 'owner_pattern' && srcParsed.tenantSubject === ownerSubject
          ? tgtParsed
          : srcParsed
      if (peerPat.kind === 'owner_pattern') {
        const role = peerPat.role === '*' ? 'concierge' : peerPat.role
        const peerUri = formatEndpointUri({
          kind: 'owner_agent',
          tenantSubject: peerPat.tenantSubject,
          role,
        })
        const meta = friendContactMeta.get(peerUri)
        if (meta?.blocked) continue
        upsertPeer({
          uri: peerUri,
          kind: 'owner_agent',
          projectId: null,
          projectTitle: meta?.label ?? null,
          role,
          agentId: null,
          linkSource: 'friend_handshake',
          maxWakeupPolicy: maxWakeupPolicy === 'passive_index' ? 'passive_index' : 'when_idle',
          allowedTopics,
        })
      }
      continue
    }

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
      } else if (peerPat.kind === 'platform_agent') {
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
    if (
      Boolean(row.bidirectional) &&
      tgtParsed.kind === 'project_pattern' &&
      tgtParsed.projectId === projectId
    ) {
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
  options: { scopedProjectId?: string | null } = {},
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
    if (
      options.scopedProjectId &&
      String(row.target_project_id ?? '') !== options.scopedProjectId
    ) {
      throw new HttpError(
        403,
        'mesh_project_scope_mismatch',
        `Bridge caller scoped to ${options.scopedProjectId} cannot ack delivery for project ${String(row.target_project_id ?? 'none')}`,
      )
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
