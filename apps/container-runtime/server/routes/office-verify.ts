// Bridge HTTP Routes for Async Office Document Render & Visual Verify MCP (PR #107):
// - POST /api/bridge/v1/projects/:projectId/office-verify         (202 Accepted in <50ms)
// - GET  /api/bridge/v1/projects/:projectId/office-verify/:jobId  (200 OK)
// - GET  /api/bridge/v1/projects/:projectId/office-verify         (200 OK list recent jobs)
// Strictly enforces `requireBridgeAuth` + `X-Bridge-Project-Id` scope guard!
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  OfficeVerifyJobStatusSchema,
  type OfficeVerifyJobStatus,
} from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../auth.ts'
import {
  createOfficeVerifyJob,
  getOfficeVerifyJob,
  listOfficeVerifyJobs,
} from '../domains/office-verify/office-verify-repo.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const COLLECTION_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/office-verify$/
const ITEM_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/office-verify\/([^/]+)$/

function enforceBridgeProjectScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
): void {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'office verification')
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'office verification')
  if (scopedProjectId && scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${scopedProjectId} cannot access office verification for ${projectId}`,
    )
  }
}

export async function tryRouteBridgeOfficeVerify(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const collectionMatch = pathname.match(COLLECTION_RE)
  const itemMatch = collectionMatch ? null : pathname.match(ITEM_RE)
  if (!collectionMatch && !itemMatch) {
    return false
  }

  const bridgeAuth = ctx.auth.requireBridgeAuth(req)
  const projectId = decodePathParam((collectionMatch ?? itemMatch)![1]!)
  enforceBridgeProjectScope(ctx, bridgeAuth, req, projectId)
  if (
    method === 'POST' &&
    bridgeAuth.kind === 'project_lease' &&
    typeof ctx.store?.assertLeaseEpochForMutation === 'function'
  ) {
    await ctx.store.assertLeaseEpochForMutation(projectId, bridgeAuth.leaseEpoch)
  }

  if (collectionMatch) {
    if (method === 'POST') {
      const rawBody = await readJsonBody(req, 64 * 1024)
      const result = await createOfficeVerifyJob(ctx.store.pool, projectId, rawBody, {
        maxFileBytes: ctx.config.officePreviewMaxBytes,
      })
      if (!result.deduplicated && result.job.status === 'queued') {
        ctx.onOfficeVerifyQueued?.()
      }
      sendJson(res, 202, result)
      return true
    }

    if (method === 'GET') {
      const rawLimit = url.searchParams.get('limit')?.trim()
      let limit: number | undefined
      if (rawLimit !== undefined && rawLimit !== '') {
        const parsedLimit = Number(rawLimit)
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
          throw new HttpError(
            400,
            'invalid_query',
            'limit must be an integer between 1 and 100',
          )
        }
        limit = parsedLimit
      }

      const rawStatus = url.searchParams.get('status')?.trim()
      let status: OfficeVerifyJobStatus | undefined
      if (rawStatus) {
        const parsedStatus = OfficeVerifyJobStatusSchema.safeParse(rawStatus)
        if (!parsedStatus.success) {
          throw new HttpError(400, 'invalid_query', `Invalid office verify status: ${rawStatus}`)
        }
        status = parsedStatus.data
      }

      const result = await listOfficeVerifyJobs(ctx.store.pool, projectId, { limit, status })
      sendJson(res, 200, result)
      return true
    }

    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (itemMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const jobId = decodePathParam(itemMatch[2]!)
    const result = await getOfficeVerifyJob(ctx.store.pool, projectId, jobId)
    sendJson(res, 200, result)
    return true
  }

  return false
}
