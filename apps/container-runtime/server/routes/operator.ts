// Operator-only routes for Concierge Ignition Mode (`manual_release` Customer Inbox,
// per-project release-mode toggle, and 1-click Publish Release from `working/` -> `deliverables/`).
// Strictly gated by `customer.isExplicitOperator` (OPERATOR_SUBJECTS allowlist).
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

export async function tryRouteOperator(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (!pathname.startsWith('/api/container/v1/operator/')) {
    return false
  }
  if (!customer.isExplicitOperator) {
    throw new HttpError(
      403,
      'operator_forbidden',
      'Explicit operator authorization required (OPERATOR_SUBJECTS)',
    )
  }

  const { store, businessSyncReporter } = ctx

  if (method === 'GET' && pathname === '/api/container/v1/operator/projects') {
    const rawLimit = Number(url.searchParams.get('limit') ?? '100')
    const containerIdFilter =
      url.searchParams.get('recipe')?.trim() ||
      url.searchParams.get('containerId')?.trim() ||
      null
    const projects = await store.listProjectsForOperator(
      Number.isFinite(rawLimit) ? rawLimit : 100,
      containerIdFilter ? { containerId: containerIdFilter } : undefined,
    )
    sendJson(res, 200, { projects })
    return true
  }

  const releaseModeMatch = pathname.match(
    /^\/api\/container\/v1\/operator\/projects\/([^/]+)\/release-mode$/,
  )
  if (method === 'PATCH' && releaseModeMatch) {
    const projectId = decodePathParam(releaseModeMatch[1]!)
    const result = await store.operator.updateLegacyReleaseModeWithAudit({
      projectId,
      rawBody: await readJsonBody(req),
      operatorSubject: customer.subject,
      accessGate: ctx.accessGate,
      envCtx: {
        containerId: ctx.config.container.id,
        appId: ctx.config.containerAppId,
      },
    })
    businessSyncReporter.notifyMutation()
    sendJson(res, 200, result)
    return true
  }

  const publishReleaseMatch = pathname.match(
    /^\/api\/container\/v1\/operator\/projects\/([^/]+)\/publish-release$/,
  )
  if (method === 'POST' && publishReleaseMatch) {
    const projectId = decodePathParam(publishReleaseMatch[1]!)
    const result = await store.publishOperatorRelease(
      projectId,
      {
        subject: customer.subject,
        name: customer.identity.name,
      },
      await readJsonBody(req),
    )
    businessSyncReporter.notifyMutation()
    sendJson(res, 201, result)
    return true
  }

  const cloneInputsMatch = pathname.match(
    /^\/api\/container\/v1\/operator\/projects\/([^/]+)\/clone-inputs$/,
  )
  if (method === 'POST' && cloneInputsMatch) {
    const projectId = decodePathParam(cloneInputsMatch[1]!)
    const result = await store.cloneProjectInputsForOperator(projectId, await readJsonBody(req))
    businessSyncReporter.notifyMutation()
    sendJson(res, 201, result)
    return true
  }

  throw new HttpError(404, 'not_found', `Operator route not found: ${method} ${pathname}`)
}
