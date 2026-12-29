// Bidirectional User <-> Platform Threads repository (Module #20 v2).
// Persists `platform_threads`, `platform_thread_messages` (with sanitized `richBlocks`),
// and atomic `platform_signals` rows within a single PostgreSQL transaction, then pushes
// live on `eventsBus` immediately after COMMIT.
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import {
  CreatePlatformThreadRequestSchema,
  PostPlatformThreadMessageRequestSchema,
  type CreatePlatformThreadResponse,
  type ListPlatformThreadMessagesResponse,
  type ListPlatformThreadsResponse,
  type PlatformMessageAudience,
  type PlatformSignal,
  type PlatformThreadAuthorRole,
  type PlatformThreadMessage,
  type PlatformThreadStatus,
  type PostPlatformThreadMessageResponse,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { hydrateReleaseRefBlocks } from '../releases/releases-repo.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import {
  emitPlatformSignalLive,
  ensureSignalBusSchema,
  insertPlatformSignalTx,
  mapPlatformSignalRow,
  sanitizeSignalPayload,
} from './platform-signals-repo.ts'
import {
  CUSTOMER_VISIBLE_THREAD_SQL,
  INTERNAL_IDEM_META_KEY,
  assertCustomerCanReadThread,
  buildAgentReplySignalInput,
  buildEffectiveDeliveryPolicy,
  mapPlatformThreadMessageRow,
  mapPlatformThreadRow,
  mergeThreadA2AMetadata,
  readThreadA2AState,
  sanitizeThreadRichBlocks,
  summarizeRichBlocks,
  type GetPlatformThreadMessagesQuery,
  type ListPlatformThreadsQuery,
} from './platform-threads-helpers.ts'

export {
  mapPlatformThreadMessageRow,
  mapPlatformThreadRow,
  parseGetPlatformThreadMessagesQuery,
  parseListPlatformThreadsQuery,
  sanitizeThreadRichBlocks,
  type GetPlatformThreadMessagesQuery,
  type ListPlatformThreadsQuery,
} from './platform-threads-helpers.ts'

export interface ThreadCallerContext {
  mode: 'customer' | 'bridge_admin'
  subject: string
  displayName: string | null
  isExplicitOperator: boolean
  isAdminOrBridge: boolean
  projectAccess?: ProjectAccessContext
}

function assertThreadCallerPrivilege(caller: ThreadCallerContext): boolean {
  if (caller.mode === 'bridge_admin' && !caller.isExplicitOperator) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'Explicit operator/admin authorization is required for privileged platform thread operations',
    )
  }
  return caller.isExplicitOperator === true
}

// ---- List Threads ---------------------------------------------------------------------------------------

export async function listPlatformThreads(
  pool: Pool,
  caller: ThreadCallerContext,
  query: ListPlatformThreadsQuery = {},
): Promise<ListPlatformThreadsResponse> {
  await ensureSignalBusSchema(pool)

  const isPrivileged = assertThreadCallerPrivilege(caller)
  if (!isPrivileged) {
    if (query.scope === 'all' || (query.subject && query.subject !== caller.subject)) {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Explicit operator authorization required to list threads for other subjects',
      )
    }
  }

  const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 50)))
  const offset = Math.max(0, Math.floor(query.offset ?? 0))

  const conditions: string[] = []
  const params: unknown[] = []
  const pushParam = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  let viewingPlatformInbox = false
  if (!isPrivileged) {
    conditions.push(`subject = ${pushParam(caller.subject)}`)
    conditions.push(CUSTOMER_VISIBLE_THREAD_SQL)
  } else if (query.subject) {
    conditions.push(`subject = ${pushParam(query.subject)}`)
    viewingPlatformInbox = (isPrivileged && caller.isAdminOrBridge) || query.subject !== caller.subject
  } else if (query.scope === 'all' || (isPrivileged && caller.isAdminOrBridge && query.scope !== 'mine')) {
    viewingPlatformInbox = true
  } else {
    conditions.push(`subject = ${pushParam(caller.subject)}`)
  }

  if (query.kind) conditions.push(`kind = ${pushParam(query.kind)}`)
  if (query.status) conditions.push(`status = ${pushParam(query.status)}`)
  if (query.projectId) conditions.push(`project_id = ${pushParam(query.projectId)}`)

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const unreadColumn = viewingPlatformInbox ? 'unread_by_platform_count' : 'unread_by_user_count'

  const [unreadRes, rowsRes] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(${unreadColumn}), 0)::int AS unread_total
       FROM platform_threads
       ${whereClause}`,
      params,
    ),
    pool.query(
      `SELECT *
       FROM platform_threads
       ${whereClause}
       ORDER BY updated_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit + 1, offset],
    ),
  ])

  const hasMore = rowsRes.rows.length > limit
  const pageRows = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows
  return {
    threads: pageRows.map(mapPlatformThreadRow),
    unreadTotal: Number(unreadRes.rows[0]?.unread_total ?? 0),
    pagination: { limit, offset, hasMore },
  }
}

// ---- Create Thread (Atomic Transaction + Signal Emission) -----------------------------------------------

export async function createPlatformThread(
  pool: Pool,
  options: {
    caller: ThreadCallerContext
    rawBody: unknown
    verifyProjectAccess?: (projectId: string) => Promise<void>
    eventsBus?: EventEmitter
  },
): Promise<CreatePlatformThreadResponse> {
  const { caller } = options
  const parsed = CreatePlatformThreadRequestSchema.parse(options.rawBody)
  const isPrivileged = assertThreadCallerPrivilege(caller)

  // Strict Operator Gate (CONTRACT.md §2.3)
  const requiresOperator =
    parsed.kind === 'iteration_request' ||
    parsed.kind === 'outreach' ||
    parsed.authorRole === 'operator' ||
    parsed.authorRole === 'platform_agent' ||
    parsed.authorRole === 'project_agent' ||
    parsed.authorRole === 'system'
  if (requiresOperator && !isPrivileged) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'Explicit operator or Admin/Bridge authorization is required for iteration requests, outreach, or platform/operator roles',
    )
  }
  if (!isPrivileged && parsed.subject && parsed.subject !== caller.subject) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'Cannot create a thread on behalf of another customer subject',
    )
  }

  if (parsed.projectId && !isPrivileged && options.verifyProjectAccess) {
    await options.verifyProjectAccess(parsed.projectId)
  }

  await ensureSignalBusSchema(pool)

  const threadSubject = isPrivileged ? (parsed.subject?.trim() || caller.subject) : caller.subject
  const effectiveAuthorRole: PlatformThreadAuthorRole = !isPrivileged
    ? 'user'
    : (parsed.authorRole ??
      (caller.isAdminOrBridge
        ? 'platform_agent'
        : parsed.kind === 'iteration_request' || parsed.kind === 'outreach'
          ? 'operator'
          : 'user'))

  const authorNameRes = parsed.authorName
    ? sanitizeFeedbackText(parsed.authorName, { maxChars: 128 })
    : caller.displayName
      ? sanitizeFeedbackText(caller.displayName, { maxChars: 128 })
      : null
  const safeAuthorName = authorNameRes?.text || null

  const titleRes = sanitizeFeedbackText(parsed.title, { maxChars: 200 })
  const safeTitle = titleRes.text || '[REDACTED]'
  const rawBodyText = parsed.body ?? ''
  const hasRawBody = rawBodyText.trim().length > 0
  const bodyRes = hasRawBody
    ? sanitizeFeedbackText(rawBodyText, { maxChars: 4000, preserveNewlines: true })
    : null
  const safeBody = bodyRes ? (bodyRes.text || '[REDACTED]') : ''

  const richBlocksRes = sanitizeThreadRichBlocks(parsed.richBlocks)
  const metaRes = sanitizeSignalPayload(parsed.metadata, 2000)

  const hasInitialMessage = hasRawBody || richBlocksRes.richBlocks.length > 0
  const idemKey = parsed.idempotencyKey?.trim() || null

  const txResult = await withTransaction(pool, async (client) => {
    if (idemKey) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`thr_create:${idemKey}`])
      const existingThreadRes = await client.query(
        `SELECT * FROM platform_threads WHERE metadata_json->>$1 = $2 LIMIT 1`,
        [INTERNAL_IDEM_META_KEY, idemKey],
      )
      if (existingThreadRes.rows[0]) {
        const existingThread = mapPlatformThreadRow(existingThreadRes.rows[0])
        const msgRes = await client.query(
          `SELECT * FROM platform_thread_messages WHERE thread_id = $1 ORDER BY seq ASC LIMIT 1`,
          [existingThread.id],
        )
        const existingMessage = msgRes.rows[0] ? mapPlatformThreadMessageRow(msgRes.rows[0]) : null
        let existingSignal: PlatformSignal | null = null
        if (existingMessage?.signalId) {
          const sigRes = await client.query(`SELECT * FROM platform_signals WHERE id = $1`, [
            existingMessage.signalId,
          ])
          if (sigRes.rows[0]) existingSignal = mapPlatformSignalRow(sigRes.rows[0])
        } else {
          const sigRes = await client.query(
            `SELECT * FROM platform_signals WHERE idempotency_key = $1 LIMIT 1`,
            [`thr_create:${idemKey}`],
          )
          if (sigRes.rows[0]) existingSignal = mapPlatformSignalRow(sigRes.rows[0])
        }
        return {
          thread: existingThread,
          message: existingMessage,
          signal: existingSignal,
          deduplicated: true,
        }
      }
    }

    const threadId = `thr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const messageId = hasInitialMessage ? `tmg_${randomUUID().replace(/-/g, '').slice(0, 12)}` : null

    const isIterationRequest = parsed.kind === 'iteration_request'
    const shouldEmitSignal =
      isIterationRequest ||
      effectiveAuthorRole === 'user' ||
      (effectiveAuthorRole === 'operator' && parsed.emitSignal === true) ||
      (effectiveAuthorRole === 'platform_agent' && parsed.emitSignal === true) ||
      (effectiveAuthorRole === 'system' && parsed.emitSignal === true)

    let initialStatus: PlatformThreadStatus = 'open'
    let unreadByUser = 0
    let unreadByPlatform = 0

    if (hasInitialMessage) {
      if (effectiveAuthorRole === 'user' || isIterationRequest) {
        initialStatus = isIterationRequest ? 'open' : 'awaiting_platform'
        unreadByPlatform = 1
      } else if (effectiveAuthorRole === 'operator' || effectiveAuthorRole === 'platform_agent') {
        initialStatus = 'awaiting_user'
        unreadByUser = 1
      }
    } else if (effectiveAuthorRole === 'user' || isIterationRequest) {
      unreadByPlatform = 1
    }

    const persistedMetadata: Record<string, unknown> = {
      ...metaRes.payload,
      ...(idemKey ? { [INTERNAL_IDEM_META_KEY]: idemKey } : {}),
    }

    const threadIns = await client.query(
      `INSERT INTO platform_threads (
         id, subject, project_id, kind, status, title, priority,
         unread_by_user_count, unread_by_platform_count, last_message_seq, last_message_at,
         metadata_json, untrusted_telemetry, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, 0, NULL,
         $10::jsonb, TRUE, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
       )
       RETURNING *`,
      [
        threadId,
        threadSubject,
        parsed.projectId ?? null,
        parsed.kind,
        initialStatus,
        safeTitle,
        parsed.priority,
        unreadByUser,
        unreadByPlatform,
        JSON.stringify(persistedMetadata),
      ],
    )
    let threadRow = threadIns.rows[0]!

    let emittedSignal: PlatformSignal | null = null
    if (shouldEmitSignal) {
      const topic = isIterationRequest ? 'owner.iteration_request' : 'platform.thread_message'
      const source = isIterationRequest
        ? 'owner_ui'
        : effectiveAuthorRole === 'user'
          ? 'thread_ui'
          : effectiveAuthorRole === 'operator'
            ? 'owner_ui'
            : 'agent_mcp'
      const signalActorRole =
        effectiveAuthorRole === 'user'
          ? 'customer'
          : effectiveAuthorRole === 'operator'
            ? 'operator'
            : effectiveAuthorRole === 'platform_agent'
              ? 'platform_agent'
              : 'system'
      const signalTitle = isIterationRequest
        ? `[迭代需求] ${safeTitle}`
        : `[对话发起] ${safeTitle}`
      const signalSummary =
        safeBody || summarizeRichBlocks(richBlocksRes.richBlocks) || safeTitle

      const sigRes = await insertPlatformSignalTx(client, {
        topic,
        severity: parsed.priority,
        source,
        projectId: parsed.projectId ?? null,
        threadId,
        subject: threadSubject,
        actorRole: signalActorRole,
        actorId: caller.subject,
        title: signalTitle,
        summary: signalSummary,
        payload: {
          threadId,
          threadKind: parsed.kind,
          ...(messageId ? { messageId } : {}),
          richBlockTypes: richBlocksRes.richBlocks.map((b) => b.type),
          metadata: metaRes.payload,
        },
        idempotencyKey: idemKey ? `thr_create:${idemKey}` : `thr_sig:${threadId}`,
        preScrubbed: Boolean(
          titleRes.scrubbed ||
            bodyRes?.scrubbed ||
            richBlocksRes.scrubApplied ||
            metaRes.scrubApplied,
        ),
      })
      emittedSignal = sigRes.signal
    }

    let message: PlatformThreadMessage | null = null
    if (hasInitialMessage && messageId) {
      const msgScrubbed = Boolean(
        bodyRes?.scrubbed ||
          (hasRawBody && !bodyRes?.text) ||
          richBlocksRes.scrubApplied ||
          authorNameRes?.scrubbed,
      )
      const msgIns = await client.query(
        `INSERT INTO platform_thread_messages (
           id, thread_id, author_role, author_id, author_name, body,
           rich_blocks_json, signal_id, untrusted_telemetry, scrub_applied, idempotency_key, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::jsonb, $8, TRUE, $9, $10, date_trunc('milliseconds', NOW())
         )
         RETURNING *`,
        [
          messageId,
          threadId,
          effectiveAuthorRole,
          caller.subject,
          safeAuthorName,
          safeBody,
          JSON.stringify(richBlocksRes.richBlocks),
          emittedSignal?.id ?? null,
          msgScrubbed,
          idemKey ? `create:${idemKey}` : null,
        ],
      )
      message = mapPlatformThreadMessageRow(msgIns.rows[0]!)

      const updatedThreadRes = await client.query(
        `UPDATE platform_threads
         SET last_message_seq = $2,
             last_message_at = $3::timestamptz,
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1
         RETURNING *`,
        [threadId, message.seq, message.createdAt],
      )
      threadRow = updatedThreadRes.rows[0]!
    }

    return {
      thread: mapPlatformThreadRow(threadRow),
      message,
      signal: emittedSignal,
      deduplicated: false,
    }
  })

  if (txResult.signal && !txResult.deduplicated) {
    emitPlatformSignalLive(pool, txResult.signal, options.eventsBus)
  }
  return { ok: true, ...txResult }
}

// ---- Get Thread Messages --------------------------------------------------------------------------------

export async function getPlatformThreadMessages(
  pool: Pool,
  caller: ThreadCallerContext,
  threadId: string,
  query: GetPlatformThreadMessagesQuery = {},
): Promise<ListPlatformThreadMessagesResponse> {
  await ensureSignalBusSchema(pool)

  const afterSeq = Math.max(0, Math.floor(query.afterSeq ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 100)))

  const threadRes = await pool.query(`SELECT * FROM platform_threads WHERE id = $1`, [threadId])
  let threadRow = threadRes.rows[0]
  if (!threadRow) {
    throw new HttpError(404, 'thread_not_found', `Platform thread not found: ${threadId}`)
  }

  const threadSubject = String(threadRow.subject)
  const isPrivileged = assertThreadCallerPrivilege(caller)
  if (!isPrivileged) {
    await assertCustomerCanReadThread(pool, threadRow, caller.subject)
  }

  if (query.markRead) {
    let updateSql: string
    if ((isPrivileged && caller.isAdminOrBridge) || (caller.isExplicitOperator && caller.subject !== threadSubject)) {
      updateSql = `UPDATE platform_threads
                   SET unread_by_platform_count = 0, updated_at = date_trunc('milliseconds', NOW())
                   WHERE id = $1 RETURNING *`
    } else if (caller.isExplicitOperator && caller.subject === threadSubject) {
      updateSql = `UPDATE platform_threads
                   SET unread_by_user_count = 0, unread_by_platform_count = 0, updated_at = date_trunc('milliseconds', NOW())
                   WHERE id = $1 RETURNING *`
    } else {
      updateSql = `UPDATE platform_threads
                   SET unread_by_user_count = 0, updated_at = date_trunc('milliseconds', NOW())
                   WHERE id = $1 RETURNING *`
    }
    const updatedRes = await pool.query(updateSql, [threadId])
    if (updatedRes.rows[0]) threadRow = updatedRes.rows[0]
  }

  const msgRes = await pool.query(
    `SELECT *
     FROM platform_thread_messages
     WHERE thread_id = $1 AND seq > $2 ${isPrivileged ? '' : "AND audience <> 'agent_only'"}
     ORDER BY seq ASC
     LIMIT $3`,
    [threadId, afterSeq, limit + 1],
  )

  const hasMore = msgRes.rows.length > limit
  const pageRows = hasMore ? msgRes.rows.slice(0, limit) : msgRes.rows
  const rawMessages = pageRows.map(mapPlatformThreadMessageRow)
  const messages = await hydrateReleaseRefBlocks(pool, rawMessages)
  const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : afterSeq

  return {
    thread: mapPlatformThreadRow(threadRow),
    messages,
    lastSeq,
    hasMore,
  }
}

// ---- Append Thread Message (Atomic Transaction + Anti-Self-Loop Signal Emission) ------------------------

export async function postPlatformThreadMessage(
  pool: Pool,
  options: {
    caller: ThreadCallerContext
    threadId: string
    rawBody: unknown
    eventsBus?: EventEmitter
  },
): Promise<PostPlatformThreadMessageResponse> {
  const { caller, threadId } = options
  const parsed = PostPlatformThreadMessageRequestSchema.parse(options.rawBody)
  const isPrivileged = assertThreadCallerPrivilege(caller)

  // Strict RBAC guard for non-operator customers (CONTRACT.md §2.1 & §4)
  if (!isPrivileged) {
    if (
      parsed.requestIteration === true ||
      parsed.notifyProjectAgent === true ||
      parsed.audience === 'agent_only' ||
      parsed.deliveryPolicy !== undefined ||
      parsed.authorRole === 'operator' ||
      parsed.authorRole === 'platform_agent' ||
      parsed.authorRole === 'project_agent' ||
      parsed.authorRole === 'system'
    ) {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Explicit operator or Admin/Bridge authorization is required for operator/platform replies, agent_only audience, project-agent notifications, or iteration requests',
      )
    }
  }

  await ensureSignalBusSchema(pool)

  const effectiveAuthorRole: PlatformThreadAuthorRole = !isPrivileged
    ? 'user'
    : (parsed.authorRole ?? (caller.isAdminOrBridge ? 'platform_agent' : 'operator'))
  const effectiveAudience: PlatformMessageAudience = !isPrivileged
    ? (parsed.audience === 'user_visible' ? 'user_visible' : 'all')
    : (parsed.audience ?? 'all')

  const authorNameRes = parsed.authorName
    ? sanitizeFeedbackText(parsed.authorName, { maxChars: 128 })
    : caller.displayName
      ? sanitizeFeedbackText(caller.displayName, { maxChars: 128 })
      : null
  const safeAuthorName = authorNameRes?.text || null

  const hasRawBody = parsed.body.trim().length > 0
  const bodyRes = hasRawBody
    ? sanitizeFeedbackText(parsed.body, { maxChars: 4000, preserveNewlines: true })
    : null
  const safeBody = bodyRes ? (bodyRes.text || '[REDACTED]') : ''
  const richBlocksRes = sanitizeThreadRichBlocks(parsed.richBlocks)
  const msgScrubbed = Boolean(
    bodyRes?.scrubbed ||
      (hasRawBody && !bodyRes?.text) ||
      richBlocksRes.scrubApplied ||
      authorNameRes?.scrubbed,
  )
  const idemKey = parsed.idempotencyKey?.trim() || null

  const txResult = await withTransaction(pool, async (client) => {
    const threadRes = await client.query(
      `SELECT * FROM platform_threads WHERE id = $1 FOR UPDATE`,
      [threadId],
    )
    const threadRow = threadRes.rows[0]
    if (!threadRow) {
      throw new HttpError(404, 'thread_not_found', `Platform thread not found: ${threadId}`)
    }
    const thread = mapPlatformThreadRow(threadRow)

    if (!isPrivileged) {
      await assertCustomerCanReadThread(client, threadRow, caller.subject)
    }

    if (idemKey) {
      const existingMsgRes = await client.query(
        `SELECT * FROM platform_thread_messages WHERE thread_id = $1 AND idempotency_key = $2`,
        [threadId, idemKey],
      )
      if (existingMsgRes.rows[0]) {
        const existingMessage = mapPlatformThreadMessageRow(existingMsgRes.rows[0])
        let existingSignal: PlatformSignal | null = null
        if (existingMessage.signalId) {
          const sigRes = await client.query(`SELECT * FROM platform_signals WHERE id = $1`, [
            existingMessage.signalId,
          ])
          if (sigRes.rows[0]) existingSignal = mapPlatformSignalRow(sigRes.rows[0])
        }
        return {
          thread,
          message: existingMessage,
          signal: existingSignal,
          deduplicated: true,
        }
      }
    }

    const messageId = `tmg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const isOperatorIterationRequest =
      effectiveAuthorRole === 'operator' &&
      (thread.kind === 'iteration_request' || parsed.requestIteration === true)
    const shouldNotifyProjectAgent =
      isPrivileged &&
      parsed.notifyProjectAgent === true &&
      (effectiveAuthorRole === 'operator' || effectiveAuthorRole === 'platform_agent')

    let nextStatus: PlatformThreadStatus = thread.status
    if (isPrivileged && parsed.threadStatus) {
      nextStatus = parsed.threadStatus
    } else if (effectiveAuthorRole === 'user' || isOperatorIterationRequest) {
      nextStatus = 'awaiting_platform'
    } else if (effectiveAuthorRole === 'operator' || effectiveAuthorRole === 'platform_agent') {
      nextStatus =
        effectiveAudience === 'agent_only'
          ? (thread.status === 'awaiting_platform' ? 'open' : thread.status)
          : 'awaiting_user'
    }

    const a2aState = readThreadA2AState(threadRow.metadata_json)
    let nextThreadMetaJson: Record<string, unknown> | null = null
    let messageMetadata: Record<string, unknown> = {}
    let emittedSignal: PlatformSignal | null = null

    if (shouldNotifyProjectAgent) {
      const deliveryPolicy = buildEffectiveDeliveryPolicy(
        {
          notifyCustomer: parsed.deliveryPolicy?.notifyCustomer,
          expectAgentReply: parsed.deliveryPolicy?.expectAgentReply,
          maxAutoHops: parsed.deliveryPolicy?.maxAutoHops ?? a2aState.maxAutoHops,
        },
        a2aState.hopCount,
      )
      messageMetadata = { deliveryPolicy }
      nextThreadMetaJson = mergeThreadA2AMetadata(threadRow.metadata_json, {
        hopCount: a2aState.hopCount,
        maxAutoHops: deliveryPolicy.maxAutoHops,
      })
      const signalSummary =
        safeBody || summarizeRichBlocks(richBlocksRes.richBlocks) || thread.title
      const sigRes = await insertPlatformSignalTx(
        client,
        buildAgentReplySignalInput({
          severity: thread.priority,
          source: caller.isAdminOrBridge ? 'bridge_cli' : 'owner_ui',
          projectId: thread.projectId,
          threadId: thread.id,
          subject: thread.subject,
          authorRole: effectiveAuthorRole === 'operator' ? 'operator' : 'platform_agent',
          actorId: caller.subject,
          authorName: safeAuthorName,
          title: thread.title,
          summary: signalSummary,
          bodyCharLength: Array.from(safeBody).length,
          messageId,
          replyToSignalId: null,
          audience: effectiveAudience,
          threadStatus: nextStatus,
          sourceSignalStatus: null,
          deliveryPolicy,
          preScrubbed: msgScrubbed,
        }),
      )
      emittedSignal = sigRes.signal
    } else if (
      effectiveAuthorRole === 'user' ||
      isOperatorIterationRequest ||
      parsed.emitSignal === true
    ) {
      const topic = isOperatorIterationRequest
        ? 'owner.iteration_request'
        : 'platform.thread_message'
      const source =
        effectiveAuthorRole === 'user'
          ? 'thread_ui'
          : effectiveAuthorRole === 'operator'
            ? 'owner_ui'
            : 'agent_mcp'
      const signalActorRole =
        effectiveAuthorRole === 'user'
          ? 'customer'
          : effectiveAuthorRole === 'operator'
            ? 'operator'
            : effectiveAuthorRole === 'platform_agent'
              ? 'platform_agent'
              : 'system'
      const signalTitle = isOperatorIterationRequest
        ? `[迭代需求] ${thread.title}`
        : `[对话回复] ${thread.title}`
      const signalSummary =
        safeBody || summarizeRichBlocks(richBlocksRes.richBlocks) || thread.title

      const sigRes = await insertPlatformSignalTx(client, {
        topic,
        severity: thread.priority,
        source,
        projectId: thread.projectId,
        threadId: thread.id,
        subject: thread.subject,
        actorRole: signalActorRole,
        actorId: caller.subject,
        title: signalTitle,
        summary: signalSummary,
        payload: {
          threadId: thread.id,
          threadKind: thread.kind,
          messageId,
          richBlockTypes: richBlocksRes.richBlocks.map((b) => b.type),
          ...(parsed.requestIteration ? { requestIteration: true } : {}),
        },
        idempotencyKey: `tmg_sig:${messageId}`,
        preScrubbed: msgScrubbed,
      })
      emittedSignal = sigRes.signal
    }

    const msgIns = await client.query(
      `INSERT INTO platform_thread_messages (
         id, thread_id, author_role, author_id, author_name, audience, body,
         rich_blocks_json, metadata_json, signal_id, untrusted_telemetry, scrub_applied, idempotency_key, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8::jsonb, $9::jsonb, $10, TRUE, $11, $12, date_trunc('milliseconds', NOW())
       )
       RETURNING *`,
      [
        messageId,
        threadId,
        effectiveAuthorRole,
        caller.subject,
        safeAuthorName,
        effectiveAudience,
        safeBody,
        JSON.stringify(richBlocksRes.richBlocks),
        JSON.stringify(messageMetadata),
        emittedSignal?.id ?? null,
        msgScrubbed,
        idemKey,
      ],
    )
    const message = mapPlatformThreadMessageRow(msgIns.rows[0]!)

    const userUnreadInc =
      effectiveAudience === 'agent_only'
        ? 0
        : effectiveAuthorRole === 'operator' && !isOperatorIterationRequest
          ? 1
          : effectiveAuthorRole === 'platform_agent'
            ? 1
            : 0
    const platformUnreadInc =
      effectiveAuthorRole === 'user' || isOperatorIterationRequest ? 1 : 0

    const updatedThreadRes = await client.query(
      `UPDATE platform_threads
       SET status = $2,
           unread_by_user_count = unread_by_user_count + $3,
           unread_by_platform_count = unread_by_platform_count + $4,
           last_message_seq = $5,
           last_message_at = $6::timestamptz,
           metadata_json = COALESCE($7::jsonb, metadata_json),
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1
       RETURNING *`,
      [
        threadId,
        nextStatus,
        userUnreadInc,
        platformUnreadInc,
        message.seq,
        message.createdAt,
        nextThreadMetaJson ? JSON.stringify(nextThreadMetaJson) : null,
      ],
    )

    return {
      thread: mapPlatformThreadRow(updatedThreadRes.rows[0]!),
      message,
      signal: emittedSignal,
      deduplicated: false,
    }
  })

  if (txResult.signal && !txResult.deduplicated) {
    emitPlatformSignalLive(pool, txResult.signal, options.eventsBus)
  }
  return { ok: true, ...txResult }
}
