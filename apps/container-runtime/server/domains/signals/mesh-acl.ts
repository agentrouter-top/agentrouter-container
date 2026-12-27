// Hard Security Guards & Same-Tenant Peer-Link Management for AgentEvents Mesh:
// - Same-tenant-only peer ACL (`mesh_peer_links` OR PR #91 `project_external_refs`)
// - PR #97 privilege separation (`BRIDGE_TOKEN` NEVER impersonates `agent://platform/*`, `system://*`, or `source://*`)
// - Wakeup policy clamping (`untrusted_external` cannot request `urgent` unless explicitly opted-in)
// - Bounded sliding-window rate limiter (pair 20/min, sender 60/min)
// - Customer-managed same-tenant `mesh_peer_links` CRUD
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  CANONICAL_MESH_TOPICS,
  CreateMeshPeerLinkRequestSchema,
  EXTERNAL_SOURCE_MESH_TOPICS,
  PEER_MESH_ALLOWED_TOPICS,
  uriMatchesPeerLinkPattern,
  type CreateMeshPeerLinkResponse,
  type DeleteMeshPeerLinkResponse,
  type ListMeshPeerLinksResponse,
  type MeshPeerLink,
  type MeshSameTenantPolicy,
  type MeshTrustLevel,
  type MeshWakeupPolicy,
  type ParsedEndpointUri,
  type PlatformSignalSeverity,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import { ensureAgentMeshSchema } from './agent-mesh-schema.ts'
import {
  authorizeFriendHandshakeRouteTx,
  resolveAgentEndpointSubjectTx,
  resolveOwnerConciergeAnchorProjectTx,
} from './mesh-friend-acl.ts'
import { cleanOptionalId } from './platform-signals-repo.ts'

export interface MeshCallerAuth {
  kind: 'bridge' | 'operator' | 'internal'
  scopedProjectId?: string | null
  actorId?: string | null
}

export interface MeshAclInput {
  from: ParsedEndpointUri
  to: ParsedEndpointUri
  topic: string
  severity: PlatformSignalSeverity
  requestedWakeupPolicy: MeshWakeupPolicy
  caller: MeshCallerAuth
  sameTenantPolicy?: MeshSameTenantPolicy
  allowUrgentFromExternal?: boolean
}

export interface MeshAclDecision {
  trustLevel: MeshTrustLevel
  effectiveWakeupPolicy: MeshWakeupPolicy
  wakeupDowngraded: boolean
  sourceProjectId: string | null
  targetProjectId: string | null
  ownerSubject: string | null
  senderSubject?: string | null
  linkSource:
    | 'explicit_link'
    | 'friend_handshake'
    | 'external_ref'
    | 'same_tenant_policy'
    | 'same_project'
    | 'platform'
    | 'external_source'
    | 'system'
}

const WAKEUP_RANK: Record<MeshWakeupPolicy, number> = {
  passive_index: 0,
  when_idle: 1,
  urgent: 2,
}

const MESH_NEVER_ALLOWED_TOPICS: ReadonlySet<string> = new Set([
  'platform.agent_reply',
  'owner.iteration_request',
])
const PEER_ALLOWED_TOPIC_SET: ReadonlySet<string> = new Set(PEER_MESH_ALLOWED_TOPICS)
const EXTERNAL_ALLOWED_TOPIC_SET: ReadonlySet<string> = new Set(EXTERNAL_SOURCE_MESH_TOPICS)
const PLATFORM_OR_SYSTEM_ALLOWED_TOPICS: ReadonlySet<string> = new Set([
  ...CANONICAL_MESH_TOPICS.filter((t) => t !== 'external.ingest.batch'),
  'ops.supply_alert',
])

export function normalizeRateLimitEndpointKey(parsed: ParsedEndpointUri): string {
  if (parsed.kind === 'project_agent') {
    return `agent://project/${parsed.projectId}`
  }
  return parsed.uri
}

export function assertAllowedMeshTopic(
  topic: string,
  from: ParsedEndpointUri,
  caller: MeshCallerAuth,
): void {
  if (MESH_NEVER_ALLOWED_TOPICS.has(topic)) {
    throw new HttpError(
      403,
      'mesh_topic_forbidden',
      `Topic "${topic}" is forbidden on the AgentEvents mesh`,
    )
  }
  if (from.kind === 'project_agent' || caller.kind === 'bridge') {
    if (!PEER_ALLOWED_TOPIC_SET.has(topic)) {
      throw new HttpError(
        403,
        'mesh_topic_forbidden',
        `Project/bridge mesh senders may only emit ${PEER_MESH_ALLOWED_TOPICS.join(', ')} (got "${topic}")`,
      )
    }
    return
  }
  if (from.kind === 'external_source') {
    if (!EXTERNAL_ALLOWED_TOPIC_SET.has(topic)) {
      throw new HttpError(
        403,
        'mesh_topic_forbidden',
        `External source mesh senders may only emit ${EXTERNAL_SOURCE_MESH_TOPICS.join(', ')} (got "${topic}")`,
      )
    }
    return
  }
  if (from.kind === 'platform_agent' || from.kind === 'system') {
    if (!PLATFORM_OR_SYSTEM_ALLOWED_TOPICS.has(topic)) {
      throw new HttpError(
        403,
        'mesh_topic_forbidden',
        `Topic "${topic}" is not permitted for ${from.kind} mesh senders`,
      )
    }
  }
}

export function clampWakeupPolicy(
  requested: MeshWakeupPolicy,
  maxAllowed: MeshWakeupPolicy,
): { effective: MeshWakeupPolicy; downgraded: boolean } {
  if (WAKEUP_RANK[requested] <= WAKEUP_RANK[maxAllowed]) {
    return { effective: requested, downgraded: false }
  }
  return { effective: maxAllowed, downgraded: true }
}

interface ProjectRowLite {
  id: string
  subject: string
  title: string
  status: string
}

async function loadActiveProjectsTx(
  client: PoolClient,
  projectIds: readonly string[],
): Promise<Map<string, ProjectRowLite>> {
  const unique = [...new Set(projectIds.filter(Boolean))]
  const out = new Map<string, ProjectRowLite>()
  if (unique.length === 0) return out
  const res = await client.query(
    `SELECT id, subject, title, status
     FROM projects
     WHERE id = ANY($1::text[]) AND purged_at IS NULL`,
    [unique],
  )
  for (const row of res.rows) {
    out.set(String(row.id), {
      id: String(row.id),
      subject: String(row.subject),
      title: String(row.title ?? ''),
      status: String(row.status ?? ''),
    })
  }
  return out
}

function topicAllowedByList(topic: string, rawList: unknown): boolean {
  if (!Array.isArray(rawList) || rawList.length === 0) return true
  return rawList.some((entry) => entry === '*' || entry === topic)
}

export async function hasExternalRefBetweenProjectsTx(
  client: PoolClient,
  ownerSubject: string,
  projectA: string,
  projectB: string,
): Promise<boolean> {
  const tbl = await client.query(`SELECT to_regclass('public.project_external_refs') AS tbl`)
  if (!tbl.rows[0]?.tbl) return false
  const res = await client.query(
    `SELECT id
     FROM project_external_refs
     WHERE owner_subject = $1
       AND source_kind = 'project'
       AND (
         (project_id = $2 AND source_project_id = $3)
         OR (project_id = $3 AND source_project_id = $2)
       )
     LIMIT 1`,
    [ownerSubject, projectA, projectB],
  )
  return res.rows.length > 0
}

export async function authorizeMeshRouteTx(
  client: PoolClient,
  input: MeshAclInput,
): Promise<MeshAclDecision> {
  const { from, to, topic, severity, requestedWakeupPolicy, caller } = input
  const sameTenantPolicy: MeshSameTenantPolicy = input.sameTenantPolicy ?? 'explicit_links_only'

  // 1. Hard Sender Identity / Privilege Separation Guards (PR #97) & Topic Allowlists
  if (from.kind === 'external_source') {
    if (caller.kind !== 'internal') {
      throw new HttpError(
        403,
        'mesh_source_spoof_denied',
        'External source URIs (source://) may only be emitted internally by the ingest substrate',
      )
    }
  } else if (from.kind === 'system') {
    if (caller.kind !== 'internal' && caller.kind !== 'operator') {
      throw new HttpError(
        403,
        'mesh_system_spoof_denied',
        'Bridge credentials cannot impersonate system:// endpoints',
      )
    }
  } else if (from.kind === 'platform_agent') {
    if (caller.kind !== 'operator' && caller.kind !== 'internal') {
      throw new HttpError(
        403,
        'mesh_platform_spoof_denied',
        'Project bridge tokens cannot impersonate agent://platform/* endpoints (explicit OPERATOR_TOKEN/ADMIN_TOKEN required)',
      )
    }
  } else if (from.kind === 'human' || from.kind === 'human_actor') {
    throw new HttpError(
      403,
      'mesh_route_forbidden',
      'Direct sending from human:// URIs is not permitted on the agent mesh',
    )
  }
  assertAllowedMeshTopic(topic, from, caller)

  // 2. Route Matrix Evaluation
  // Case A: project_agent | owner_agent -> project_agent | owner_agent
  if (
    (from.kind === 'project_agent' || from.kind === 'owner_agent') &&
    (to.kind === 'project_agent' || to.kind === 'owner_agent')
  ) {
    const resolvedFrom = await resolveAgentEndpointSubjectTx(client, from, caller, 'from')
    const resolvedTo = await resolveAgentEndpointSubjectTx(client, to, caller, 'to')
    const fromSubject = resolvedFrom.subject
    const toSubject = resolvedTo.subject
    const sourceProjectId = resolvedFrom.projectId
    const explicitTargetProjectId = resolvedTo.projectId

    // Cross-user route: strictly denied UNLESS authorized by enabled & unblocked `friend_handshake`!
    if (fromSubject !== toSubject) {
      const friendDecision = await authorizeFriendHandshakeRouteTx(client, {
        from,
        to,
        fromSubject,
        toSubject,
        topic,
        requestedWakeupPolicy,
        sourceProjectId,
        explicitTargetProjectId,
      })
      if (friendDecision) return friendDecision
      throw new HttpError(
        403,
        'mesh_cross_tenant_denied',
        'Cross-tenant agent-to-agent messaging is strictly forbidden',
      )
    }

    // Same-tenant owner_agent concierge route
    if (from.kind === 'owner_agent' || to.kind === 'owner_agent') {
      const targetProjectId =
        explicitTargetProjectId ?? (await resolveOwnerConciergeAnchorProjectTx(client, toSubject))
      const wake = clampWakeupPolicy(requestedWakeupPolicy, 'when_idle')
      return {
        trustLevel: 'trusted_project',
        effectiveWakeupPolicy: wake.effective,
        wakeupDowngraded: wake.downgraded,
        sourceProjectId,
        targetProjectId,
        ownerSubject: fromSubject,
        senderSubject: fromSubject,
        linkSource: 'same_project',
      }
    }

    const fromProjId = from.projectId
    const toProjId = to.projectId

    // Same project internal handoff
    if (fromProjId === toProjId) {
      const maxWake: MeshWakeupPolicy = severity === 'critical' ? 'urgent' : 'when_idle'
      const wake = clampWakeupPolicy(requestedWakeupPolicy, maxWake)
      return {
        trustLevel: 'trusted_project',
        effectiveWakeupPolicy: wake.effective,
        wakeupDowngraded: wake.downgraded,
        sourceProjectId: fromProjId,
        targetProjectId: toProjId,
        ownerSubject: fromSubject,
        senderSubject: fromSubject,
        linkSource: 'same_project',
      }
    }

    const ownerSubject = fromSubject

    // Check explicit mesh_peer_links first
    const linksRes = await client.query(
      `SELECT source_uri, target_uri, bidirectional, allowed_topics_json, max_wakeup_policy
       FROM mesh_peer_links
       WHERE owner_subject = $1 AND enabled = TRUE`,
      [ownerSubject],
    )
    let matchedExplicitMaxWake: MeshWakeupPolicy | null = null
    for (const row of linksRes.rows) {
      const srcPat = String(row.source_uri)
      const tgtPat = String(row.target_uri)
      const bidir = Boolean(row.bidirectional)
      const forwardMatch =
        uriMatchesPeerLinkPattern(from.uri, srcPat) && uriMatchesPeerLinkPattern(to.uri, tgtPat)
      const reverseMatch =
        bidir &&
        uriMatchesPeerLinkPattern(from.uri, tgtPat) &&
        uriMatchesPeerLinkPattern(to.uri, srcPat)
      if (!forwardMatch && !reverseMatch) continue
      if (!topicAllowedByList(topic, row.allowed_topics_json)) continue

      const linkMax = String(row.max_wakeup_policy) as MeshWakeupPolicy
      if (
        matchedExplicitMaxWake === null ||
        WAKEUP_RANK[linkMax] > WAKEUP_RANK[matchedExplicitMaxWake]
      ) {
        matchedExplicitMaxWake = linkMax
      }
    }

    if (matchedExplicitMaxWake !== null) {
      const wake = clampWakeupPolicy(requestedWakeupPolicy, matchedExplicitMaxWake)
      return {
        trustLevel: 'trusted_project',
        effectiveWakeupPolicy: wake.effective,
        wakeupDowngraded: wake.downgraded,
        sourceProjectId: fromProjId,
        targetProjectId: toProjId,
        ownerSubject,
        senderSubject: ownerSubject,
        linkSource: 'explicit_link',
      }
    }

    // Check PR #91 sibling project_external_refs mount
    if (await hasExternalRefBetweenProjectsTx(client, ownerSubject, fromProjId, toProjId)) {
      const wake = clampWakeupPolicy(requestedWakeupPolicy, 'when_idle')
      return {
        trustLevel: 'trusted_project',
        effectiveWakeupPolicy: wake.effective,
        wakeupDowngraded: wake.downgraded,
        sourceProjectId: fromProjId,
        targetProjectId: toProjId,
        ownerSubject,
        senderSubject: ownerSubject,
        linkSource: 'external_ref',
      }
    }

    // Optional relaxed same-tenant policy (disabled by default)
    if (sameTenantPolicy === 'allow_same_tenant') {
      const wake = clampWakeupPolicy(requestedWakeupPolicy, 'when_idle')
      return {
        trustLevel: 'trusted_project',
        effectiveWakeupPolicy: wake.effective,
        wakeupDowngraded: wake.downgraded,
        sourceProjectId: fromProjId,
        targetProjectId: toProjId,
        ownerSubject,
        senderSubject: ownerSubject,
        linkSource: 'same_tenant_policy',
      }
    }

    throw new HttpError(
      403,
      'mesh_peer_not_linked',
      `Target project ${toProjId} is not explicitly linked with ${fromProjId} via mesh_peer_links or project_external_refs`,
    )
  }

  // Case B: project_agent -> platform_agent
  if (from.kind === 'project_agent' && to.kind === 'platform_agent') {
    if (caller.kind === 'bridge' && caller.scopedProjectId && caller.scopedProjectId !== from.projectId) {
      throw new HttpError(
        403,
        'mesh_project_scope_mismatch',
        `Bridge caller scoped to ${caller.scopedProjectId} cannot send as ${from.projectId}`,
      )
    }
    const projects = await loadActiveProjectsTx(client, [from.projectId])
    const fromProj = projects.get(from.projectId)
    if (!fromProj) {
      throw new HttpError(404, 'mesh_project_not_found', `Source project not found: ${from.projectId}`)
    }
    const maxWake: MeshWakeupPolicy = severity === 'critical' ? 'urgent' : 'when_idle'
    const wake = clampWakeupPolicy(requestedWakeupPolicy, maxWake)
    return {
      trustLevel: 'trusted_project',
      effectiveWakeupPolicy: wake.effective,
      wakeupDowngraded: wake.downgraded,
      sourceProjectId: fromProj.id,
      targetProjectId: null,
      ownerSubject: fromProj.subject,
      linkSource: 'platform',
    }
  }

  // Case C: platform_agent -> project_agent
  if (from.kind === 'platform_agent' && to.kind === 'project_agent') {
    const projects = await loadActiveProjectsTx(client, [to.projectId])
    const toProj = projects.get(to.projectId)
    if (!toProj) {
      throw new HttpError(404, 'mesh_project_not_found', `Target project not found: ${to.projectId}`)
    }
    return {
      trustLevel: 'trusted_platform',
      effectiveWakeupPolicy: requestedWakeupPolicy,
      wakeupDowngraded: false,
      sourceProjectId: null,
      targetProjectId: toProj.id,
      ownerSubject: toProj.subject,
      linkSource: 'platform',
    }
  }

  // Case D: external_source (source://) -> project_agent or human/human_actor
  if (
    from.kind === 'external_source' &&
    (to.kind === 'project_agent' || to.kind === 'human' || to.kind === 'human_actor')
  ) {
    let targetProjectId: string | null = null
    if (to.kind === 'project_agent') {
      const projects = await loadActiveProjectsTx(client, [to.projectId])
      const toProj = projects.get(to.projectId)
      if (!toProj) {
        throw new HttpError(404, 'mesh_project_not_found', `Target project not found: ${to.projectId}`)
      }
      if (toProj.subject !== from.tenantSubject) {
        throw new HttpError(
          403,
          'mesh_cross_tenant_denied',
          'External source endpoint cannot deliver across tenant boundaries',
        )
      }
      targetProjectId = toProj.id
    } else if (to.kind === 'human' && to.tenantSubject !== from.tenantSubject) {
      throw new HttpError(
        403,
        'mesh_cross_tenant_denied',
        'External source endpoint cannot deliver to another tenant human endpoint',
      )
    } else if (
      to.kind === 'human_actor' &&
      to.tenantSubject &&
      to.tenantSubject !== from.tenantSubject
    ) {
      throw new HttpError(
        403,
        'mesh_cross_tenant_denied',
        'External source endpoint cannot deliver to another tenant human endpoint',
      )
    }

    if (requestedWakeupPolicy === 'urgent' && !input.allowUrgentFromExternal) {
      throw new HttpError(
        403,
        'mesh_untrusted_urgent_denied',
        'untrusted_external sources cannot request urgent wakeup unless explicitly enabled by endpoint config',
      )
    }

    return {
      trustLevel: 'untrusted_external',
      effectiveWakeupPolicy: requestedWakeupPolicy,
      wakeupDowngraded: false,
      sourceProjectId: null,
      targetProjectId,
      ownerSubject: from.tenantSubject,
      linkSource: 'external_source',
    }
  }

  // Case E: system -> project_agent | platform_agent | human | human_actor
  if (
    from.kind === 'system' &&
    (to.kind === 'project_agent' ||
      to.kind === 'platform_agent' ||
      to.kind === 'human' ||
      to.kind === 'human_actor')
  ) {
    let targetProjectId: string | null = null
    let ownerSubject: string | null = null
    if (to.kind === 'project_agent') {
      const projects = await loadActiveProjectsTx(client, [to.projectId])
      const toProj = projects.get(to.projectId)
      if (!toProj) {
        throw new HttpError(404, 'mesh_project_not_found', `Target project not found: ${to.projectId}`)
      }
      targetProjectId = toProj.id
      ownerSubject = toProj.subject
    } else if (to.kind === 'human') {
      ownerSubject = to.tenantSubject
    } else if (to.kind === 'human_actor' && to.tenantSubject) {
      ownerSubject = to.tenantSubject
    }
    return {
      trustLevel: 'trusted_system',
      effectiveWakeupPolicy: requestedWakeupPolicy,
      wakeupDowngraded: false,
      sourceProjectId: null,
      targetProjectId,
      ownerSubject,
      linkSource: 'system',
    }
  }

  // Fail-closed default
  throw new HttpError(
    403,
    'mesh_route_forbidden',
    `Mesh route from ${from.kind} to ${to.kind} is forbidden`,
  )
}

// ---- Bounded Sliding-Window Rate Limiter (Per Pool) -----------------------------------------------------

const RATE_WINDOW_MS = 60_000
const MAX_TRACKED_KEYS = 2_000

export class MeshRateLimiter {
  private readonly pairWindows = new Map<string, number[]>()
  private readonly senderWindows = new Map<string, number[]>()
  private readonly maxTrackedKeys: number

  constructor(maxTrackedKeys = MAX_TRACKED_KEYS) {
    this.maxTrackedKeys = Math.max(1, Math.floor(maxTrackedKeys))
  }

  getTrackedKeyCounts(): { pairs: number; senders: number } {
    return { pairs: this.pairWindows.size, senders: this.senderWindows.size }
  }

  private pruneAndCheck(
    store: Map<string, number[]>,
    key: string,
    limit: number,
    nowMs: number,
  ): { ok: true; timestamps: number[] } | { ok: false; retryAfterSeconds: number } {
    const cutoff = nowMs - RATE_WINDOW_MS
    if (store.size >= this.maxTrackedKeys && !store.has(key)) {
      for (const [k, arr] of store.entries()) {
        if (arr.length === 0 || arr[arr.length - 1]! <= cutoff) {
          store.delete(k)
        }
      }
      // Hard cap: evict oldest active buckets if still at/above ceiling
      while (store.size >= this.maxTrackedKeys) {
        const oldestKey = store.keys().next().value
        if (oldestKey === undefined) break
        store.delete(oldestKey)
      }
    }
    const prev = store.get(key) ?? []
    const recent = prev.filter((ts) => ts > cutoff)
    if (recent.length >= limit) {
      const oldest = recent[0] ?? nowMs
      const retryAfterMs = Math.max(1_000, oldest + RATE_WINDOW_MS - nowMs)
      store.set(key, recent)
      return { ok: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1_000) }
    }
    return { ok: true, timestamps: recent }
  }

  consumeOrThrow(
    fromKey: string,
    toKey: string,
    options: { pairPerMin?: number; senderPerMin?: number; nowMs?: number } = {},
  ): void {
    const nowMs = options.nowMs ?? Date.now()
    const pairLimit = Math.max(1, Math.floor(options.pairPerMin ?? 20))
    const senderLimit = Math.max(pairLimit, Math.floor(options.senderPerMin ?? Math.max(60, pairLimit * 3)))
    const pairKey = `${fromKey}\0${toKey}`

    const pairCheck = this.pruneAndCheck(this.pairWindows, pairKey, pairLimit, nowMs)
    if (!pairCheck.ok) {
      throw new HttpError(
        429,
        'mesh_rate_limited',
        `Mesh pair rate limit exceeded (${pairLimit}/min for ${fromKey} -> ${toKey})`,
        { retryAfterSeconds: pairCheck.retryAfterSeconds, limit: pairLimit, scope: 'pair' },
      )
    }

    const senderCheck = this.pruneAndCheck(this.senderWindows, fromKey, senderLimit, nowMs)
    if (!senderCheck.ok) {
      throw new HttpError(
        429,
        'mesh_rate_limited',
        `Mesh sender rate limit exceeded (${senderLimit}/min for ${fromKey})`,
        { retryAfterSeconds: senderCheck.retryAfterSeconds, limit: senderLimit, scope: 'sender' },
      )
    }

    pairCheck.timestamps.push(nowMs)
    senderCheck.timestamps.push(nowMs)
    // Refresh insertion order for LRU-like bounded eviction
    this.pairWindows.delete(pairKey)
    this.pairWindows.set(pairKey, pairCheck.timestamps)
    this.senderWindows.delete(fromKey)
    this.senderWindows.set(fromKey, senderCheck.timestamps)
  }

  reset(): void {
    this.pairWindows.clear()
    this.senderWindows.clear()
  }
}

const poolRateLimiters = new WeakMap<Pool, MeshRateLimiter>()

export function getMeshRateLimiter(pool: Pool): MeshRateLimiter {
  let limiter = poolRateLimiters.get(pool)
  if (!limiter) {
    limiter = new MeshRateLimiter()
    poolRateLimiters.set(pool, limiter)
  }
  return limiter
}

// ---- Customer-Managed Same-Tenant Peer Links CRUD -------------------------------------------------------

function mapMeshPeerLinkRow(row: Record<string, unknown>): MeshPeerLink {
  const rawTopics = row.allowed_topics_json
  const allowedTopics = Array.isArray(rawTopics)
    ? rawTopics.filter((t: unknown): t is string => typeof t === 'string' && t.length > 0)
    : ['agent.mesh_message', 'agent.mesh_reply']
  return {
    id: String(row.id),
    ownerSubject: String(row.owner_subject),
    peerOwnerSubject: row.peer_owner_subject ? String(row.peer_owner_subject) : null,
    linkKind: row.link_kind === 'friend_handshake' ? 'friend_handshake' : 'same_tenant',
    sourceUri: String(row.source_uri),
    targetUri: String(row.target_uri),
    bidirectional: Boolean(row.bidirectional),
    allowedTopics,
    maxWakeupPolicy: String(row.max_wakeup_policy) as MeshWakeupPolicy,
    enabled: Boolean(row.enabled),
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export async function listMeshPeerLinks(
  pool: Pool,
  ownerSubject: string,
): Promise<ListMeshPeerLinksResponse> {
  await ensureAgentMeshSchema(pool)
  const { rows } = await pool.query(
    `SELECT * FROM mesh_peer_links WHERE owner_subject = $1 ORDER BY created_at DESC, id DESC`,
    [ownerSubject],
  )
  return { ok: true, links: rows.map(mapMeshPeerLinkRow) }
}

function computeMeshAdvisoryLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

export async function createMeshPeerLink(
  pool: Pool,
  ownerSubject: string,
  rawBody: unknown,
  createdBy = ownerSubject,
  options?: {
    assertPeerLimitTx?: (client: PoolClient, activeCount: number) => Promise<void>
  },
): Promise<CreateMeshPeerLinkResponse> {
  const parsed = CreateMeshPeerLinkRequestSchema.parse(rawBody)
  if (parsed.sourceProjectId === parsed.targetProjectId) {
    throw new HttpError(400, 'invalid_peer_link', 'sourceProjectId and targetProjectId must be distinct projects')
  }
  await ensureAgentMeshSchema(pool)

  const link = await withTransaction(pool, async (client: PoolClient) => {
    const [lk1, lk2] = computeMeshAdvisoryLockKeys('mesh_peer_links', ownerSubject)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])

    const projRes = await client.query(
      `SELECT id, subject FROM projects WHERE id = ANY($1::text[]) AND purged_at IS NULL`,
      [[parsed.sourceProjectId, parsed.targetProjectId]],
    )
    const byId = new Map<string, string>(projRes.rows.map((r) => [String(r.id), String(r.subject)]))
    const srcSub = byId.get(parsed.sourceProjectId)
    const tgtSub = byId.get(parsed.targetProjectId)
    if (!srcSub || !tgtSub) {
      throw new HttpError(404, 'mesh_project_not_found', 'Source or target project not found')
    }
    if (srcSub !== ownerSubject || tgtSub !== ownerSubject) {
      throw new HttpError(403, 'mesh_cross_tenant_denied', 'Peer links may only connect two projects owned by the same tenant')
    }

    const sourceUri = `agent://project/${parsed.sourceProjectId}/${parsed.sourceRole ?? '*'}`
    const targetUri = `agent://project/${parsed.targetProjectId}/${parsed.targetRole ?? '*'}`

    if (options?.assertPeerLimitTx) {
      const existingRes = await client.query(
        `SELECT enabled FROM mesh_peer_links
         WHERE owner_subject = $1 AND source_uri = $2 AND target_uri = $3
         LIMIT 1`,
        [ownerSubject, sourceUri, targetUri],
      )
      if (!existingRes.rows[0]?.enabled) {
        const cntRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM mesh_peer_links
           WHERE owner_subject = $1 AND enabled = TRUE`,
          [ownerSubject],
        )
        await options.assertPeerLimitTx(client, Number(cntRes.rows[0]?.cnt ?? 0))
      }
    }

    const id = `mpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`

    const res = await client.query(
      `INSERT INTO mesh_peer_links (
         id, owner_subject, source_uri, target_uri, bidirectional,
         allowed_topics_json, max_wakeup_policy, enabled, created_by, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6::jsonb, $7, TRUE, $8, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
       )
       ON CONFLICT (owner_subject, source_uri, target_uri) DO UPDATE
       SET bidirectional = EXCLUDED.bidirectional,
           allowed_topics_json = EXCLUDED.allowed_topics_json,
           max_wakeup_policy = EXCLUDED.max_wakeup_policy,
           enabled = TRUE,
           updated_at = date_trunc('milliseconds', NOW())
       RETURNING *`,
      [
        id,
        ownerSubject,
        sourceUri,
        targetUri,
        parsed.bidirectional,
        JSON.stringify(parsed.allowedTopics),
        parsed.maxWakeupPolicy,
        cleanOptionalId(createdBy, 128) ?? ownerSubject,
      ],
    )
    return mapMeshPeerLinkRow(res.rows[0]!)
  })

  return { ok: true, link }
}

export async function deleteMeshPeerLink(
  pool: Pool,
  ownerSubject: string,
  linkId: string,
): Promise<DeleteMeshPeerLinkResponse> {
  await ensureAgentMeshSchema(pool)
  const res = await pool.query(
    `DELETE FROM mesh_peer_links WHERE id = $1 AND owner_subject = $2 RETURNING id`,
    [linkId, ownerSubject],
  )
  if (res.rows.length === 0) {
    throw new HttpError(404, 'mesh_peer_link_not_found', `Mesh peer link not found: ${linkId}`)
  }
  return { ok: true, linkId, deleted: true }
}
