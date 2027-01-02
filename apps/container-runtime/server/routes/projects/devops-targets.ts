// HTTP Routes for Per-Project Encrypted DevOps Target Bindings (Track 1: 「小工坊」 Phase 2)
// - Customer plane (mounted under `/api/container/v1/projects/:id/devops-targets*` AND `/api/projects/:id/devops-targets*`):
//     GET    .../devops-targets[?kind=...]
//     PUT    .../devops-targets
//     PUT    .../devops-targets/:targetId
//     DELETE .../devops-targets/:targetId
//   Strictly authenticated via customer session + `getProjectOrThrow(projectId, customer.access)`. NEVER echoes secrets.
// - Bridge plane (mounted under `/api/bridge/v1/projects/:id/devops-targets*`):
//     GET  .../devops-targets[?kind=...]              (sanitized metadata only, NO secrets)
//     POST .../devops-targets/:targetId/resolve       (decrypted secret, `Cache-Control: no-store`)
//   Strictly requires `requireBridgeAuth` + MANDATORY fail-closed `X-Bridge-Project-Id === projectId`.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DevopsTargetKindSchema, type DevopsTargetKind } from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../../auth.ts'
import { ExternalCredentialVault } from '../../domains/external-ingest/credential-vault.ts'
import {
  deleteProjectDevopsTarget,
  listProjectDevopsTargets,
  resolveProjectDevopsTargetForBridge,
  upsertProjectDevopsTarget,
} from '../../domains/projects/devops-targets-repo.ts'
import { HttpError } from '../../errors.ts'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'

const MAX_DEVOPS_TARGET_BODY_BYTES = 64 * 1024
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
} as const

const fallbackVaultCache = new WeakMap<RouteContext, ExternalCredentialVault>()

function resolveCredentialVault(ctx: RouteContext): ExternalCredentialVault {
  const shared = ctx.getCredentialVault?.()
  if (shared) return shared
  let cached = fallbackVaultCache.get(ctx)
  if (!cached) {
    cached = new ExternalCredentialVault({
      masterKey: ctx.config.externalIngest?.masterKey,
      previousMasterKeys: ctx.config.externalIngest?.previousMasterKeys,
      sessionSecret: ctx.config.sessionSecret,
      authMode: ctx.config.authMode,
      isProduction: ctx.config.externalIngest?.isProduction,
    })
    fallbackVaultCache.set(ctx, cached)
  }
  return cached
}

function parseOptionalKindQuery(url: URL): DevopsTargetKind | undefined {
  const raw = url.searchParams.get('kind')?.trim()
  if (!raw) return undefined
  const parsed = DevopsTargetKindSchema.safeParse(raw)
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_devops_target_kind',
      `Invalid DevOps target kind "${raw}" (expected git_repo, ssh_host, or agentdeploy_app)`,
    )
  }
  return parsed.data
}

function requireBridgeProjectScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
): void {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'DevOps targets')
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'DevOps targets')
  if (!scopedProjectId || scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      scopedProjectId
        ? `Bridge caller scoped to ${scopedProjectId} cannot access DevOps targets for ${projectId}`
        : `Bridge caller must provide X-Bridge-Project-Id matching ${projectId} to access DevOps targets`,
    )
  }
}

export async function tryRouteProjectDevopsTargets(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (rest === '/devops-targets') {
    if (method === 'GET') {
      await ctx.store.getProjectOrThrow(projectId, customer.access)
      const kind = parseOptionalKindQuery(url)
      const targets = await listProjectDevopsTargets(ctx.store.pool, projectId, { kind })
      sendJson(res, 200, { targets }, NO_STORE_HEADERS)
      return true
    }
    if (method === 'PUT') {
      const project = await ctx.store.getProjectOrThrow(projectId, customer.access)
      const rawBody = await readJsonBody(req, MAX_DEVOPS_TARGET_BODY_BYTES)
      const result = await upsertProjectDevopsTarget(
        { pool: ctx.store.pool, vault: resolveCredentialVault(ctx) },
        { projectId, ownerSubject: project.subject, rawBody },
      )
      sendJson(res, 200, result, NO_STORE_HEADERS)
      return true
    }
    return false
  }

  const itemMatch = rest.match(/^\/devops-targets\/([^/]+)$/)
  if (!itemMatch) return false

  const targetId = decodePathParam(itemMatch[1]!)
  if (method === 'PUT') {
    const project = await ctx.store.getProjectOrThrow(projectId, customer.access)
    const rawBody = await readJsonBody(req, MAX_DEVOPS_TARGET_BODY_BYTES)
    const result = await upsertProjectDevopsTarget(
      { pool: ctx.store.pool, vault: resolveCredentialVault(ctx) },
      { projectId, ownerSubject: project.subject, targetIdFromPath: targetId, rawBody },
    )
    sendJson(res, 200, result, NO_STORE_HEADERS)
    return true
  }
  if (method === 'DELETE') {
    await ctx.store.getProjectOrThrow(projectId, customer.access)
    const result = await deleteProjectDevopsTarget(ctx.store.pool, projectId, targetId)
    sendJson(res, 200, result, NO_STORE_HEADERS)
    return true
  }
  return false
}

export async function tryRouteBridgeDevopsTargets(
  ctx: RouteContext,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === 'GET' && rest === '/devops-targets') {
    const bridgeAuth = ctx.auth.requireBridgeAuth(req)
    requireBridgeProjectScope(ctx, bridgeAuth, req, projectId)
    await ctx.store.getProjectOrThrow(projectId)
    const kind = parseOptionalKindQuery(url)
    const targets = await listProjectDevopsTargets(ctx.store.pool, projectId, { kind })
    sendJson(res, 200, { targets }, NO_STORE_HEADERS)
    return true
  }

  const resolveMatch = rest.match(/^\/devops-targets\/([^/]+)\/resolve$/)
  if (method === 'POST' && resolveMatch) {
    const bridgeAuth = ctx.auth.requireBridgeAuth(req)
    requireBridgeProjectScope(ctx, bridgeAuth, req, projectId)
    if (
      bridgeAuth.kind === 'project_lease' &&
      typeof ctx.store?.assertLeaseEpochForMutation === 'function'
    ) {
      await ctx.store.assertLeaseEpochForMutation(projectId, bridgeAuth.leaseEpoch)
    }
    const targetId = decodePathParam(resolveMatch[1]!)
    const project = await ctx.store.getProjectOrThrow(projectId)
    const resolved = await resolveProjectDevopsTargetForBridge(
      { pool: ctx.store.pool, vault: resolveCredentialVault(ctx) },
      { projectId, ownerSubject: project.subject, targetId },
    )
    sendJson(res, 200, resolved, NO_STORE_HEADERS)
    return true
  }

  return false
}
