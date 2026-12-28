// HTTP + Zero-Polling SSE routes for:
//   1. Bridge/Admin Signal Bus (`/api/bridge/v1/signals`, `/api/bridge/v1/signals/stream`, `/api/bridge/v1/signals/:id/ack`)
//   2. Bidirectional User <-> Platform Threads (`/api/container/v1/threads`, `/api/container/v1/threads/:id/messages`)
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PlatformSignal } from '@agentrouter-top/container-protocol'
import { isAuthorizedOperator } from '../auth.ts'
import {
  ackPlatformSignal,
  listPlatformSignals,
  parseSignalFilterQuery,
  type ListPlatformSignalsQuery,
} from '../domains/signals/platform-signals-repo.ts'
import {
  emitPlatformSignalWithAutoLink,
  listProjectPlatformThreads,
  readProjectPlatformThread,
  replyProjectPlatformThread,
  replyToPlatformSignal,
} from '../domains/signals/a2a-reply-repo.ts'
import {
  createPlatformThread,
  getPlatformThreadMessages,
  listPlatformThreads,
  parseGetPlatformThreadMessagesQuery,
  parseListPlatformThreadsQuery,
  postPlatformThreadMessage,
  type ThreadCallerContext,
} from '../domains/signals/platform-threads-repo.ts'
import { HttpError } from '../errors.ts'
import {
  computeIsGuest,
  decodePathParam,
  headerStr,
  parseCursor,
  readJsonBody,
  sendJson,
  type RouteContext,
  type SseCleanupFn,
  type SseCleanupOptions,
} from './helpers.ts'

const SIGNAL_ACK_RE = /^\/api\/bridge\/v1\/signals\/([^/]+)\/ack$/
const SIGNAL_REPLY_RE = /^\/api\/bridge\/v1\/signals\/([^/]+)\/reply$/
const PROJECT_THREADS_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/threads$/
const PROJECT_THREAD_DETAIL_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/threads\/([^/]+)$/
const PROJECT_THREAD_REPLY_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/threads\/([^/]+)\/reply$/
const THREAD_MESSAGES_RE = /^\/api\/container\/v1\/threads\/([^/]+)\/messages$/

function matchesSignalFilters(signal: PlatformSignal, filters: ListPlatformSignalsQuery): boolean {
  if (filters.topics && filters.topics.length > 0 && !filters.topics.includes(signal.topic)) {
    return false
  }
  if (filters.statuses && filters.statuses.length > 0 && !filters.statuses.includes(signal.status)) {
    return false
  }
  if (
    filters.severities &&
    filters.severities.length > 0 &&
    !filters.severities.includes(signal.severity)
  ) {
    return false
  }
  if (filters.projectId && signal.projectId !== filters.projectId) {
    return false
  }
  if (filters.threadId && signal.threadId !== filters.threadId) {
    return false
  }
  return true
}

function matchesSignalUpdateFilters(
  signal: PlatformSignal,
  filters: ListPlatformSignalsQuery,
): boolean {
  if (filters.topics && filters.topics.length > 0 && !filters.topics.includes(signal.topic)) {
    return false
  }
  if (
    filters.severities &&
    filters.severities.length > 0 &&
    !filters.severities.includes(signal.severity)
  ) {
    return false
  }
  if (filters.projectId && signal.projectId !== filters.projectId) {
    return false
  }
  if (filters.threadId && signal.threadId !== filters.threadId) {
    return false
  }
  return true
}

/**
 * Opens a ZERO-POLLING real-time SSE stream for `platform_signals`.
 * Performs one bounded catch-up query on connect, then pushes live via `store.eventsBus`
 * with gap-detection fallback ONLY when `signal.seq > lastObservedSeq + 1`.
 */
function openPlatformSignalsSseStream(
  ctx: RouteContext,
  initialAfterSeq: number,
  filters: ListPlatformSignalsQuery,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  res.write(': connected platform_signals\n\n')
  const buildHash = typeof ctx.getBuildHash === 'function' ? ctx.getBuildHash() : ''
  res.write(
    `event: server_hello\ndata: ${JSON.stringify({
      channel: 'platform_signals',
      buildHash,
      afterSeq: initialAfterSeq,
    })}\n\n`,
  )

  let lastSentSeq = Math.max(0, initialAfterSeq)
  let lastObservedSeq = Math.max(0, initialAfterSeq)
  let closed = false
  let draining = false
  let drainRequested = false
  let initialCatchupComplete = false

  const writeSignalFrame = (signal: PlatformSignal) => {
    if (closed) return
    if (signal.seq <= lastSentSeq) return
    lastSentSeq = signal.seq
    if (signal.seq > lastObservedSeq) lastObservedSeq = signal.seq
    try {
      res.write(`id: ${signal.seq}\nevent: platform_signal\ndata: ${JSON.stringify(signal)}\n\n`)
    } catch {
      cleanup(true)
    }
  }

  const drainCatchup = async () => {
    if (closed) return
    if (draining) {
      drainRequested = true
      return
    }
    draining = true
    try {
      while (!closed) {
        drainRequested = false
        const page = await listPlatformSignals(ctx.store.pool, {
          ...filters,
          afterSeq: lastSentSeq,
          limit: 200,
        })
        for (const sig of page.signals) {
          if (closed) break
          writeSignalFrame(sig)
        }
        if (page.lastSeq > lastSentSeq) {
          lastSentSeq = page.lastSeq
        }
        if (page.lastSeq > lastObservedSeq) {
          lastObservedSeq = page.lastSeq
        }
        if (!page.hasMore && !drainRequested) {
          break
        }
      }
    } catch {
      // Transient DB error during catch-up; next live event will retry gap catch-up.
    } finally {
      draining = false
      initialCatchupComplete = true
      if (drainRequested && !closed) {
        drainRequested = false
        void drainCatchup()
      }
    }
  }

  const onPlatformSignal = (raw: unknown) => {
    if (closed) return
    const sig = raw as PlatformSignal | undefined
    if (!sig || typeof sig.seq !== 'number') return

    // If initial catch-up or a gap catch-up is currently running, queue another pass so order is strict.
    if (!initialCatchupComplete || draining) {
      drainRequested = true
      return
    }

    if (sig.seq <= lastSentSeq) return

    // Hot path: contiguous seq -> push immediately in-memory with ZERO DB queries.
    if (sig.seq === lastObservedSeq + 1) {
      lastObservedSeq = sig.seq
      if (matchesSignalFilters(sig, filters)) {
        writeSignalFrame(sig)
      }
      return
    }

    // Gap detected (e.g. concurrent transaction committed an earlier seq, or non-matching seqs skipped):
    // trigger one bounded catch-up drain to close the gap cleanly in seq ASC order.
    if (sig.seq > lastObservedSeq + 1) {
      void drainCatchup()
    }
  }

  const onPlatformSignalUpdated = (raw: unknown) => {
    if (closed) return
    const sig = raw as PlatformSignal | undefined
    if (!sig || typeof sig.seq !== 'number') return
    if (!matchesSignalUpdateFilters(sig, filters)) return
    try {
      res.write(`event: platform_signal_updated\ndata: ${JSON.stringify(sig)}\n\n`)
    } catch {
      cleanup(true)
    }
  }

  // Subscribe BEFORE running initial catch-up so no signal committed during catch-up is missed.
  ctx.store.eventsBus.on('platform_signal', onPlatformSignal)
  ctx.store.eventsBus.on('platform_signal_updated', onPlatformSignalUpdated)

  // ZERO DB polling interval! Only lightweight SSE keepalive comment frames.
  const keepaliveTimer = setInterval(() => {
    if (closed) return
    try {
      res.write(': keepalive\n\n')
    } catch {
      cleanup(true)
    }
  }, ctx.config.sseKeepaliveIntervalMs)
  keepaliveTimer.unref?.()

  const cleanup: SseCleanupFn = (options = false) => {
    if (closed) return
    const opts: SseCleanupOptions =
      typeof options === 'boolean' ? { immediate: options } : (options ?? {})
    if (opts.restarting) {
      const retryMs =
        typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0
          ? Math.round(opts.retryMs)
          : 300
      const reason =
        typeof opts.reason === 'string' && opts.reason.trim()
          ? opts.reason.trim()
          : 'rolling_update'
      try {
        res.write(`event: server_restarting\ndata: ${JSON.stringify({ reason, retryMs })}\n\n`)
      } catch {
        // ignore broken pipe during graceful shutdown
      }
    }
    closed = true
    clearInterval(keepaliveTimer)
    ctx.store.eventsBus.off('platform_signal', onPlatformSignal)
    ctx.store.eventsBus.off('platform_signal_updated', onPlatformSignalUpdated)
    ctx.activeSseCleanups.delete(cleanup)
    try {
      res.end()
    } catch {
      // ignore
    }
  }

  ctx.activeSseCleanups.add(cleanup)
  req.on('close', () => cleanup(false))
  res.on('close', () => cleanup(false))

  void drainCatchup()
}

export async function tryRouteBridgeSignals(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isCollection = pathname === '/api/bridge/v1/signals'
  const isStream = pathname === '/api/bridge/v1/signals/stream'
  const ackMatch = pathname.match(SIGNAL_ACK_RE)
  const replyMatch = pathname.match(SIGNAL_REPLY_RE)
  const projectThreadsMatch = pathname.match(PROJECT_THREADS_RE)
  const projectThreadDetailMatch = pathname.match(PROJECT_THREAD_DETAIL_RE)
  const projectThreadReplyMatch = pathname.match(PROJECT_THREAD_REPLY_RE)

  if (
    !isCollection &&
    !isStream &&
    !ackMatch &&
    !replyMatch &&
    !projectThreadsMatch &&
    !projectThreadDetailMatch &&
    !projectThreadReplyMatch
  ) {
    return false
  }

  const callerAuth = ctx.auth.resolveAdminOrBridgeCaller(req)

  if (isCollection) {
    if (method === 'GET') {
      const query = parseSignalFilterQuery(url)
      const result = await listPlatformSignals(ctx.store.pool, query)
      sendJson(res, 200, result)
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req)
      const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await emitPlatformSignalWithAutoLink(ctx.store.pool, rawBody, {
        eventsBus: ctx.store.eventsBus,
        defaultActorId,
        callerAuth,
      })
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (isStream) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const filters = parseSignalFilterQuery(url)
    const initialAfterSeq = parseCursor(url, req)
    openPlatformSignalsSseStream(ctx, initialAfterSeq, filters, req, res)
    return true
  }

  if (ackMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const signalId = decodePathParam(ackMatch[1]!)
    const rawBody = await readJsonBody(req)
    const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || 'bridge'
    const result = await ackPlatformSignal(ctx.store.pool, signalId, rawBody, {
      defaultActorId,
      eventsBus: ctx.store.eventsBus,
    })
    sendJson(res, 200, result)
    return true
  }

  if (replyMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const signalId = decodePathParam(replyMatch[1]!)
    const rawBody = await readJsonBody(req)
    const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const result = await replyToPlatformSignal(ctx.store.pool, signalId, rawBody, {
      defaultActorId,
      eventsBus: ctx.store.eventsBus,
    })
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  if (projectThreadsMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(projectThreadsMatch[1]!)
    const query = parseListPlatformThreadsQuery(url)
    const result = await listProjectPlatformThreads(ctx.store.pool, projectId, query)
    sendJson(res, 200, result)
    return true
  }

  if (projectThreadDetailMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(projectThreadDetailMatch[1]!)
    const threadId = decodePathParam(projectThreadDetailMatch[2]!)
    const query = parseGetPlatformThreadMessagesQuery(url)
    const result = await readProjectPlatformThread(ctx.store.pool, projectId, threadId, query)
    sendJson(res, 200, result)
    return true
  }

  if (projectThreadReplyMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(projectThreadReplyMatch[1]!)
    const threadId = decodePathParam(projectThreadReplyMatch[2]!)
    const rawBody = await readJsonBody(req)
    const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const result = await replyProjectPlatformThread(ctx.store.pool, projectId, threadId, rawBody, {
      agentId,
      eventsBus: ctx.store.eventsBus,
    })
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  return false
}

// ---- Bidirectional User <-> Platform Threads Routes -----------------------------------------------------

async function resolveThreadCaller(
  ctx: RouteContext,
  req: IncomingMessage,
): Promise<ThreadCallerContext> {
  if (ctx.auth.isOperatorOrAdminRequest(req) || ctx.auth.isAdminOrBridgeRequest(req)) {
    const agentId = headerStr(req, 'x-agent-id')?.trim() || 'platform_bridge'
    return {
      mode: 'bridge_admin',
      subject: agentId,
      displayName: agentId,
      isExplicitOperator: true,
      isAdminOrBridge: true,
    }
  }

  const identity = await ctx.auth.requireCustomerIdentity(req)
  const subject = identity.subject
  const isGuest = await computeIsGuest(ctx, identity)
  const isOperator = isAuthorizedOperator(identity, isGuest, ctx.config.operatorSubjects, {
    workspaceAccess: ctx.store.getWorkspaceAccess(),
    authMode: ctx.auth.authMode,
  })
  const isExplicitOperator = Boolean(
    !isGuest && !subject.startsWith('gst_') && ctx.config.operatorSubjects.includes(subject),
  )

  return {
    mode: 'customer',
    subject,
    displayName: identity.name,
    isExplicitOperator,
    isAdminOrBridge: false,
    projectAccess: { subject, isOperator, isGuest, isExplicitOperator },
  }
}

export async function tryRoutePlatformThreads(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isCollection = pathname === '/api/container/v1/threads'
  const messagesMatch = pathname.match(THREAD_MESSAGES_RE)

  if (!isCollection && !messagesMatch) {
    return false
  }

  const caller = await resolveThreadCaller(ctx, req)

  if (isCollection) {
    if (method === 'GET') {
      const query = parseListPlatformThreadsQuery(url)
      const result = await listPlatformThreads(ctx.store.pool, caller, query)
      sendJson(res, 200, result)
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req)
      const result = await createPlatformThread(ctx.store.pool, {
        caller,
        rawBody,
        verifyProjectAccess: caller.projectAccess
          ? async (projectId) => {
              await ctx.store.getProjectOrThrow(projectId, caller.projectAccess)
            }
          : undefined,
        eventsBus: ctx.store.eventsBus,
      })
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (messagesMatch) {
    const threadId = decodePathParam(messagesMatch[1]!)
    if (method === 'GET') {
      const query = parseGetPlatformThreadMessagesQuery(url)
      const result = await getPlatformThreadMessages(ctx.store.pool, caller, threadId, query)
      sendJson(res, 200, result)
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req)
      const result = await postPlatformThreadMessage(ctx.store.pool, {
        caller,
        threadId,
        rawBody,
        eventsBus: ctx.store.eventsBus,
      })
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  return false
}
