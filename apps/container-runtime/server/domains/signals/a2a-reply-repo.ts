// Agent <-> Platform Bidirectional Dialogue (A2A Support & Co-Evolution Channel) Repository.
//   - `ensureLinkedThreadForSignalTx`: unified transactional auto-linking (feedback, agent signals, lazy fallback)
//   - `emitPlatformSignalWithAutoLink`: POST /api/bridge/v1/signals with topic guard + project-scoped auto-link
//   - `replyToPlatformSignal`: POST /api/bridge/v1/signals/:id/reply -> platform.agent_reply
//   - `listProjectPlatformThreads` / `readProjectPlatformThread` / `replyProjectPlatformThread`
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  CANONICAL_MESH_TOPICS,
  EmitPlatformSignalRequestSchema,
  MAX_A2A_AUTO_HOPS,
  ReplyPlatformSignalRequestSchema,
  ReplyProjectPlatformThreadRequestSchema,
  type EmitPlatformSignalResponse,
  type PlatformMessageAudience,
  type PlatformSignal,
  type PlatformSignalActorRole,
  type PlatformSignalSeverity,
  type PlatformThread,
  type PlatformThreadAuthorRole,
  type PlatformThreadKind,
  type PlatformThreadMessage,
  type PlatformThreadPriority,
  type PlatformThreadStatus,
  type ProjectPlatformThreadDetailResponse,
  type ProjectPlatformThreadsListResponse,
  type ReplyPlatformSignalResponse,
  type ReplyProjectPlatformThreadResponse,
  type ThreadRichBlock,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { hydrateReleaseRefBlocks } from '../releases/releases-repo.ts'
import {
  assertAllowedSignalTopicForActor,
  type SignalCallerAuth,
  cleanOptionalId,
  emitPlatformSignalLive,
  emitPlatformSignalUpdatedLive,
  ensureSignalBusSchema,
  insertPlatformSignalTx,
  mapPlatformSignalRow,
  sanitizeSignalPayload,
} from './platform-signals-repo.ts'
import {
  buildAgentReplySignalInput,
  buildEffectiveDeliveryPolicy,
  mapPlatformThreadMessageRow,
  mapPlatformThreadRow,
  mergeThreadA2AMetadata,
  readThreadA2AState,
  sanitizeThreadRichBlocks,
  type GetPlatformThreadMessagesQuery,
  type ListPlatformThreadsQuery,
} from './platform-threads-helpers.ts'

const NO_AUTOLINK_SIGNAL_TOPICS: ReadonlySet<string> = new Set([
  'platform.agent_reply',
  'coordinator.solo_drift',
  'frontdesk.solo_drift',
  ...CANONICAL_MESH_TOPICS,
])

const mapSeverityToPriority = (severity: PlatformSignalSeverity): PlatformThreadPriority =>
  severity === 'info' ? 'low' : severity

const mapSignalActorToThreadRole = (role: PlatformSignalActorRole): PlatformThreadAuthorRole =>
  role === 'customer'
    ? 'user'
    : role === 'agent'
      ? 'project_agent'
      : role === 'operator'
        ? 'operator'
        : role === 'platform_agent'
          ? 'platform_agent'
          : 'system'

async function resolveProjectSubjectTx(
  client: PoolClient,
  projectId: string | null | undefined,
): Promise<string | null> {
  if (!projectId) return null
  const tbl = await client.query(`SELECT to_regclass('public.projects') AS tbl`)
  if (!tbl.rows[0]?.tbl) return null
  const res = await client.query(`SELECT subject FROM projects WHERE id = $1 LIMIT 1`, [projectId])
  return res.rows[0]?.subject ? String(res.rows[0].subject) : null
}

async function backfillSignalThreadIdTx(
  client: PoolClient,
  signal: PlatformSignal,
  threadId: string,
): Promise<PlatformSignal> {
  const updated = await client.query(
    `UPDATE platform_signals
     SET thread_id = $2,
         payload_json = payload_json || jsonb_build_object('threadId', $2::text),
         updated_at = date_trunc('milliseconds', NOW())
     WHERE id = $1 RETURNING *`,
    [signal.id, threadId],
  )
  return updated.rows[0] ? mapPlatformSignalRow(updated.rows[0]) : { ...signal, threadId }
}

async function insertThreadMessageTx(
  client: PoolClient,
  input: {
    id: string
    threadId: string
    authorRole: PlatformThreadAuthorRole
    authorId: string
    authorName: string | null
    audience: PlatformMessageAudience
    body: string
    richBlocks: ThreadRichBlock[]
    metadata: Record<string, unknown>
    signalId: string | null
    scrubApplied: boolean
    idempotencyKey: string | null
  },
): Promise<PlatformThreadMessage> {
  const { rows } = await client.query(
    `INSERT INTO platform_thread_messages (
       id, thread_id, author_role, author_id, author_name, audience, body,
       rich_blocks_json, metadata_json, signal_id, untrusted_telemetry, scrub_applied, idempotency_key, created_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8::jsonb, $9::jsonb, $10, TRUE, $11, $12, date_trunc('milliseconds', NOW())
     ) RETURNING *`,
    [
      input.id,
      input.threadId,
      input.authorRole,
      input.authorId,
      input.authorName,
      input.audience,
      input.body,
      JSON.stringify(input.richBlocks),
      JSON.stringify(input.metadata),
      input.signalId,
      input.scrubApplied,
      input.idempotencyKey,
    ],
  )
  return mapPlatformThreadMessageRow(rows[0]!)
}

async function transitionSourceSignalStatusTx(
  client: PoolClient,
  sourceSignal: PlatformSignal,
  targetStatus: 'acked' | 'resolved' | undefined,
  actorId: string,
): Promise<{ signal: PlatformSignal; changed: boolean }> {
  if (!targetStatus) return { signal: sourceSignal, changed: false }
  if (
    sourceSignal.status === 'resolved' ||
    (sourceSignal.status === 'acked' && targetStatus === 'acked')
  ) {
    return { signal: sourceSignal, changed: false }
  }
  const sql =
    targetStatus === 'acked'
      ? `UPDATE platform_signals
         SET status = 'acked', acked_by = $2, acked_at = date_trunc('milliseconds', NOW()),
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 RETURNING *`
      : `UPDATE platform_signals
         SET status = 'resolved',
             acked_by = COALESCE(acked_by, $2),
             acked_at = COALESCE(acked_at, date_trunc('milliseconds', NOW())),
             resolved_by = $2, resolved_at = date_trunc('milliseconds', NOW()),
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 RETURNING *`
  const { rows } = await client.query(sql, [sourceSignal.id, actorId])
  return { signal: mapPlatformSignalRow(rows[0]!), changed: true }
}

// ---- Shared Transactional Auto-Link Helper (Paths 1, 2, 3) ----------------------------------------------

export interface EnsureLinkedThreadOptions {
  signal: PlatformSignal
  kind?: PlatformThreadKind
  priority?: PlatformThreadPriority
  visibility?: 'all' | 'agent_only'
  subjectFallback?: string
  initialAuthorRole?: PlatformThreadAuthorRole
  initialAuthorId?: string
  initialAudience?: PlatformMessageAudience
  initialBody?: string
  extraMetadata?: Record<string, unknown>
  skipExistingLookup?: boolean
}

export interface EnsureLinkedThreadResult {
  threadRow: Record<string, unknown>
  thread: PlatformThread
  signal: PlatformSignal
  created: boolean
}

export async function ensureLinkedThreadForSignalTx(
  client: PoolClient,
  opts: EnsureLinkedThreadOptions,
): Promise<EnsureLinkedThreadResult> {
  const { signal } = opts
  const payloadFeedbackId =
    typeof signal.payload.feedbackId === 'string' && signal.payload.feedbackId.trim()
      ? signal.payload.feedbackId.trim()
      : null

  if (!opts.skipExistingLookup) {
    if (signal.threadId) {
      const existing = await client.query(
        `SELECT * FROM platform_threads WHERE id = $1 FOR UPDATE`,
        [signal.threadId],
      )
      if (existing.rows[0]) {
        return { threadRow: existing.rows[0], thread: mapPlatformThreadRow(existing.rows[0]), signal, created: false }
      }
    }

    const lookups: Array<[string, string]> = [['sourceSignalId', signal.id]]
    if (payloadFeedbackId) lookups.push(['feedbackId', payloadFeedbackId])

    for (const [metaKey, metaVal] of lookups) {
      const found = await client.query(
        `SELECT * FROM platform_threads
         WHERE metadata_json->>$1 = $2 AND project_id IS NOT DISTINCT FROM $3
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [metaKey, metaVal, signal.projectId],
      )
      if (found.rows[0]) {
        const updatedSignal = await backfillSignalThreadIdTx(client, signal, String(found.rows[0].id))
        return {
          threadRow: found.rows[0],
          thread: mapPlatformThreadRow(found.rows[0]),
          signal: updatedSignal,
          created: false,
        }
      }
    }
  }

  const threadId = `thr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const projectSubject = signal.subject ? null : await resolveProjectSubjectTx(client, signal.projectId)
  const resolvedSubject =
    signal.subject?.trim() ||
    projectSubject?.trim() ||
    opts.subjectFallback?.trim() ||
    signal.actorId?.trim() ||
    'agent_feedback'

  const kind: PlatformThreadKind = opts.kind ?? (signal.topic === 'user.feedback' ? 'feedback' : 'support')
  const priority: PlatformThreadPriority = opts.priority ?? mapSeverityToPriority(signal.severity)
  const visibility: 'all' | 'agent_only' = opts.visibility ?? 'agent_only'
  const safeTitle = sanitizeFeedbackText(signal.title, { maxChars: 200 }).text || '[REDACTED]'

  const threadMetadata: Record<string, unknown> = {
    ...(payloadFeedbackId ? { feedbackId: payloadFeedbackId } : {}),
    ...(opts.extraMetadata ?? {}),
    sourceSignalId: signal.id,
    sourceTopic: signal.topic,
    visibility,
    a2a: { hopCount: 0, maxAutoHops: MAX_A2A_AUTO_HOPS },
  }

  await client.query(
    `INSERT INTO platform_threads (
       id, subject, project_id, kind, status, title, priority,
       unread_by_user_count, unread_by_platform_count, last_message_seq, last_message_at,
       metadata_json, untrusted_telemetry, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, 'awaiting_platform', $5, $6,
       0, 1, 0, NULL,
       $7::jsonb, TRUE, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
     )`,
    [threadId, resolvedSubject, signal.projectId, kind, safeTitle, priority, JSON.stringify(threadMetadata)],
  )

  const seedBodyRes = sanitizeFeedbackText(opts.initialBody ?? signal.summary, {
    maxChars: 4000,
    preserveNewlines: true,
  })
  const seedMsg = await insertThreadMessageTx(client, {
    id: `tmg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    threadId,
    authorRole: opts.initialAuthorRole ?? mapSignalActorToThreadRole(signal.actorRole),
    authorId:
      cleanOptionalId(opts.initialAuthorId, 128) ??
      cleanOptionalId(signal.actorId, 128) ??
      cleanOptionalId(resolvedSubject, 128) ??
      'system',
    authorName: null,
    audience: opts.initialAudience ?? (visibility === 'agent_only' ? 'agent_only' : 'all'),
    body: seedBodyRes.text || '[REDACTED]',
    richBlocks: [],
    metadata: { sourceSignalId: signal.id },
    signalId: signal.id,
    scrubApplied: Boolean(signal.scrubApplied || seedBodyRes.scrubbed),
    idempotencyKey: `seed_sig:${signal.id}`,
  })

  const updatedThreadRes = await client.query(
    `UPDATE platform_threads
     SET last_message_seq = $2, last_message_at = $3::timestamptz, updated_at = date_trunc('milliseconds', NOW())
     WHERE id = $1 RETURNING *`,
    [threadId, seedMsg.seq, seedMsg.createdAt],
  )
  const threadRow = updatedThreadRes.rows[0]!
  const updatedSignal = await backfillSignalThreadIdTx(client, signal, threadId)
  return { threadRow, thread: mapPlatformThreadRow(threadRow), signal: updatedSignal, created: true }
}

// ---- Path 2: POST /api/bridge/v1/signals with Topic Guard & Auto-Link -----------------------------------

export async function emitPlatformSignalWithAutoLink(
  pool: Pool,
  rawBody: unknown,
  options: { eventsBus?: EventEmitter; defaultActorId?: string; callerAuth?: SignalCallerAuth } = {},
): Promise<EmitPlatformSignalResponse> {
  const parsed = EmitPlatformSignalRequestSchema.parse(rawBody)
  assertAllowedSignalTopicForActor(parsed.topic, parsed.actorRole, parsed.source, options.callerAuth)
  await ensureSignalBusSchema(pool)

  const txRes = await withTransaction(pool, async (client) => {
    const inserted = await insertPlatformSignalTx(client, {
      topic: parsed.topic,
      severity: parsed.severity,
      source: parsed.source,
      projectId: parsed.projectId ?? null,
      threadId: parsed.threadId ?? null,
      subject: parsed.subject ?? null,
      actorRole: parsed.actorRole,
      actorId: parsed.actorId ?? options.defaultActorId ?? null,
      title: parsed.title,
      summary: parsed.summary,
      payload: parsed.payload,
      idempotencyKey: parsed.idempotencyKey ?? null,
    })

    const shouldAutoLink =
      !inserted.deduplicated &&
      !inserted.signal.threadId &&
      Boolean(inserted.signal.projectId) &&
      (parsed.actorRole === 'agent' || parsed.source === 'agent_mcp') &&
      !NO_AUTOLINK_SIGNAL_TOPICS.has(parsed.topic)

    if (!shouldAutoLink) return inserted

    const linked = await ensureLinkedThreadForSignalTx(client, {
      signal: inserted.signal,
      kind: parsed.topic === 'user.feedback' ? 'feedback' : 'support',
      visibility: 'agent_only',
      initialAuthorRole: 'project_agent',
      initialAuthorId: inserted.signal.actorId ?? 'project_agent',
      initialAudience: 'agent_only',
      initialBody: inserted.signal.summary,
      subjectFallback: inserted.signal.actorId ?? 'agent_signal',
      skipExistingLookup: true,
    })
    return { signal: linked.signal, deduplicated: false }
  })

  if (!txRes.deduplicated) {
    emitPlatformSignalLive(pool, txRes.signal, options.eventsBus)
  }
  return { ok: true, signal: txRes.signal, deduplicated: txRes.deduplicated }
}

// ---- Platform Ops Reply: POST /api/bridge/v1/signals/:id/reply ------------------------------------------

export async function replyToPlatformSignal(
  pool: Pool,
  signalId: string,
  rawBody: unknown,
  options: { defaultActorId?: string; eventsBus?: EventEmitter; callerAuth?: SignalCallerAuth } = {},
): Promise<ReplyPlatformSignalResponse> {
  if (options.callerAuth === 'bridge') {
    throw new HttpError(
      403,
      'operator_forbidden',
      'BRIDGE_TOKEN callers cannot post platform operator signal replies',
    )
  }
  const parsed = ReplyPlatformSignalRequestSchema.parse(rawBody)
  await ensureSignalBusSchema(pool)

  const authorRole: 'operator' | 'platform_agent' = parsed.actorRole ?? 'platform_agent'
  const actorId =
    cleanOptionalId(parsed.actorId, 128) ??
    cleanOptionalId(options.defaultActorId, 128) ??
    'platform_ops'
  const authorNameRes = parsed.authorName
    ? sanitizeFeedbackText(parsed.authorName, { maxChars: 128 })
    : null
  const safeAuthorName = authorNameRes?.text || null

  const bodyRes = sanitizeFeedbackText(parsed.message, { maxChars: 4000, preserveNewlines: true })
  const safeBody = bodyRes.text || '[REDACTED]'
  const richBlocksRes = sanitizeThreadRichBlocks(parsed.richBlocks)
  const msgScrubbed = Boolean(
    bodyRes.scrubbed || !bodyRes.text || richBlocksRes.scrubApplied || authorNameRes?.scrubbed,
  )
  const idemKey = parsed.idempotencyKey?.trim() || null

  const txResult = await withTransaction(pool, async (client) => {
    const sigRes = await client.query(`SELECT * FROM platform_signals WHERE id = $1 FOR UPDATE`, [
      signalId,
    ])
    if (!sigRes.rows[0]) {
      throw new HttpError(404, 'signal_not_found', `Platform signal not found: ${signalId}`)
    }
    let sourceSignal = mapPlatformSignalRow(sigRes.rows[0])

    const linked = await ensureLinkedThreadForSignalTx(client, {
      signal: sourceSignal,
      kind: sourceSignal.topic === 'user.feedback' ? 'feedback' : 'support',
      visibility: 'agent_only',
    })
    const threadRow = linked.threadRow
    sourceSignal = linked.signal
    const thread = mapPlatformThreadRow(threadRow)

    if (idemKey) {
      const existingMsgRes = await client.query(
        `SELECT * FROM platform_thread_messages WHERE thread_id = $1 AND idempotency_key = $2`,
        [thread.id, idemKey],
      )
      if (existingMsgRes.rows[0]) {
        const existingMessage = mapPlatformThreadMessageRow(existingMsgRes.rows[0])
        let existingReplySig = (
          await client.query(`SELECT * FROM platform_signals WHERE idempotency_key = $1 LIMIT 1`, [
            `reply_sig:${existingMessage.id}`,
          ])
        ).rows[0]
        if (!existingReplySig && existingMessage.signalId) {
          existingReplySig = (
            await client.query(`SELECT * FROM platform_signals WHERE id = $1 LIMIT 1`, [
              existingMessage.signalId,
            ])
          ).rows[0]
        }
        if (existingReplySig) {
          return {
            sourceSignal,
            sourceSignalChanged: false,
            thread,
            message: existingMessage,
            replySignal: mapPlatformSignalRow(existingReplySig),
            deduplicated: true,
          }
        }
      }
    }

    const a2aState = readThreadA2AState(threadRow.metadata_json)
    const deliveryPolicy = buildEffectiveDeliveryPolicy(
      {
        notifyCustomer: parsed.notifyCustomer,
        expectAgentReply: parsed.expectAgentReply,
        maxAutoHops: parsed.maxAutoHops,
      },
      a2aState.hopCount,
    )

    const statusRes = await transitionSourceSignalStatusTx(client, sourceSignal, parsed.status, actorId)
    sourceSignal = statusRes.signal
    const sourceSignalChanged = statusRes.changed

    const nextThreadStatus: PlatformThreadStatus =
      parsed.threadStatus ??
      (parsed.audience === 'agent_only'
        ? (thread.status === 'awaiting_platform' ? 'open' : thread.status)
        : 'awaiting_user')

    const messageId = `tmg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const effectiveProjectId = thread.projectId ?? sourceSignal.projectId
    const { signal: replySignal } = await insertPlatformSignalTx(
      client,
      buildAgentReplySignalInput({
        severity: sourceSignal.severity,
        source: 'bridge_cli',
        projectId: effectiveProjectId,
        threadId: thread.id,
        subject: thread.subject || sourceSignal.subject,
        authorRole,
        actorId,
        authorName: safeAuthorName,
        title: sourceSignal.title,
        summary: safeBody,
        bodyCharLength: Array.from(safeBody).length,
        messageId,
        replyToSignalId: sourceSignal.id,
        audience: parsed.audience,
        threadStatus: nextThreadStatus,
        sourceSignalStatus: sourceSignal.status,
        deliveryPolicy,
        preScrubbed: msgScrubbed,
      }),
    )

    const message = await insertThreadMessageTx(client, {
      id: messageId,
      threadId: thread.id,
      authorRole,
      authorId: actorId,
      authorName: safeAuthorName,
      audience: parsed.audience,
      body: safeBody,
      richBlocks: richBlocksRes.richBlocks,
      metadata: { deliveryPolicy, replyToSignalId: sourceSignal.id },
      signalId: replySignal.id,
      scrubApplied: msgScrubbed,
      idempotencyKey: idemKey,
    })

    const userUnreadInc = parsed.audience === 'agent_only' ? 0 : 1
    const nextMeta = mergeThreadA2AMetadata(threadRow.metadata_json, {
      hopCount: a2aState.hopCount,
      maxAutoHops: deliveryPolicy.maxAutoHops,
    })
    const updatedThreadRes = await client.query(
      `UPDATE platform_threads
       SET status = $2,
           unread_by_user_count = unread_by_user_count + $3,
           unread_by_platform_count = 0,
           last_message_seq = $4,
           last_message_at = $5::timestamptz,
           metadata_json = $6::jsonb,
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 RETURNING *`,
      [thread.id, nextThreadStatus, userUnreadInc, message.seq, message.createdAt, JSON.stringify(nextMeta)],
    )

    return {
      sourceSignal,
      sourceSignalChanged,
      thread: mapPlatformThreadRow(updatedThreadRes.rows[0]!),
      message,
      replySignal,
      deduplicated: false,
    }
  })

  if (!txResult.deduplicated) {
    emitPlatformSignalLive(pool, txResult.replySignal, options.eventsBus)
    if (txResult.sourceSignalChanged) {
      emitPlatformSignalUpdatedLive(pool, txResult.sourceSignal, options.eventsBus)
    }
  }

  return { ok: true, ...txResult }
}

// ---- Project-Scoped Frontdesk Thread Endpoints ----------------------------------------------------------

export async function listProjectPlatformThreads(
  pool: Pool,
  projectId: string,
  query: ListPlatformThreadsQuery = {},
): Promise<ProjectPlatformThreadsListResponse> {
  await ensureSignalBusSchema(pool)

  const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 25)))
  const offset = Math.max(0, Math.floor(query.offset ?? 0))
  const conditions: string[] = ['project_id = $1']
  const params: unknown[] = [projectId]
  const pushParam = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  if (query.status) conditions.push(`status = ${pushParam(query.status)}`)
  if (query.kind) conditions.push(`kind = ${pushParam(query.kind)}`)

  const { rows } = await pool.query(
    `SELECT * FROM platform_threads
     WHERE ${conditions.join(' AND ')}
     ORDER BY updated_at DESC, id DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit + 1, offset],
  )
  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows

  return {
    ok: true,
    projectId,
    threads: pageRows.map(mapPlatformThreadRow),
    pagination: { limit, offset, hasMore },
    untrustedTelemetry: true,
  }
}

export async function readProjectPlatformThread(
  pool: Pool,
  projectId: string,
  threadId: string,
  query: GetPlatformThreadMessagesQuery = {},
): Promise<ProjectPlatformThreadDetailResponse> {
  await ensureSignalBusSchema(pool)

  const afterSeq = Math.max(0, Math.floor(query.afterSeq ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 100)))
  const threadRow = (await pool.query(`SELECT * FROM platform_threads WHERE id = $1`, [threadId])).rows[0]
  if (!threadRow) {
    throw new HttpError(404, 'thread_not_found', `Platform thread not found: ${threadId}`)
  }
  if (!threadRow.project_id || String(threadRow.project_id) !== projectId) {
    throw new HttpError(
      403,
      'thread_project_mismatch',
      `Thread ${threadId} does not belong to project ${projectId}`,
    )
  }

  const msgRes = await pool.query(
    `SELECT * FROM platform_thread_messages
     WHERE thread_id = $1 AND seq > $2
     ORDER BY seq ASC LIMIT $3`,
    [threadId, afterSeq, limit + 1],
  )
  const hasMore = msgRes.rows.length > limit
  const pageRows = hasMore ? msgRes.rows.slice(0, limit) : msgRes.rows
  const messages = await hydrateReleaseRefBlocks(pool, pageRows.map(mapPlatformThreadMessageRow))
  const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : afterSeq
  const a2aState = readThreadA2AState(threadRow.metadata_json)

  return {
    ok: true,
    thread: mapPlatformThreadRow(threadRow),
    messages,
    lastSeq,
    hasMore,
    ...a2aState,
    untrustedTelemetry: true,
  }
}

export async function replyProjectPlatformThread(
  pool: Pool,
  projectId: string,
  threadId: string,
  rawBody: unknown,
  options: { agentId?: string; eventsBus?: EventEmitter } = {},
): Promise<ReplyProjectPlatformThreadResponse> {
  const parsed = ReplyProjectPlatformThreadRequestSchema.parse(rawBody)
  await ensureSignalBusSchema(pool)

  const authorId = cleanOptionalId(options.agentId, 128) ?? 'project_agent'
  const bodyRes = sanitizeFeedbackText(parsed.message, { maxChars: 4000, preserveNewlines: true })
  const safeBody = bodyRes.text || '[REDACTED]'
  const evidenceRes = sanitizeSignalPayload(parsed.evidence ?? {}, 2000)
  const msgScrubbed = Boolean(bodyRes.scrubbed || !bodyRes.text || evidenceRes.scrubApplied)
  const idemKey = parsed.idempotencyKey?.trim() || null

  const txResult = await withTransaction(pool, async (client) => {
    const threadRow = (
      await client.query(`SELECT * FROM platform_threads WHERE id = $1 FOR UPDATE`, [threadId])
    ).rows[0]
    if (!threadRow) {
      throw new HttpError(404, 'thread_not_found', `Platform thread not found: ${threadId}`)
    }
    const thread = mapPlatformThreadRow(threadRow)
    if (!thread.projectId || thread.projectId !== projectId) {
      throw new HttpError(
        403,
        'thread_project_mismatch',
        `Thread ${threadId} does not belong to project ${projectId}`,
      )
    }
    if (thread.kind === 'iteration_request') {
      throw new HttpError(
        403,
        'iteration_thread_forbidden',
        'Project agents cannot reply to iteration_request threads',
      )
    }
    if (thread.status === 'archived') {
      throw new HttpError(409, 'thread_archived', 'Cannot reply to an archived thread')
    }

    const a2aState = readThreadA2AState(threadRow.metadata_json)
    if (idemKey) {
      const existingMsgRes = await client.query(
        `SELECT * FROM platform_thread_messages WHERE thread_id = $1 AND idempotency_key = $2`,
        [threadId, idemKey],
      )
      if (existingMsgRes.rows[0]) {
        const existingMessage = mapPlatformThreadMessageRow(existingMsgRes.rows[0])
        const existingSignal = existingMessage.signalId
          ? ((await client.query(`SELECT * FROM platform_signals WHERE id = $1`, [existingMessage.signalId])).rows[0] ?? null)
          : null
        return {
          thread,
          message: existingMessage,
          signal: existingSignal ? mapPlatformSignalRow(existingSignal) : null,
          ...a2aState,
          deduplicated: true,
        }
      }
    }

    if (a2aState.hopCount >= a2aState.maxAutoHops) {
      throw new HttpError(
        429,
        'a2a_hop_limit_exceeded',
        `A2A auto-reply hop limit reached (${a2aState.hopCount}/${a2aState.maxAutoHops})`,
        { hopCount: a2aState.hopCount, maxAutoHops: a2aState.maxAutoHops },
      )
    }

    const nextHopCount = a2aState.hopCount + 1
    const remainingAutoHops = Math.max(0, a2aState.maxAutoHops - nextHopCount)
    const messageId = `tmg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const hasEvidence = Object.keys(evidenceRes.payload).length > 0

    const { signal } = await insertPlatformSignalTx(client, {
      topic: 'platform.thread_message',
      severity: thread.priority,
      source: 'agent_mcp',
      projectId,
      threadId: thread.id,
      subject: thread.subject,
      actorRole: 'agent',
      actorId: authorId,
      title: `[项目Agent回复] ${thread.title}`,
      summary: safeBody,
      payload: {
        threadId: thread.id,
        threadKind: thread.kind,
        messageId,
        audience: 'agent_only',
        hopCount: nextHopCount,
        maxAutoHops: a2aState.maxAutoHops,
        ...(hasEvidence ? { evidence: evidenceRes.payload } : {}),
      },
      idempotencyKey: `tmg_sig:${messageId}`,
      preScrubbed: msgScrubbed,
    })

    const message = await insertThreadMessageTx(client, {
      id: messageId,
      threadId,
      authorRole: 'project_agent',
      authorId,
      authorName: null,
      audience: 'agent_only',
      body: safeBody,
      richBlocks: [],
      metadata: {
        hopCount: nextHopCount,
        maxAutoHops: a2aState.maxAutoHops,
        ...(hasEvidence ? { evidence: evidenceRes.payload } : {}),
      },
      signalId: signal.id,
      scrubApplied: msgScrubbed,
      idempotencyKey: idemKey,
    })

    const nextStatus: PlatformThreadStatus =
      thread.status === 'open' || thread.status === 'awaiting_user'
        ? 'awaiting_platform'
        : thread.status
    const nextMeta = mergeThreadA2AMetadata(threadRow.metadata_json, {
      hopCount: nextHopCount,
      maxAutoHops: a2aState.maxAutoHops,
    })
    const updatedThreadRes = await client.query(
      `UPDATE platform_threads
       SET status = $2,
           unread_by_platform_count = unread_by_platform_count + 1,
           last_message_seq = $3,
           last_message_at = $4::timestamptz,
           metadata_json = $5::jsonb,
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 RETURNING *`,
      [threadId, nextStatus, message.seq, message.createdAt, JSON.stringify(nextMeta)],
    )

    return {
      thread: mapPlatformThreadRow(updatedThreadRes.rows[0]!),
      message,
      signal,
      hopCount: nextHopCount,
      maxAutoHops: a2aState.maxAutoHops,
      remainingAutoHops,
      deduplicated: false,
    }
  })

  if (!txResult.deduplicated && txResult.signal) {
    emitPlatformSignalLive(pool, txResult.signal, options.eventsBus)
  }
  return { ok: true, ...txResult }
}
