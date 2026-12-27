// Cross-User QQ Friend-Handshake ACL & Owner Concierge Anchor Project Resolution (`mesh-friend-acl.ts`).
// Extracted from `mesh-acl.ts` to keep every server module strictly <= 800 lines.
import type { PoolClient } from 'pg'
import {
  formatOwnerConciergeUri,
  uriMatchesPeerLinkPattern,
  type MeshWakeupPolicy,
  type ParsedEndpointUri,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import type { MeshAclDecision } from './mesh-acl.ts'

/**
 * Resolves the target project anchor for an `agent://owner/<encSub>/concierge` endpoint:
 *  1. Owner's pinned `default_project_id` on their active primary WeChat channel (if active & non-archived)
 *  2. Owner's most recently updated active non-archived, non-terminal project
 *  3. `null` (durably queued in `platform_signals` + `mesh_deliveries` until owner opens a project)
 */
export async function resolveOwnerConciergeAnchorProjectTx(
  client: PoolClient,
  ownerSubject: string,
): Promise<string | null> {
  // 1. Primary active WeChat channel's pinned default_project_id
  try {
    const extTbl = await client.query(`SELECT to_regclass('public.external_endpoints') AS tbl`)
    if (extTbl.rows[0]?.tbl) {
      const wxRes = await client.query(
        `SELECT e.default_project_id
         FROM external_endpoints e
         INNER JOIN projects p ON p.id = e.default_project_id
         WHERE e.owner_subject = $1
           AND e.kind = 'wechat_ilink'
           AND e.status = 'active'
           AND e.default_project_id IS NOT NULL
           AND p.subject = $1
           AND p.purged_at IS NULL
           AND p.archived_at IS NULL
           AND p.status NOT IN ('completed', 'cancelled')
         ORDER BY e.updated_at DESC
         LIMIT 1`,
        [ownerSubject],
      )
      if (wxRes.rows[0]?.default_project_id) {
        return String(wxRes.rows[0].default_project_id)
      }
    }
  } catch {
    // Non-fatal in minimal test schemas without external_endpoints
  }

  // 2. Latest active non-archived project owned by ownerSubject
  const projRes = await client.query(
    `SELECT id
     FROM projects
     WHERE subject = $1
       AND purged_at IS NULL
       AND archived_at IS NULL
       AND status NOT IN ('completed', 'cancelled')
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [ownerSubject],
  )
  return projRes.rows[0]?.id ? String(projRes.rows[0].id) : null
}

function topicAllowedByJsonList(topic: string, rawList: unknown): boolean {
  if (!Array.isArray(rawList) || rawList.length === 0) return true
  return rawList.some((entry) => entry === '*' || entry === topic)
}

function pairMatchesFriendLink(
  fromCandidates: readonly string[],
  toCandidates: readonly string[],
  sourcePattern: string,
  targetPattern: string,
  bidirectional: boolean,
): boolean {
  for (const f of fromCandidates) {
    for (const t of toCandidates) {
      if (uriMatchesPeerLinkPattern(f, sourcePattern) && uriMatchesPeerLinkPattern(t, targetPattern)) {
        return true
      }
      if (
        bidirectional &&
        uriMatchesPeerLinkPattern(f, targetPattern) &&
        uriMatchesPeerLinkPattern(t, sourcePattern)
      ) {
        return true
      }
    }
  }
  return false
}

export async function isFriendPairBlockedTx(
  client: PoolClient,
  subjectA: string,
  subjectB: string,
  urisForBonA: readonly string[],
  urisForAonB: readonly string[],
): Promise<boolean> {
  const tbl = await client.query(`SELECT to_regclass('public.agent_contacts') AS tbl`)
  if (!tbl.rows[0]?.tbl) return false
  const res = await client.query(
    `SELECT 1
     FROM agent_contacts
     WHERE blocked = TRUE
       AND (
         (owner_subject = $1 AND (peer_subject = $2 OR contact_uri = ANY($3::text[])))
         OR (owner_subject = $2 AND (peer_subject = $1 OR contact_uri = ANY($4::text[])))
       )
     LIMIT 1`,
    [subjectA, subjectB, [...urisForBonA], [...urisForAonB]],
  )
  return res.rows.length > 0
}

export async function authorizeFriendHandshakeRouteTx(
  client: PoolClient,
  input: {
    from: ParsedEndpointUri
    to: ParsedEndpointUri
    fromSubject: string
    toSubject: string
    topic: string
    requestedWakeupPolicy: MeshWakeupPolicy
    sourceProjectId: string | null
    explicitTargetProjectId: string | null
  },
): Promise<MeshAclDecision | null> {
  const colCheck = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name = 'mesh_peer_links' AND column_name = 'link_kind'
     LIMIT 1`,
  )
  if (colCheck.rows.length === 0) return null

  const linksRes = await client.query(
    `SELECT id, owner_subject, peer_owner_subject, source_uri, target_uri,
            bidirectional, allowed_topics_json, max_wakeup_policy
     FROM mesh_peer_links
     WHERE link_kind = 'friend_handshake'
       AND enabled = TRUE
       AND (
         (owner_subject = $1 AND peer_owner_subject = $2)
         OR (owner_subject = $2 AND peer_owner_subject = $1)
       )`,
    [input.fromSubject, input.toSubject],
  )
  if (linksRes.rows.length === 0) return null

  const fromConcierge = formatOwnerConciergeUri(input.fromSubject, 'concierge')
  const toConcierge = formatOwnerConciergeUri(input.toSubject, 'concierge')
  const fromCandidates = [...new Set([input.from.uri, fromConcierge])]
  // Strict target matching: never widen a concierge-only friend link to arbitrary `agent://project/<id>/*` targets!
  const toCandidates = [input.to.uri]
  const blockedToCandidates = [...new Set([input.to.uri, toConcierge])]

  let matched = false
  for (const row of linksRes.rows) {
    const srcPat = String(row.source_uri)
    const tgtPat = String(row.target_uri)
    const bidir = Boolean(row.bidirectional)
    if (!pairMatchesFriendLink(fromCandidates, toCandidates, srcPat, tgtPat, bidir)) continue
    if (!topicAllowedByJsonList(input.topic, row.allowed_topics_json)) continue
    matched = true
    break
  }
  if (!matched) return null

  // 0ms instant block cutoff: reject immediately if EITHER side marked `blocked = TRUE`
  if (
    await isFriendPairBlockedTx(client, input.fromSubject, input.toSubject, blockedToCandidates, fromCandidates)
  ) {
    throw new HttpError(
      403,
      'mesh_friend_blocked',
      'Cross-user peer friend connection is blocked',
    )
  }

  let targetProjectId: string | null = input.explicitTargetProjectId
  if (targetProjectId) {
    const activeChk = await client.query(
      `SELECT 1 FROM projects
       WHERE id = $1 AND subject = $2
         AND purged_at IS NULL AND archived_at IS NULL
         AND status NOT IN ('completed', 'cancelled')
       LIMIT 1`,
      [targetProjectId, input.toSubject],
    )
    if (activeChk.rows.length === 0) {
      throw new HttpError(
        409,
        'mesh_target_project_inactive',
        `Target project ${targetProjectId} is archived or terminal and cannot accept cross-user messages`,
      )
    }
  } else {
    targetProjectId = await resolveOwnerConciergeAnchorProjectTx(client, input.toSubject)
  }

  // Cross-user `peer_friend` messages are strictly clamped to max `'when_idle'` (NEVER `'urgent'`)
  const effectiveWakeupPolicy: MeshWakeupPolicy =
    input.requestedWakeupPolicy === 'passive_index' ? 'passive_index' : 'when_idle'

  return {
    trustLevel: 'peer_friend',
    effectiveWakeupPolicy,
    wakeupDowngraded: input.requestedWakeupPolicy === 'urgent',
    sourceProjectId: input.sourceProjectId,
    targetProjectId,
    ownerSubject: input.toSubject,
    senderSubject: input.fromSubject,
    linkSource: 'friend_handshake',
  }
}

export async function resolveAgentEndpointSubjectTx(
  client: PoolClient,
  endpoint: Extract<ParsedEndpointUri, { kind: 'project_agent' | 'owner_agent' }>,
  caller: { kind: 'bridge' | 'operator' | 'internal'; scopedProjectId?: string | null },
  role: 'from' | 'to',
): Promise<{ subject: string; projectId: string | null }> {
  if (endpoint.kind === 'project_agent') {
    if (
      role === 'from' &&
      caller.kind === 'bridge' &&
      caller.scopedProjectId &&
      caller.scopedProjectId !== endpoint.projectId
    ) {
      throw new HttpError(
        403,
        'mesh_project_scope_mismatch',
        `Bridge caller scoped to ${caller.scopedProjectId} cannot send as ${endpoint.projectId}`,
      )
    }
    const res = await client.query(
      `SELECT id, subject, archived_at, status FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
      [endpoint.projectId],
    )
    const row = res.rows[0]
    if (!row) {
      throw new HttpError(
        404,
        'mesh_project_not_found',
        `${role === 'from' ? 'Source' : 'Target'} project not found: ${endpoint.projectId}`,
      )
    }
    if (
      role === 'to' &&
      (row.archived_at !== null && row.archived_at !== undefined ||
        String(row.status) === 'completed' ||
        String(row.status) === 'cancelled')
    ) {
      throw new HttpError(
        409,
        'mesh_target_project_inactive',
        `Target project ${endpoint.projectId} is archived or terminal`,
      )
    }
    return { subject: String(row.subject), projectId: String(row.id) }
  }

  let projectId: string | null = null
  if (role === 'from' && caller.kind === 'bridge') {
    if (!caller.scopedProjectId) {
      throw new HttpError(
        403,
        'mesh_project_scope_mismatch',
        'Scoped bridge project required for owner_agent sends',
      )
    }
    const res = await client.query(
      `SELECT id, subject FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
      [caller.scopedProjectId],
    )
    const row = res.rows[0]
    if (!row || String(row.subject) !== endpoint.tenantSubject) {
      throw new HttpError(
        403,
        'mesh_cross_tenant_denied',
        'Bridge caller cannot impersonate another owner_agent',
      )
    }
    projectId = String(row.id)
  }
  return { subject: endpoint.tenantSubject, projectId }
}
