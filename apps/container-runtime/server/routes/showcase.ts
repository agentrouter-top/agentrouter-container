// Public Showcase Gallery read routes (NO auth required) & authenticated Fork/Publish routes.
// - GET  /api/container/v1/showcase                     (public list, optional ?category=game|app|tool|deck|all)
// - GET  /api/container/v1/showcase/:slug               (public detail + snapshot metadata)
// - POST /api/container/v1/showcase/:slug/fork          (customer auth required -> new space + cloned files + remix_welcome)
// - POST /api/container/v1/projects/:id/showcase/publish (space owner/operator -> sanitized snapshot + catalog upsert)
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ShowcaseListQuerySchema } from '@agentrouter-top/container-protocol'
import {
  forkShowcaseItem,
  getPublishedShowcaseItem,
  listPublishedShowcaseItems,
  publishProjectToShowcase,
  resolveShowcasePreviewPolicy,
} from '../domains/showcase/showcase-repo.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'
import { sendActiveProjectLimitError } from './projects/slash-and-intake.ts'

const PUBLIC_SHOWCASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'public, max-age=60',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
})

/**
 * Pre-auth public Showcase read routes (`GET /api/container/v1/showcase` & `GET /api/container/v1/showcase/:slug`).
 * Intentionally does NOT match `POST .../fork` or `.../publish` so mutations always require customer auth.
 */
export async function tryRoutePublicShowcase(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  res: ServerResponse,
): Promise<boolean> {
  if (method !== 'GET') return false

  if (pathname === '/api/container/v1/showcase') {
    const rawCategory = url.searchParams.get('category')?.trim() || undefined
    const query = ShowcaseListQuerySchema.parse(rawCategory ? { category: rawCategory } : {})
    const previewPolicy = resolveShowcasePreviewPolicy(ctx.config)
    const result = await listPublishedShowcaseItems(ctx.store.pool, {
      category: query.category,
      previewPolicy,
    })
    sendJson(res, 200, result, PUBLIC_SHOWCASE_HEADERS)
    return true
  }

  const detailMatch = pathname.match(/^\/api\/container\/v1\/showcase\/([^/]+)$/)
  if (detailMatch) {
    const slug = decodePathParam(detailMatch[1]!)
    const previewPolicy = resolveShowcasePreviewPolicy(ctx.config)
    const result = await getPublishedShowcaseItem(ctx.store.pool, slug, {
      previewPolicy,
      sandboxRoot: ctx.store.storage.baseDir,
    })
    sendJson(res, 200, result, PUBLIC_SHOWCASE_HEADERS)
    return true
  }

  return false
}

/**
 * Authenticated customer Showcase Fork/Remix & Space Publish routes:
 * - POST /api/container/v1/showcase/:slug/fork
 * - POST /api/container/v1/projects/:id/showcase/publish
 */
export async function tryRouteCustomerShowcase(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const publishMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/showcase\/publish$/)
  if (publishMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(publishMatch[1]!)
    const rawBody = await readJsonBody(req, 128 * 1024)
    const previewPolicy = resolveShowcasePreviewPolicy(ctx.config)
    const result = await publishProjectToShowcase(
      ctx.store,
      customer.access,
      customer.identity.name,
      projectId,
      rawBody,
      { previewPolicy },
    )
    sendJson(res, 201, result)
    return true
  }

  const forkMatch = pathname.match(/^\/api\/container\/v1\/showcase\/([^/]+)\/fork$/)
  if (!forkMatch) return false
  if (method !== 'POST') {
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  const slug = decodePathParam(forkMatch[1]!)
  const rawBody = await readJsonBody(req, 32 * 1024)
  const previewPolicy = resolveShowcasePreviewPolicy(ctx.config)

  try {
    const result = await forkShowcaseItem(
      ctx.store,
      customer.access,
      customer.identity.name,
      slug,
      rawBody,
      { previewPolicy },
    )
    sendJson(res, 201, result)
    return true
  } catch (err) {
    if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
      await ctx.accessGate.recordExternalGateBlock({
        code: 'active_project_limit_reached',
        status: 403,
        subjectId: customer.subject,
        scope: 'active_projects',
        current: Number(err.details?.activeCount ?? 0),
        limit: Number(err.details?.maxActiveProjects ?? 0),
        reason: 'showcase_fork_limit',
      })
      sendActiveProjectLimitError(res, err)
      return true
    }
    throw err
  }
}
