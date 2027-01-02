// Customer & Operator HTTP routes for Module #20 (Platform Feedback Inbox & 1-5 Experience Rating).
// Mounted at BOTH top-level `/api/feedback*` and canonical `/api/container/v1/feedback*`
// (+ `/api/container/v1/operator/feedback`) via `tryRouteFeedback` in `server/http.ts`.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthorizedOperator } from '../auth.ts'
import {
  CustomerExperienceRatingRequestSchema,
  CustomerFeedbackRequestSchema,
  createCustomerFeedback,
  createExperienceRating,
  listFeedbackInbox,
  parseFeedbackInboxQuery,
} from '../domains/feedback/feedback-repo.ts'
import { HttpError } from '../errors.ts'
import {
  computeIsGuest,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const RATING_PATHS = new Set(['/api/feedback/rating', '/api/container/v1/feedback/rating'])
const FEEDBACK_PATHS = new Set(['/api/feedback', '/api/container/v1/feedback'])
const INBOX_PATHS = new Set([
  '/api/feedback',
  '/api/container/v1/feedback',
  '/api/container/v1/operator/feedback',
])

async function resolveCustomerAccess(ctx: RouteContext, req: IncomingMessage) {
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
    identity,
    subject,
    isGuest,
    isOperator,
    isExplicitOperator,
    access: { subject, isOperator, isGuest, isExplicitOperator },
  }
}

async function requireFeedbackInboxAuth(ctx: RouteContext, req: IncomingMessage): Promise<void> {
  if (ctx.auth.resolveBridgeAuth(req)?.kind === 'project_lease') {
    throw new HttpError(
      403,
      'bridge_daemon_token_required',
      'Project-scoped lease token cannot read container-wide feedback inbox',
    )
  }
  // 1. Explicit Operator, Admin, or daemon Bridge token immediately authorized
  if (ctx.auth.isOperatorOrAdminRequest(req) || ctx.auth.isAdminOrBridgeRequest(req)) {
    return
  }
  // 2. Otherwise require authenticated customer identity and verify explicit operator allowlist
  const identity = await ctx.auth.resolveCustomerIdentity(req)
  if (!identity) {
    throw new HttpError(
      401,
      'unauthorized',
      'Operator session or Admin/Bridge token required to read feedback inbox',
    )
  }
  const isGuest = await computeIsGuest(ctx, identity)
  const isExplicitOperator = Boolean(
    !isGuest &&
      !identity.subject.startsWith('gst_') &&
      ctx.config.operatorSubjects.includes(identity.subject),
  )
  if (!isExplicitOperator) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'Explicit operator authorization required to read feedback inbox',
    )
  }
}

export async function tryRouteFeedback(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (!RATING_PATHS.has(pathname) && !INBOX_PATHS.has(pathname)) {
    return false
  }

  // POST /api/feedback/rating & POST /api/container/v1/feedback/rating
  if (RATING_PATHS.has(pathname)) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const customer = await resolveCustomerAccess(ctx, req)
    const rawBody = await readJsonBody(req)
    const parsed = CustomerExperienceRatingRequestSchema.parse(rawBody)
    if (parsed.projectId) {
      await ctx.store.getProjectOrThrow(parsed.projectId, customer.access)
    }
    // Strictly persists into unified feedback inbox and writes ZERO project_events (zero S2-D pollution)
    const { feedback, deduplicated } = await createExperienceRating(ctx.store.pool, {
      subject: customer.subject,
      rawBody: parsed,
    })
    sendJson(res, deduplicated ? 200 : 201, {
      ok: true,
      feedback,
      deduplicated,
    })
    return true
  }

  // POST /api/feedback & POST /api/container/v1/feedback
  if (method === 'POST' && FEEDBACK_PATHS.has(pathname)) {
    const customer = await resolveCustomerAccess(ctx, req)
    const rawBody = await readJsonBody(req)
    const parsed = CustomerFeedbackRequestSchema.parse(rawBody)
    if (parsed.projectId) {
      await ctx.store.getProjectOrThrow(parsed.projectId, customer.access)
    }
    const { feedback, deduplicated } = await createCustomerFeedback(ctx.store.pool, {
      subject: customer.subject,
      rawBody: parsed,
    })
    sendJson(res, deduplicated ? 200 : 201, {
      ok: true,
      feedback,
      deduplicated,
    })
    return true
  }

  // GET /api/feedback, GET /api/container/v1/feedback, GET /api/container/v1/operator/feedback
  if (method === 'GET' && INBOX_PATHS.has(pathname)) {
    await requireFeedbackInboxAuth(ctx, req)
    const query = parseFeedbackInboxQuery(url)
    const inbox = await listFeedbackInbox(ctx.store.pool, query)
    sendJson(res, 200, inbox)
    return true
  }

  throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
}
