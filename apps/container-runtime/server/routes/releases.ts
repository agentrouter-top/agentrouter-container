// Public `/api/changelog` and Operator Bridge `/api/bridge/v1/releases*` HTTP route handlers.
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ReleaseStatusSchema,
  createPlatformRelease,
  getBridgeReleaseById,
  listBridgeReleases,
  listPublicChangelog,
  parsePublicChangelogQuery,
  patchPlatformRelease,
  type ReleaseStatus,
} from '../domains/releases/releases-repo.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  headerStr,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const BRIDGE_RELEASE_ITEM_RE = /^\/api\/bridge\/v1\/releases\/([^/]+)$/

/**
 * Public read-only changelog endpoint (`GET /api/changelog`).
 * Zero authentication required; never exposes customer names or private IDs.
 * When a valid authenticated session is present, privately attaches that user's own
 * `myMatchedAnchors` / `myLatestMatchedAnchors` with `Cache-Control: private, no-store`
 * and `Vary: Cookie` so caches never leak personal badges across users.
 */
export async function tryRouteChangelogApi(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (pathname !== '/api/changelog') {
    return false
  }
  if (method !== 'GET') {
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  const query = parsePublicChangelogQuery(url)
  const identity =
    typeof ctx.auth?.resolveCustomerIdentity === 'function'
      ? await ctx.auth.resolveCustomerIdentity(req).catch(() => null)
      : null
  const payload = await listPublicChangelog(ctx.store.pool, query, {
    subject: identity?.subject ?? null,
  })
  const headers: Record<string, string> = identity
    ? { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }
    : { 'Cache-Control': 'no-cache' }
  sendJson(res, 200, payload, headers)
  return true
}

/**
 * Operator release management endpoints:
 *   - `GET  /api/bridge/v1/releases`
 *   - `POST /api/bridge/v1/releases`
 *   - `GET  /api/bridge/v1/releases/:id`
 *   - `PATCH /api/bridge/v1/releases/:id`
 * Strictly protected by Operator/Admin token auth (`OPERATOR_TOKEN` or `ADMIN_TOKEN`;
 * `BRIDGE_TOKEN` is explicitly rejected with `403 operator_forbidden`).
 */
export async function tryRouteBridgeReleases(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isCollection = pathname === '/api/bridge/v1/releases'
  const itemMatch = pathname.match(BRIDGE_RELEASE_ITEM_RE)

  if (!isCollection && !itemMatch) {
    return false
  }

  ctx.auth.requireOperatorAuth(req)

  if (isCollection) {
    if (method === 'GET') {
      const rawStatus = url.searchParams.get('status')?.trim()
      let status: ReleaseStatus | undefined
      if (rawStatus) {
        const parsed = ReleaseStatusSchema.safeParse(rawStatus)
        if (!parsed.success) {
          throw new HttpError(400, 'invalid_query', `Invalid release status: ${rawStatus}`)
        }
        status = parsed.data
      }
      const rawLimit = url.searchParams.get('limit')?.trim()
      let limit: number | undefined
      if (rawLimit !== undefined && rawLimit !== '') {
        const n = Number(rawLimit)
        if (!Number.isInteger(n) || n < 1 || n > 200) {
          throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 200')
        }
        limit = n
      }
      const result = await listBridgeReleases(ctx.store.pool, { status, limit })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST') {
      const rawBody = await readJsonBody(req)
      const defaultActorId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await createPlatformRelease(ctx.store.pool, rawBody, {
        eventsBus: ctx.store.eventsBus,
        defaultActorId,
      })
      sendJson(res, result.created ? 201 : 200, result)
      return true
    }

    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (itemMatch) {
    const releaseId = decodePathParam(itemMatch[1]!)
    if (method === 'GET') {
      const result = await getBridgeReleaseById(ctx.store.pool, releaseId)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'PATCH') {
      const rawBody = await readJsonBody(req)
      const result = await patchPlatformRelease(ctx.store.pool, releaseId, rawBody)
      sendJson(res, 200, result)
      return true
    }

    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  return false
}
