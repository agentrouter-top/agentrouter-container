// Thin Bridge HTTP routes for Cognitive Assets & Project Asset-Lock (PR-B):
//   - GET  /api/bridge/v1/projects/:projectId/asset-lock
//   - POST /api/bridge/v1/projects/:projectId/assets/blobs/batch
// Enforces `requireBridgeAuth`, `X-Bridge-Project-Id === projectId` when present,
// and derives `subject` strictly from `await ctx.store.getProjectOrThrow(projectId)`.
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AssetBlobsBatchRequestSchema,
  PersonaSafeRefIdSchema,
} from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../auth.ts'
import {
  fetchAssetBlobsBatchFromStore,
  getProjectAssetLockFromStore,
  type AssetLockProxyCaller,
} from '../domains/assets/asset-lock-proxy.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  headerStr,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const MAX_BLOBS_BATCH_REQUEST_BYTES = 64 * 1024
const ASSET_LOCK_PATH_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/asset-lock$/
const ASSET_BLOBS_PATH_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/assets\/blobs\/batch$/

async function resolveAuthoritativeCaller(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  rawProjectId: string,
): Promise<AssetLockProxyCaller> {
  const projectId = decodePathParam(rawProjectId).trim()
  if (!projectId) {
    throw new HttpError(400, 'invalid_project_id', 'Project ID is required')
  }
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'cognitive assets')
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'cognitive assets')
  if (scopedProjectId && scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${scopedProjectId} cannot access cognitive assets for ${projectId}`,
    )
  }
  const project = await ctx.store.getProjectOrThrow(projectId)
  const rawAgentId = headerStr(req, 'x-agent-id')?.trim()
  let actorId = 'bridge-agent'
  if (rawAgentId) {
    const parsedAgent = PersonaSafeRefIdSchema.safeParse(rawAgentId)
    if (!parsedAgent.success) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        'X-Agent-Id header must not contain secret, spoof, PII, or host path material',
      )
    }
    actorId = parsedAgent.data
  }
  return { subject: project.subject, projectId: project.id, actorId }
}

export async function tryRouteBridgeAssets(
  ctx: RouteContext,
  method: string,
  pathname: string,
  _url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const lockMatch = pathname.match(ASSET_LOCK_PATH_RE)
  if (lockMatch) {
    const bridgeAuth = ctx.auth.requireBridgeAuth(req)
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const caller = await resolveAuthoritativeCaller(ctx, bridgeAuth, req, lockMatch[1]!)
    const ifNoneMatch = headerStr(req, 'if-none-match')
    const result = await getProjectAssetLockFromStore(
      { config: ctx.config },
      caller,
      ifNoneMatch,
    )
    if (result.status === 'not_modified') {
      const headers: Record<string, string> = { 'Cache-Control': 'private, no-cache' }
      if (result.etag) headers.ETag = result.etag
      res.writeHead(304, headers)
      res.end()
      return true
    }
    if (result.status === 'ok') {
      sendJson(
        res,
        200,
        { ok: true, mode: 'cloud_lock', lock: result.lock },
        { ETag: result.etag, 'Cache-Control': 'private, no-cache' },
      )
      return true
    }
    sendJson(res, 200, { ok: true, mode: 'local_fallback', lock: null })
    return true
  }

  const blobsMatch = pathname.match(ASSET_BLOBS_PATH_RE)
  if (blobsMatch) {
    const bridgeAuth = ctx.auth.requireBridgeAuth(req)
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const caller = await resolveAuthoritativeCaller(ctx, bridgeAuth, req, blobsMatch[1]!)
    const rawBody = await readJsonBody(req, MAX_BLOBS_BATCH_REQUEST_BYTES)
    const parsed = AssetBlobsBatchRequestSchema.parse(rawBody)
    const result = await fetchAssetBlobsBatchFromStore({ config: ctx.config }, caller, parsed.items)
    sendJson(res, 200, result)
    return true
  }

  return false
}
