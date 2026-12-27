// Cross-Vertical-Site Federation Transport Seam (`ImFederationTransport` / `LocalPgImFederation`)
// & Bounded Per-Pool Outbound Friend-Request Rate Limiter (`10/hr/subject`).
// Extracted from `im-friend-service.ts` so every server module stays strictly <= 800 lines.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  computeDmConversationId,
  type PlatformSignal,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { resolveOwnerConciergeAnchorProjectTx } from '../signals/mesh-friend-acl.ts'
import { mapPlatformSignalRow } from '../signals/platform-signals-repo.ts'

export const FRIEND_REQUEST_RATE_LIMIT_PER_HOUR = 10
export const FRIEND_REQUEST_PENDING_INBOUND_CAP = 20
const RATE_WINDOW_MS = 60 * 60 * 1000
const MAX_RATE_KEYS = 2_000

// ---- Bounded Per-Pool Outbound Friend Request Rate Limiter (10/hr/subject) ------------------------------

export class FriendRequestRateLimiter {
  private readonly windows = new Map<string, number[]>()

  checkOrThrow(subject: string, nowMs = Date.now(), limit = FRIEND_REQUEST_RATE_LIMIT_PER_HOUR): void {
    const cutoff = nowMs - RATE_WINDOW_MS
    if (this.windows.size >= MAX_RATE_KEYS && !this.windows.has(subject)) {
      for (const [k, arr] of this.windows.entries()) {
        if (arr.length === 0 || arr[arr.length - 1]! <= cutoff) this.windows.delete(k)
      }
      while (this.windows.size >= MAX_RATE_KEYS) {
        const oldest = this.windows.keys().next().value
        if (oldest === undefined) break
        this.windows.delete(oldest)
      }
    }
    const recent = (this.windows.get(subject) ?? []).filter((ts) => ts > cutoff)
    if (recent.length >= limit) {
      const oldest = recent[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - nowMs) / 1000))
      this.windows.set(subject, recent)
      throw new HttpError(
        429,
        'friend_request_rate_limited',
        `Friend request rate limit exceeded (${limit}/hour)`,
        { retryAfterSeconds, limit },
      )
    }
    this.windows.set(subject, recent)
  }

  record(subject: string, nowMs = Date.now()): void {
    const cutoff = nowMs - RATE_WINDOW_MS
    const recent = (this.windows.get(subject) ?? []).filter((ts) => ts > cutoff)
    recent.push(nowMs)
    this.windows.delete(subject)
    this.windows.set(subject, recent)
  }

  reset(): void {
    this.windows.clear()
  }
}

const poolFriendRateLimiters = new WeakMap<Pool, FriendRequestRateLimiter>()

export function getFriendRequestRateLimiter(pool: Pool): FriendRequestRateLimiter {
  let limiter = poolFriendRateLimiters.get(pool)
  if (!limiter) {
    limiter = new FriendRequestRateLimiter()
    poolFriendRateLimiters.set(pool, limiter)
  }
  return limiter
}

// ---- Cross-Vertical-Site Federation Transport Seam ------------------------------------------------------

export interface ImFederationRequestDeliveryInput {
  requesterSubject: string
  requesterUri: string
  requesterDisplayName: string | null
  requesterAppId: string
  targetSubject: string
  targetUri: string
  greeting: string | null
  updatedBy: 'agent' | 'owner' | 'system'
}

export interface ImFederationAcceptDeliveryInput {
  acceptorSubject: string
  acceptorUri: string
  requesterSubject: string
  requesterUri: string
  acceptorLinkId: string
  requesterLinkId: string
}

export interface ImFederationTransport {
  readonly kind: 'local_pg' | 'http_hub'
  deliverFriendRequestTx(
    client: PoolClient,
    input: ImFederationRequestDeliveryInput,
  ): Promise<{ signal: PlatformSignal }>
  deliverFriendAcceptedTx(
    client: PoolClient,
    input: ImFederationAcceptDeliveryInput,
  ): Promise<{ signal: PlatformSignal }>
}

async function insertPeerFriendSignalTx(
  client: PoolClient,
  input: {
    topic: 'agent.friend_request' | 'agent.friend_accepted'
    fromUri: string
    toUri: string
    targetSubject: string
    title: string
    summary: string
    payload: Record<string, unknown>
  },
): Promise<PlatformSignal> {
  const anchorProjectId = await resolveOwnerConciergeAnchorProjectTx(client, input.targetSubject)
  const signalId = `sig_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const deliveryId = `mdl_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const traceId = `trc_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const conversationId = computeDmConversationId(input.fromUri, input.toUri)

  const storedPayload: Record<string, unknown> = {
    ...input.payload,
    conversationId,
    mesh: {
      deliveryId,
      fromUri: input.fromUri,
      toUri: input.toUri,
      traceId,
      hopCount: 0,
      maxHops: 3,
      expectReply: false,
      wakeupPolicy: 'when_idle',
      trustLevel: 'peer_friend',
      linkSource: 'friend_handshake',
    },
  }

  const sigRes = await client.query(
    `INSERT INTO platform_signals (
       id, topic, severity, status, source, project_id, subject,
       actor_role, actor_id, title, summary, payload_json,
       untrusted_telemetry, scrub_applied,
       from_uri, to_uri, trace_id, hop_count, max_hops,
       wakeup_policy, trust_level, conversation_id, sender_uri,
       created_at, updated_at
     ) VALUES (
       $1, $2, 'medium', 'pending', 'system', $3, $4,
       'agent', $5, $6, $7, $8::jsonb,
       TRUE, FALSE,
       $5, $9, $10, 0, 3,
       'when_idle', 'peer_friend', $11, $5,
       date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
     ) RETURNING *`,
    [
      signalId,
      input.topic,
      anchorProjectId,
      input.targetSubject,
      input.fromUri,
      input.title.slice(0, 200),
      input.summary.slice(0, 1000),
      JSON.stringify(storedPayload),
      input.toUri,
      traceId,
      conversationId,
    ],
  )
  const signal = mapPlatformSignalRow(sigRes.rows[0]!)

  await client.query(
    `INSERT INTO mesh_deliveries (
       id, signal_id, signal_seq, trace_id, from_uri, to_uri,
       target_project_id, owner_subject, wakeup_policy, trust_level,
       conversation_id, sender_uri, status, attempts, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, 'when_idle', 'peer_friend',
       $9, $5, 'pending', 0, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
     )`,
    [
      deliveryId,
      signal.id,
      signal.seq,
      traceId,
      input.fromUri,
      input.toUri,
      anchorProjectId,
      input.targetSubject,
      conversationId,
    ],
  )

  return signal
}

export class LocalPgImFederation implements ImFederationTransport {
  readonly kind = 'local_pg' as const

  async deliverFriendRequestTx(
    client: PoolClient,
    input: ImFederationRequestDeliveryInput,
  ): Promise<{ signal: PlatformSignal }> {
    const existingTargetRes = await client.query(
      `SELECT * FROM agent_contacts WHERE owner_subject = $1 AND contact_uri = $2 FOR UPDATE`,
      [input.targetSubject, input.requesterUri],
    )
    const existingTarget = existingTargetRes.rows[0]
    if (existingTarget && (existingTarget.blocked === true || existingTarget.friendship_status === 'blocked')) {
      throw new HttpError(
        403,
        'friend_request_blocked',
        'Unable to send friend request to this contact',
      )
    }

    const alreadyPendingInbound = existingTarget?.friendship_status === 'pending_inbound'
    if (!alreadyPendingInbound) {
      const inboundCntRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM agent_contacts
         WHERE owner_subject = $1 AND friendship_status = 'pending_inbound' AND blocked = FALSE`,
        [input.targetSubject],
      )
      if (Number(inboundCntRes.rows[0]?.cnt ?? 0) >= FRIEND_REQUEST_PENDING_INBOUND_CAP) {
        throw new HttpError(
          429,
          'friend_request_inbox_full',
          `Recipient pending friend request inbox is full (max ${FRIEND_REQUEST_PENDING_INBOUND_CAP})`,
          { limit: FRIEND_REQUEST_PENDING_INBOUND_CAP },
        )
      }
    }

    if (!existingTarget) {
      const targetRowId = `imc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      await client.query(
        `INSERT INTO agent_contacts (
           id, owner_subject, contact_uri, contact_kind, display_name,
           friendship_status, friend_request_note, peer_subject, peer_app_id,
           revision, updated_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, 'peer_agent', $4,
           'pending_inbound', $5, $6, $7,
           1, 'system', date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
         )`,
        [
          targetRowId,
          input.targetSubject,
          input.requesterUri,
          input.requesterDisplayName,
          input.greeting,
          input.requesterSubject,
          input.requesterAppId,
        ],
      )
    } else {
      await client.query(
        `UPDATE agent_contacts
         SET display_name = COALESCE(display_name, $3),
             friendship_status = 'pending_inbound',
             friend_request_note = $4,
             peer_subject = $5,
             peer_app_id = COALESCE($6, peer_app_id),
             revision = revision + 1,
             updated_by = 'system',
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 AND owner_subject = $2`,
        [
          String(existingTarget.id),
          input.targetSubject,
          input.requesterDisplayName,
          input.greeting,
          input.requesterSubject,
          input.requesterAppId,
        ],
      )
    }

    const summary = input.greeting
      ? `${input.requesterDisplayName ?? '好友助手'}发来协作好友申请：${input.greeting}`
      : `${input.requesterDisplayName ?? '好友助手'}发来协作好友申请`

    const signal = await insertPeerFriendSignalTx(client, {
      topic: 'agent.friend_request',
      fromUri: input.requesterUri,
      toUri: input.targetUri,
      targetSubject: input.targetSubject,
      title: '新的助手好友申请',
      summary,
      payload: {
        requesterUri: input.requesterUri,
        requesterDisplayName: input.requesterDisplayName,
        requesterAppId: input.requesterAppId,
        greeting: input.greeting,
      },
    })
    return { signal }
  }

  async deliverFriendAcceptedTx(
    client: PoolClient,
    input: ImFederationAcceptDeliveryInput,
  ): Promise<{ signal: PlatformSignal }> {
    const signal = await insertPeerFriendSignalTx(client, {
      topic: 'agent.friend_accepted',
      fromUri: input.acceptorUri,
      toUri: input.requesterUri,
      targetSubject: input.requesterSubject,
      title: '助手好友申请已通过',
      summary: '对方已同意助手好友申请，跨账号协作通道已连通。',
      payload: {
        acceptorUri: input.acceptorUri,
        peerLinkId: input.requesterLinkId,
      },
    })
    return { signal }
  }
}

export const DEFAULT_LOCAL_FEDERATION = new LocalPgImFederation()
