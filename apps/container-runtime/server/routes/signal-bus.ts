// HTTP + Zero-Polling SSE routes for:
//   1. Bridge/Admin Signal Bus (`/api/bridge/v1/signals`, `/api/bridge/v1/signals/stream`, `/api/bridge/v1/signals/:id/{ack,reply}`)
//   2. Bidirectional User <-> Platform Threads (`/api/container/v1/threads`, `/api/container/v1/threads/:id/messages`)
// Enforces hard privilege separation between OPERATOR_TOKEN/ADMIN_TOKEN and BRIDGE_TOKEN plus X-Bridge-Project-Id isolation.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthorizedOperator, type BridgeAuthContext } from '../auth.ts'
import {
  ackPlatformSignal,
  ensureSignalBusSchema,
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
import { openPlatformSignalsSseStream } from '../domains/signals/signal-bus-sse.ts'
import { HttpError } from '../errors.ts'
import {
  computeIsGuest,
  decodePathParam,
  headerStr,
  parseCursor,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const SIGNAL_ACK_RE = /^\/api\/bridge\/v1\/signals\/([^/]+)\/ack$/
const SIGNAL_REPLY_RE = /^\/api\/bridge\/v1\/signals\/([^/]+)\/reply$/
const PROJECT_THREADS_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/threads$/
const PROJECT_THREAD_DETAIL_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/threads\/([^/]+)$/
const PROJECT_THREAD_REPLY_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/threads\/([^/]+)\/reply$/
const THREAD_MESSAGES_RE = /^\/api\/container\/v1\/threads\/([^/]+)\/messages$/

type SignalCallerResolution =
  | { kind: 'admin' }
  | { kind: 'bridge'; bridgeAuth: BridgeAuthContext }

function resolveSignalCaller(ctx: RouteContext, req: IncomingMessage): SignalCallerResolution {
  const opEval = ctx.auth.isExplicitOperatorTokenRequest(req)
  if (opEval.isBridgeToken && opEval.hadExplicitTokenHeader) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'BRIDGE_TOKEN cannot be presented via X-Admin-Token or X-Operator-Token headers',
    )
  }
  if (opEval.matched && !opEval.isBridgeToken) {
    return { kind: 'admin' }
  }
  const bridgeAuth = ctx.auth.resolveBridgeAuth(req)
  if (bridgeAuth) {
    return { kind: 'bridge', bridgeAuth }
  }
  throw new HttpError(401, 'unauthorized', 'Operator, Admin, or Bridge token required')
}

function requireBridgeProjectScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
  resourceLabel: string,
): string {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, resourceLabel)
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, resourceLabel)
  if (!scopedProjectId || scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      scopedProjectId
        ? `Bridge caller scoped to ${scopedProjectId} cannot access ${resourceLabel} for ${projectId}`
        : `Bridge caller must provide X-Bridge-Project-Id matching ${projectId} to access ${resourceLabel}`,
    )
  }
  return scopedProjectId
}

function scopeBridgeSignalReadFilters(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  query: ListPlatformSignalsQuery,
): ListPlatformSignalsQuery {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'platform signals')
  if (!scopedProjectId) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'Operator or Admin token is required for container-wide signal reads; bridge callers must pass X-Bridge-Project-Id',
    )
  }
  if (query.projectId && query.projectId !== scopedProjectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${scopedProjectId} cannot read signals for project ${query.projectId}`,
    )
  }
  return { ...query, projectId: scopedProjectId }
}

function applyBridgeSignalEmitScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  rawBody: unknown,
): { scopedProjectId: string; body: unknown } {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'platform signals')
  if (!scopedProjectId) {
    throw new HttpError(403, 'bridge_project_scope_mismatch', 'Bridge caller must provide X-Bridge-Project-Id to emit platform signals')
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { scopedProjectId, body: rawBody }
  }
  const record = rawBody as Record<string, unknown>
  const bodyProjectId = typeof record.projectId === 'string' ? record.projectId.trim() : ''
  if (bodyProjectId && bodyProjectId !== scopedProjectId) {
    throw new HttpError(403, 'bridge_project_scope_mismatch', `Bridge caller scoped to ${scopedProjectId} cannot emit signals for project ${bodyProjectId}`)
  }
  return { scopedProjectId, body: bodyProjectId ? rawBody : { ...record, projectId: scopedProjectId } }
}

async function assertBridgeSignalThreadScope(ctx: RouteContext, scopedProjectId: string, body: unknown): Promise<void> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  const rawThreadId = (body as Record<string, unknown>).threadId
  const threadId = typeof rawThreadId === 'string' ? rawThreadId.trim() : ''
  if (!threadId) return
  await ensureSignalBusSchema(ctx.store.pool)
  const { rows } = await ctx.store.pool.query<{ project_id: string | null }>(
    `SELECT project_id FROM platform_threads WHERE id = $1 LIMIT 1`,
    [threadId],
  )
  if (!rows[0] || rows[0].project_id !== scopedProjectId) {
    throw new HttpError(403, 'bridge_project_scope_mismatch', `Bridge caller scoped to ${scopedProjectId} cannot attach signals to thread ${threadId}`)
  }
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

  const callerResolution = resolveSignalCaller(ctx, req)
  const callerAuth = callerResolution.kind

  if (isCollection) {
    if (method === 'GET') {
      const rawQuery = parseSignalFilterQuery(url)
      const query =
        callerResolution.kind === 'bridge'
          ? scopeBridgeSignalReadFilters(ctx, callerResolution.bridgeAuth, req, rawQuery)
          : rawQuery
      const result = await listPlatformSignals(ctx.store.pool, query)
      sendJson(res, 200, result)
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req)
      let scopedBody = rawBody
      if (callerResolution.kind === 'bridge') {
        const scoped = applyBridgeSignalEmitScope(ctx, callerResolution.bridgeAuth, req, rawBody)
        if (
          callerResolution.bridgeAuth.kind === 'project_lease' &&
          typeof ctx.store?.assertLeaseEpochForMutation === 'function'
        ) {
          await ctx.store.assertLeaseEpochForMutation(
            scoped.scopedProjectId,
            callerResolution.bridgeAuth.leaseEpoch,
          )
        }
        await assertBridgeSignalThreadScope(ctx, scoped.scopedProjectId, scoped.body)
        scopedBody = scoped.body
      }
      const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await emitPlatformSignalWithAutoLink(ctx.store.pool, scopedBody, {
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
    const rawFilters = parseSignalFilterQuery(url)
    const filters =
      callerResolution.kind === 'bridge'
        ? scopeBridgeSignalReadFilters(ctx, callerResolution.bridgeAuth, req, rawFilters)
        : rawFilters
    const initialAfterSeq = parseCursor(url, req)
    openPlatformSignalsSseStream(ctx, initialAfterSeq, filters, req, res)
    return true
  }

  if (ackMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    if (callerAuth === 'bridge') {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Operator or Admin token is required to acknowledge or resolve platform signals',
      )
    }
    const signalId = decodePathParam(ackMatch[1]!)
    const rawBody = await readJsonBody(req)
    const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || 'operator'
    const result = await ackPlatformSignal(ctx.store.pool, signalId, rawBody, {
      defaultActorId,
      eventsBus: ctx.store.eventsBus,
      callerAuth,
    })
    sendJson(res, 200, result)
    return true
  }

  if (replyMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    if (callerAuth === 'bridge') {
      throw new HttpError(
        403,
        'operator_forbidden',
        'Operator or Admin token is required to post platform replies to signals',
      )
    }
    const signalId = decodePathParam(replyMatch[1]!)
    const rawBody = await readJsonBody(req)
    const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const result = await replyToPlatformSignal(ctx.store.pool, signalId, rawBody, {
      defaultActorId,
      eventsBus: ctx.store.eventsBus,
      callerAuth,
    })
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  if (projectThreadsMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(projectThreadsMatch[1]!)
    if (callerResolution.kind === 'bridge') {
      requireBridgeProjectScope(ctx, callerResolution.bridgeAuth, req, projectId, 'project threads')
    }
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
    if (callerResolution.kind === 'bridge') {
      requireBridgeProjectScope(ctx, callerResolution.bridgeAuth, req, projectId, 'project threads')
    }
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
    if (callerResolution.kind === 'bridge') {
      requireBridgeProjectScope(ctx, callerResolution.bridgeAuth, req, projectId, 'project threads')
      if (
        callerResolution.bridgeAuth.kind === 'project_lease' &&
        typeof ctx.store?.assertLeaseEpochForMutation === 'function'
      ) {
        await ctx.store.assertLeaseEpochForMutation(
          projectId,
          callerResolution.bridgeAuth.leaseEpoch,
        )
      }
    }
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
  const tokenEval = ctx.auth.isExplicitOperatorTokenRequest(req)
  if (tokenEval.isBridgeToken) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'BRIDGE_TOKEN cannot act as an operator on platform threads; use OPERATOR_TOKEN/ADMIN_TOKEN or project-scoped /api/bridge/v1/projects/:projectId/threads routes',
    )
  }
  if (tokenEval.matched) {
    const agentId = headerStr(req, 'x-agent-id')?.trim() || tokenEval.actorLabel || 'platform_operator'
    return {
      mode: 'bridge_admin',
      subject: agentId,
      displayName: agentId,
      isExplicitOperator: true,
      isAdminOrBridge: true,
    }
  }
  if (tokenEval.hadExplicitTokenHeader) {
    throw new HttpError(401, 'unauthorized', 'Invalid operator or admin token')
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
