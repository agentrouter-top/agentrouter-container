// V5.1 Agent QQ `PR-Q2` Cross-User & Cross-Vertical-Site Friend Handshake Service (`im-friend-service.ts`).
// Implements:
//   - Stateless HMAC Contact Card verification + anti-enumeration guard
//   - `sendFriendRequest` (entitlement `peerAgentContactsLimit` under `pg_advisory_xact_lock`,
//     10/hr outbound anti-spam, <=20 pending inbound cap, blocked fail-closed, `agent.friend_request` signal)
//   - `respondFriendRequest` (`accept` | `reject` | `unfriend` | `block` atomically in 1 PG transaction
//     with bidirectional `mesh_peer_links` creation / 0ms instant cutoff deletion & `agent.friend_accepted`)
//   - Clean `ImFederationTransport` seam (`LocalPgImFederation` default for shared-DB / multi-app sites)
import { createHash, randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  ImFriendRequestSchema,
  ImFriendRespondSchema,
  canonicalizeImParticipantUri,
  formatOwnerConciergeUri,
  parseEndpointUri,
  stripInternalXmlTags,
  type AgentContact,
  type ImFriendAction,
  type ImFriendRequestResponse,
  type ImFriendRespondResponse,
  type PlatformSignal,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { emitPlatformSignalLive } from '../signals/platform-signals-repo.ts'
import { mapAgentContactRow } from './im-contacts-repo.ts'
import { verifyFriendContactCard, type FriendCardSecretOptions } from './im-friend-card.ts'
import {
  DEFAULT_LOCAL_FEDERATION,
  FRIEND_REQUEST_PENDING_INBOUND_CAP,
  FRIEND_REQUEST_RATE_LIMIT_PER_HOUR,
  FriendRequestRateLimiter,
  LocalPgImFederation,
  getFriendRequestRateLimiter,
  type ImFederationAcceptDeliveryInput,
  type ImFederationRequestDeliveryInput,
  type ImFederationTransport,
} from './im-friend-federation.ts'
import { ensureAgentImSchema } from './im-schema.ts'

export {
  FRIEND_REQUEST_PENDING_INBOUND_CAP,
  FRIEND_REQUEST_RATE_LIMIT_PER_HOUR,
  FriendRequestRateLimiter,
  LocalPgImFederation,
  getFriendRequestRateLimiter,
  type ImFederationAcceptDeliveryInput,
  type ImFederationRequestDeliveryInput,
  type ImFederationTransport,
}

const FRIEND_LINK_ALLOWED_TOPICS_JSON = JSON.stringify([
  'agent.mesh_message',
  'agent.mesh_reply',
  'agent.friend_request',
  'agent.friend_accepted',
])

function computeLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

function scrubOptionalText(raw: string | null | undefined, maxChars: number): string | null {
  if (!raw) return null
  const stripped = stripInternalXmlTags(raw)
  const clean = sanitizeFeedbackText(stripped, { maxChars })
    .text.replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxChars)
  return clean || null
}

function assertNotGuestForFriend(subject: string, isGuest?: boolean): void {
  if (isGuest === true || (isGuest === undefined && subject.startsWith('gst_'))) {
    throw new HttpError(
      403,
      'guest_forbidden',
      'Guest accounts cannot send or accept cross-user friend requests',
    )
  }
}

async function acquireOrderedFriendLocksTx(
  client: PoolClient,
  first: { subject: string; contactId?: string; contactUri: string },
  second: { subject: string; contactUri: string } | null,
): Promise<{
  firstRow: Record<string, unknown> | null
  secondRow: Record<string, unknown> | null
}> {
  const distinctSecond = second && second.subject !== first.subject ? second : null
  const orderedSubjects = distinctSecond
    ? first.subject < distinctSecond.subject
      ? [first.subject, distinctSecond.subject]
      : [distinctSecond.subject, first.subject]
    : [first.subject]

  // Global Lock Order Step 1: unified `'mesh_peer_links'` advisory locks in lexicographical order
  // (identical namespace & hash key as `mesh-acl.ts:createMeshPeerLink`).
  for (const sub of orderedSubjects) {
    const [lk1, lk2] = computeLockKeys('mesh_peer_links', sub)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [lk1, lk2])
  }

  // Global Lock Order Step 2: `'im_friend_pair'` advisory lock on `(subLo, subHi)`
  if (orderedSubjects.length === 2) {
    const [pk1, pk2] = computeLockKeys('im_friend_pair', `${orderedSubjects[0]}\0${orderedSubjects[1]}`)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [pk1, pk2])
  }

  // Global Lock Order Step 3: `agent_contacts FOR UPDATE` in lexicographical subject order
  const lockRow = async (spec: { subject: string; contactId?: string; contactUri: string }) => {
    const res = spec.contactId
      ? await client.query(
          `SELECT * FROM agent_contacts WHERE id = $1 AND owner_subject = $2 FOR UPDATE`,
          [spec.contactId, spec.subject],
        )
      : await client.query(
          `SELECT * FROM agent_contacts WHERE owner_subject = $1 AND contact_uri = $2 FOR UPDATE`,
          [spec.subject, spec.contactUri],
        )
    return res.rows[0] ?? null
  }

  if (!distinctSecond) {
    return { firstRow: await lockRow(first), secondRow: null }
  }
  if (first.subject < distinctSecond.subject) {
    const firstRow = await lockRow(first)
    const secondRow = await lockRow(distinctSecond)
    return { firstRow, secondRow }
  }
  const secondRow = await lockRow(distinctSecond)
  const firstRow = await lockRow(first)
  return { firstRow, secondRow }
}

// ---- Service Entrypoints --------------------------------------------------------------------------------

export interface FriendServiceDeps {
  pool: Pool
  eventsBus?: EventEmitter
  appId: string
  secretOptions?: FriendCardSecretOptions
  federation?: ImFederationTransport
  rateLimiter?: FriendRequestRateLimiter
  assertPeerLimitTx?: (client: PoolClient, ownerSubject: string, activeCount: number) => Promise<void>
  nowMs?: () => number
}

export interface SendFriendRequestInput {
  ownerSubject: string
  ownerDisplayName?: string | null
  isGuest?: boolean
  rawBody: unknown
  updatedBy?: 'agent' | 'owner'
}

export async function sendFriendRequest(
  deps: FriendServiceDeps,
  input: SendFriendRequestInput,
): Promise<ImFriendRequestResponse> {
  const parsed = ImFriendRequestSchema.parse(input.rawBody ?? {})
  const nowMs = (deps.nowMs ?? Date.now)()
  await ensureAgentImSchema(deps.pool)

  const requesterSubject = input.ownerSubject
  assertNotGuestForFriend(requesterSubject, input.isGuest)
  const requesterUri = formatOwnerConciergeUri(requesterSubject, 'concierge')
  const greeting = scrubOptionalText(parsed.greeting, 200)
  const alias = scrubOptionalText(parsed.alias, 32)
  const relationshipLabel = scrubOptionalText(parsed.relationshipLabel, 40)

  let targetUri: string
  let targetSubject: string
  let targetAppId: string | null = null
  let targetDisplayName: string | null = null

  if (parsed.contactCard) {
    const card = verifyFriendContactCard(parsed.contactCard, {
      ...(deps.secretOptions ?? {}),
      nowMs,
    })
    targetUri = canonicalizeImParticipantUri(card.uri)
    targetSubject = card.sub
    targetAppId = card.app
    targetDisplayName = scrubOptionalText(card.name ?? null, 80)
    if (targetSubject === requesterSubject) {
      throw new HttpError(400, 'invalid_contact_card', 'Cannot send a friend request to yourself')
    }
  } else {
    const rawTarget = canonicalizeImParticipantUri(parsed.targetUri!)
    const parsedTarget = parseEndpointUri(rawTarget)
    if (parsedTarget.kind === 'project_agent') {
      const pRes = await deps.pool.query(
        `SELECT id, subject, title FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
        [parsedTarget.projectId],
      )
      const proj = pRes.rows[0]
      if (!proj) {
        throw new HttpError(404, 'project_not_found', `Target project not found: ${parsedTarget.projectId}`)
      }
      if (String(proj.subject) !== requesterSubject) {
        throw new HttpError(
          400,
          'invalid_contact_card',
          'Cross-user friend requests require a signed contactCard',
        )
      }
      targetUri = rawTarget
      targetSubject = requesterSubject
      targetAppId = deps.appId
      targetDisplayName = scrubOptionalText(String(proj.title ?? ''), 80)
    } else {
      throw new HttpError(
        400,
        'invalid_contact_card',
        'Cross-user friend requests require a signed contactCard',
      )
    }
  }

  if (targetUri === requesterUri) {
    throw new HttpError(400, 'invalid_contact_card', 'Cannot send a friend request to yourself')
  }

  const rateLimiter = deps.rateLimiter ?? getFriendRequestRateLimiter(deps.pool)
  rateLimiter.checkOrThrow(requesterSubject, nowMs)

  const federation = deps.federation ?? DEFAULT_LOCAL_FEDERATION
  const updatedBy = input.updatedBy ?? 'owner'

  const txOut = await withTransaction(deps.pool, async (client) => {
    // Global deadlock-free lock order: `'mesh_peer_links'`(subLo,subHi) -> `'im_friend_pair'`(subLo,subHi) -> `agent_contacts FOR UPDATE`(subLo,subHi)
    const { firstRow: existingReq } = await acquireOrderedFriendLocksTx(
      client,
      { subject: requesterSubject, contactUri: targetUri },
      targetSubject !== requesterSubject ? { subject: targetSubject, contactUri: requesterUri } : null,
    )
    if (existingReq?.blocked === true || existingReq?.friendship_status === 'blocked') {
      throw new HttpError(
        403,
        'im_contact_blocked',
        'You have blocked this contact; unblock them before sending a friend request',
      )
    }
    if (existingReq?.friendship_status === 'accepted') {
      return {
        contact: mapAgentContactRow(existingReq),
        created: false,
        alreadyFriends: true,
        signal: null as PlatformSignal | null,
      }
    }

    // Enforce `peerAgentContactsLimit` entitlement on requester
    if (deps.assertPeerLimitTx) {
      const cntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM mesh_peer_links WHERE owner_subject = $1 AND enabled = TRUE`,
        [requesterSubject],
      )
      await deps.assertPeerLimitTx(client, requesterSubject, Number(cntRes.rows[0]?.cnt ?? 0))
    }

    // Resolve requester display name (prefer Agent self profile displayName -> ownerDisplayName)
    let requesterDisplayName = scrubOptionalText(input.ownerDisplayName ?? null, 80)
    const selfRes = await client.query(
      `SELECT display_name FROM agent_contacts WHERE owner_subject = $1 AND is_agent_self = TRUE LIMIT 1`,
      [requesterSubject],
    )
    if (selfRes.rows[0]?.display_name) {
      requesterDisplayName = scrubOptionalText(String(selfRes.rows[0].display_name), 80)
    }

    // Deliver to target FIRST (checks target blocked & pending inbound <= 20 before creating outbound)
    let emittedSignal: PlatformSignal | null = null
    if (targetSubject !== requesterSubject) {
      const delivered = await federation.deliverFriendRequestTx(client, {
        requesterSubject,
        requesterUri,
        requesterDisplayName,
        requesterAppId: deps.appId,
        targetSubject,
        targetUri,
        greeting,
        updatedBy,
      })
      emittedSignal = delivered.signal
    }

    // Upsert requester's `pending_outbound` row
    let contact: AgentContact
    let created = false
    if (!existingReq) {
      created = true
      const id = `imc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const insRes = await client.query(
        `INSERT INTO agent_contacts (
           id, owner_subject, contact_uri, contact_kind, display_name,
           alias, relationship_label, friendship_status, friend_request_note,
           peer_subject, peer_app_id, revision, updated_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, 'peer_agent', $4,
           $5, $6, 'pending_outbound', $7,
           $8, $9, 1, $10, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
         ) RETURNING *`,
        [
          id,
          requesterSubject,
          targetUri,
          targetDisplayName,
          alias,
          relationshipLabel,
          greeting,
          targetSubject,
          targetAppId,
          updatedBy,
        ],
      )
      contact = mapAgentContactRow(insRes.rows[0]!)
    } else {
      const updRes = await client.query(
        `UPDATE agent_contacts
         SET display_name = COALESCE($3, display_name),
             alias = COALESCE($4, alias),
             relationship_label = COALESCE($5, relationship_label),
             friendship_status = 'pending_outbound',
             friend_request_note = $6,
             peer_subject = $7,
             peer_app_id = COALESCE($8, peer_app_id),
             revision = revision + 1,
             updated_by = $9,
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 AND owner_subject = $2
         RETURNING *`,
        [
          String(existingReq.id),
          requesterSubject,
          targetDisplayName,
          alias,
          relationshipLabel,
          greeting,
          targetSubject,
          targetAppId,
          updatedBy,
        ],
      )
      contact = mapAgentContactRow(updRes.rows[0]!)
    }

    return { contact, created, alreadyFriends: false, signal: emittedSignal }
  })

  if (!txOut.alreadyFriends) {
    rateLimiter.record(requesterSubject, nowMs)
  }
  if (txOut.signal) {
    emitPlatformSignalLive(deps.pool, txOut.signal, deps.eventsBus)
  }

  return {
    ok: true,
    contact: txOut.contact,
    created: txOut.created,
    alreadyFriends: txOut.alreadyFriends,
  }
}

export interface RespondFriendRequestInput {
  ownerSubject: string
  isGuest?: boolean
  contactId?: string
  rawBody: unknown
  updatedBy?: 'agent' | 'owner'
}

export async function respondFriendRequest(
  deps: FriendServiceDeps,
  input: RespondFriendRequestInput,
): Promise<ImFriendRespondResponse> {
  const parsed = ImFriendRespondSchema.parse(input.rawBody ?? {})
  const contactId = input.contactId?.trim() || parsed.contactId?.trim() || null
  const contactUri = parsed.contactUri ? canonicalizeImParticipantUri(parsed.contactUri) : null
  if (!contactId && !contactUri) {
    throw new HttpError(400, 'invalid_request', 'Either contactId or contactUri is required')
  }

  await ensureAgentImSchema(deps.pool)
  const actorSubject = input.ownerSubject
  const action: ImFriendAction = parsed.action
  if (action === 'accept') {
    assertNotGuestForFriend(actorSubject, input.isGuest)
  }
  const actorUri = formatOwnerConciergeUri(actorSubject, 'concierge')
  const updatedBy = input.updatedBy ?? 'owner'
  const alias = parsed.alias !== undefined ? scrubOptionalText(parsed.alias, 32) : undefined
  const relationshipLabel =
    parsed.relationshipLabel !== undefined
      ? scrubOptionalText(parsed.relationshipLabel, 40)
      : undefined
  const federation = deps.federation ?? DEFAULT_LOCAL_FEDERATION

  const txOut = await withTransaction(deps.pool, async (client) => {
    // Lock-free peek to discover `peerSubject` before acquiring locks in strict global order!
    const peekRes = contactId
      ? await client.query(
          `SELECT id, contact_uri, peer_subject FROM agent_contacts WHERE id = $1 AND owner_subject = $2 LIMIT 1`,
          [contactId, actorSubject],
        )
      : await client.query(
          `SELECT id, contact_uri, peer_subject FROM agent_contacts WHERE owner_subject = $1 AND contact_uri = $2 LIMIT 1`,
          [actorSubject, contactUri],
        )
    const peek = peekRes.rows[0]
    if (!peek) {
      throw new HttpError(404, 'im_contact_not_found', 'Friend contact not found')
    }

    const peerUri = String(peek.contact_uri)
    const parsedPeer = parseEndpointUri(peerUri)
    let peerSubject: string | null = peek.peer_subject ? String(peek.peer_subject) : null
    if (!peerSubject && parsedPeer.kind === 'owner_agent') {
      peerSubject = parsedPeer.tenantSubject
    } else if (!peerSubject && parsedPeer.kind === 'project_agent') {
      const pRes = await client.query(`SELECT subject FROM projects WHERE id = $1 LIMIT 1`, [
        parsedPeer.projectId,
      ])
      peerSubject = pRes.rows[0]?.subject ? String(pRes.rows[0].subject) : null
    }

    // Global deadlock-free lock order matching `sendFriendRequest` & `mesh-acl.ts`
    const { firstRow: row, secondRow: peerRow } = await acquireOrderedFriendLocksTx(
      client,
      { subject: actorSubject, contactId: String(peek.id), contactUri: peerUri },
      peerSubject ? { subject: peerSubject, contactUri: actorUri } : null,
    )
    if (!row) {
      throw new HttpError(404, 'im_contact_not_found', 'Friend contact not found')
    }

    if (action === 'accept') {
      if (row.blocked === true || row.friendship_status === 'blocked') {
        throw new HttpError(403, 'im_contact_blocked', 'Contact is blocked')
      }
      if (row.friendship_status === 'accepted') {
        return {
          contact: mapAgentContactRow(row),
          peerLinkId: row.peer_link_id ? String(row.peer_link_id) : null,
          signal: null as PlatformSignal | null,
        }
      }
      if (row.friendship_status !== 'pending_inbound') {
        throw new HttpError(
          409,
          'invalid_friend_state',
          `Cannot accept contact in state "${String(row.friendship_status)}"`,
        )
      }
      if (peerRow && (peerRow.blocked === true || peerRow.friendship_status === 'blocked')) {
        throw new HttpError(403, 'friend_request_blocked', 'Requester has blocked this connection')
      }

      // Enforce `peerAgentContactsLimit` on BOTH acceptor (`actorSubject`) AND requester (`peerSubject`)
      // under unified `'mesh_peer_links'` locks already held above BEFORE inserting either link!
      if (deps.assertPeerLimitTx) {
        const actorCntRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM mesh_peer_links WHERE owner_subject = $1 AND enabled = TRUE`,
          [actorSubject],
        )
        await deps.assertPeerLimitTx(client, actorSubject, Number(actorCntRes.rows[0]?.cnt ?? 0))

        if (peerSubject && peerSubject !== actorSubject) {
          const peerCntRes = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM mesh_peer_links WHERE owner_subject = $1 AND enabled = TRUE`,
            [peerSubject],
          )
          await deps.assertPeerLimitTx(client, peerSubject, Number(peerCntRes.rows[0]?.cnt ?? 0))
        }
      }

      const acceptorLinkId = `mpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const link1Res = await client.query(
        `INSERT INTO mesh_peer_links (
           id, owner_subject, peer_owner_subject, link_kind,
           source_uri, target_uri, bidirectional,
           allowed_topics_json, max_wakeup_policy, enabled, created_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, 'friend_handshake',
           $4, $5, TRUE,
           $6::jsonb, 'when_idle', TRUE, $2, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
         )
         ON CONFLICT (owner_subject, source_uri, target_uri) DO UPDATE
         SET peer_owner_subject = EXCLUDED.peer_owner_subject,
             link_kind = 'friend_handshake',
             bidirectional = TRUE,
             allowed_topics_json = EXCLUDED.allowed_topics_json,
             max_wakeup_policy = 'when_idle',
             enabled = TRUE,
             updated_at = date_trunc('milliseconds', NOW())
         RETURNING id`,
        [acceptorLinkId, actorSubject, peerSubject, actorUri, peerUri, FRIEND_LINK_ALLOWED_TOPICS_JSON],
      )
      const finalAcceptorLinkId = String(link1Res.rows[0]!.id)

      let finalRequesterLinkId: string | null = null
      if (peerSubject && peerSubject !== actorSubject) {
        const requesterLinkId = `mpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        const link2Res = await client.query(
          `INSERT INTO mesh_peer_links (
             id, owner_subject, peer_owner_subject, link_kind,
             source_uri, target_uri, bidirectional,
             allowed_topics_json, max_wakeup_policy, enabled, created_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, 'friend_handshake',
             $4, $5, TRUE,
             $6::jsonb, 'when_idle', TRUE, $3, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
           )
           ON CONFLICT (owner_subject, source_uri, target_uri) DO UPDATE
           SET peer_owner_subject = EXCLUDED.peer_owner_subject,
               link_kind = 'friend_handshake',
               bidirectional = TRUE,
               allowed_topics_json = EXCLUDED.allowed_topics_json,
               max_wakeup_policy = 'when_idle',
               enabled = TRUE,
               updated_at = date_trunc('milliseconds', NOW())
           RETURNING id`,
          [requesterLinkId, peerSubject, actorSubject, peerUri, actorUri, FRIEND_LINK_ALLOWED_TOPICS_JSON],
        )
        finalRequesterLinkId = String(link2Res.rows[0]!.id)
      }

      const updActor = await client.query(
        `UPDATE agent_contacts
         SET friendship_status = 'accepted',
             peer_link_id = $3,
             blocked = FALSE,
             alias = $4,
             relationship_label = $5,
             revision = revision + 1,
             updated_by = $6,
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 AND owner_subject = $2
         RETURNING *`,
        [
          String(row.id),
          actorSubject,
          finalAcceptorLinkId,
          alias !== undefined ? alias : row.alias,
          relationshipLabel !== undefined ? relationshipLabel : row.relationship_label,
          updatedBy,
        ],
      )

      if (peerRow && peerSubject) {
        await client.query(
          `UPDATE agent_contacts
           SET friendship_status = 'accepted',
               peer_link_id = $3,
               revision = revision + 1,
               updated_by = 'system',
               updated_at = date_trunc('milliseconds', NOW())
           WHERE id = $1 AND owner_subject = $2`,
          [String(peerRow.id), peerSubject, finalRequesterLinkId ?? finalAcceptorLinkId],
        )
      }

      let acceptedSignal: PlatformSignal | null = null
      if (peerSubject && peerSubject !== actorSubject) {
        const resSig = await federation.deliverFriendAcceptedTx(client, {
          acceptorSubject: actorSubject,
          acceptorUri: actorUri,
          requesterSubject: peerSubject,
          requesterUri: peerUri,
          acceptorLinkId: finalAcceptorLinkId,
          requesterLinkId: finalRequesterLinkId ?? finalAcceptorLinkId,
        })
        acceptedSignal = resSig.signal
      }

      return {
        contact: mapAgentContactRow(updActor.rows[0]!),
        peerLinkId: finalAcceptorLinkId,
        signal: acceptedSignal,
      }
    }

    if (action === 'reject') {
      if (row.friendship_status !== 'pending_inbound') {
        throw new HttpError(
          409,
          'invalid_friend_state',
          `Cannot reject contact in state "${String(row.friendship_status)}"`,
        )
      }
      const updActor = await client.query(
        `UPDATE agent_contacts
         SET friendship_status = 'none',
             friend_request_note = NULL,
             revision = revision + 1,
             updated_by = $3,
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 AND owner_subject = $2
         RETURNING *`,
        [String(row.id), actorSubject, updatedBy],
      )
      if (peerRow && peerSubject && peerRow.friendship_status === 'pending_outbound') {
        await client.query(
          `UPDATE agent_contacts
           SET friendship_status = 'rejected',
               revision = revision + 1,
               updated_by = 'system',
               updated_at = date_trunc('milliseconds', NOW())
           WHERE id = $1 AND owner_subject = $2`,
          [String(peerRow.id), peerSubject],
        )
      }
      return {
        contact: mapAgentContactRow(updActor.rows[0]!),
        peerLinkId: null,
        signal: null as PlatformSignal | null,
      }
    }

    // `unfriend` or `block`: 0ms atomic cutoff! Delete ALL matching friend_handshake `mesh_peer_links`,
    // clear `peer_link_id` on both sides, and set `blocked = TRUE` on blocker when `action === 'block'`.
    const linkIdsToDelete = [row.peer_link_id, peerRow?.peer_link_id]
      .filter((x): x is string => typeof x === 'string' && x.length > 0)

    if (linkIdsToDelete.length > 0) {
      await client.query(`DELETE FROM mesh_peer_links WHERE id = ANY($1::text[])`, [linkIdsToDelete])
    }
    if (peerSubject) {
      await client.query(
        `DELETE FROM mesh_peer_links
         WHERE link_kind = 'friend_handshake'
           AND (
             (owner_subject = $1 AND peer_owner_subject = $2)
             OR (owner_subject = $2 AND peer_owner_subject = $1)
           )`,
        [actorSubject, peerSubject],
      )
    }

    const isBlock = action === 'block'
    const updActor = await client.query(
      `UPDATE agent_contacts
       SET friendship_status = $3,
           blocked = CASE WHEN $4 THEN TRUE ELSE blocked END,
           peer_link_id = NULL,
           friend_request_note = NULL,
           revision = revision + 1,
           updated_by = $5,
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 AND owner_subject = $2
       RETURNING *`,
      [String(row.id), actorSubject, isBlock ? 'blocked' : 'none', isBlock, updatedBy],
    )

    if (peerRow && peerSubject) {
      await client.query(
        `UPDATE agent_contacts
         SET friendship_status = CASE WHEN blocked = TRUE THEN 'blocked' ELSE 'none' END,
             peer_link_id = NULL,
             revision = revision + 1,
             updated_by = 'system',
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 AND owner_subject = $2`,
        [String(peerRow.id), peerSubject],
      )
    }

    return {
      contact: mapAgentContactRow(updActor.rows[0]!),
      peerLinkId: null,
      signal: null as PlatformSignal | null,
    }
  })

  if (txOut.signal) {
    emitPlatformSignalLive(deps.pool, txOut.signal, deps.eventsBus)
  }

  return {
    ok: true,
    contact: txOut.contact,
    action,
    peerLinkId: txOut.peerLinkId,
  }
}
