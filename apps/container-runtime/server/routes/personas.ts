// Bridge HTTP Routes for Persona Registry & Comms Bindings (`/api/bridge/v1/personas/*`, SPEC.md §4.3).
// Enforces `requireBridgeAuth`, `X-Bridge-Project-Id === projectId` when present, and derives `subject`
// strictly from `await ctx.store.getProjectOrThrow(projectId)` (zero client-supplied subject spoofing).
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  BridgePersonaBindRequestSchema,
  BridgePersonaBindingsQuerySchema,
  BridgePersonaGetQuerySchema,
  BridgePersonaListQuerySchema,
  BridgePersonaUpsertRequestSchema,
  PersonaSafeRefIdSchema,
} from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../auth.ts'
import {
  bindPersonaService,
  getPersonaService,
  listBindingsService,
  listPersonasService,
  upsertPersonaService,
} from '../domains/personas/personas-service.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  headerStr,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const MAX_PERSONA_BRIDGE_JSON_BYTES = 128 * 1024

function enforceBridgeProjectScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
): void {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'personas')
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'personas')
  if (scopedProjectId && scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${scopedProjectId} cannot access personas for ${projectId}`,
    )
  }
}

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null || raw === '') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === '1' || lower === 'true' || lower === 'yes') return true
  if (lower === '0' || lower === 'false' || lower === 'no') return false
  throw new HttpError(400, 'invalid_query', `Invalid boolean parameter value: ${raw}`)
}

function parseIntParam(raw: string | null, name: string): number | undefined {
  if (raw === null || raw === '') return undefined
  const num = Number(raw)
  if (!Number.isInteger(num) || num < 1) {
    throw new HttpError(400, 'invalid_query', `${name} must be a positive integer`)
  }
  return num
}

async function resolveBridgeCaller(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
  options: { isMutation?: boolean } = {},
): Promise<{ subject: string; projectId: string; actorId: string }> {
  enforceBridgeProjectScope(ctx, bridgeAuth, req, projectId)
  if (
    options.isMutation &&
    bridgeAuth.kind === 'project_lease' &&
    typeof ctx.store?.assertLeaseEpochForMutation === 'function'
  ) {
    await ctx.store.assertLeaseEpochForMutation(projectId, bridgeAuth.leaseEpoch)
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

export async function tryRouteBridgePersonas(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (pathname !== '/api/bridge/v1/personas' && !pathname.startsWith('/api/bridge/v1/personas/')) {
    return false
  }

  const bridgeAuth = ctx.auth.requireBridgeAuth(req)
  const svc = { config: ctx.config, store: ctx.store }

  // 1. GET /api/bridge/v1/personas
  if (pathname === '/api/bridge/v1/personas') {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const parsed = BridgePersonaListQuerySchema.parse({
      projectId: url.searchParams.get('projectId') ?? '',
      scope: url.searchParams.get('scope') || undefined,
      vertical: url.searchParams.get('vertical') || undefined,
      tag: url.searchParams.get('tag') || undefined,
      q: url.searchParams.get('q') || undefined,
      includeArchived: parseBoolParam(url.searchParams.get('includeArchived')) ?? false,
      limit: parseIntParam(url.searchParams.get('limit'), 'limit') ?? 50,
    })
    const caller = await resolveBridgeCaller(ctx, bridgeAuth, req, parsed.projectId)
    const result = await listPersonasService(svc, caller, parsed)
    sendJson(res, 200, result)
    return true
  }

  // 2. GET /api/bridge/v1/personas/bindings (MUST precede /:idOrSlug)
  if (pathname === '/api/bridge/v1/personas/bindings') {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const parsed = BridgePersonaBindingsQuerySchema.parse({
      projectId: url.searchParams.get('projectId') ?? '',
      targetType: url.searchParams.get('targetType') || undefined,
      targetId: url.searchParams.get('targetId') || undefined,
      relation: url.searchParams.get('relation') || undefined,
      includeBody: parseBoolParam(url.searchParams.get('includeBody')) ?? false,
    })
    const caller = await resolveBridgeCaller(ctx, bridgeAuth, req, parsed.projectId)
    const result = await listBindingsService(svc, caller, parsed)
    sendJson(res, 200, result)
    return true
  }

  // 3. POST /api/bridge/v1/personas/upsert
  if (pathname === '/api/bridge/v1/personas/upsert') {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const rawBody = await readJsonBody(req, MAX_PERSONA_BRIDGE_JSON_BYTES)
    const parsed = BridgePersonaUpsertRequestSchema.parse(rawBody)
    const caller = await resolveBridgeCaller(ctx, bridgeAuth, req, parsed.projectId, {
      isMutation: true,
    })
    const result = await upsertPersonaService(svc, caller, parsed)
    const status = parsed.mode === 'create' || parsed.mode === 'propose' ? 201 : 200
    sendJson(res, status, result)
    return true
  }

  // 4. POST /api/bridge/v1/personas/bind
  if (pathname === '/api/bridge/v1/personas/bind') {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const rawBody = await readJsonBody(req, 64 * 1024)
    const parsed = BridgePersonaBindRequestSchema.parse(rawBody)
    const caller = await resolveBridgeCaller(ctx, bridgeAuth, req, parsed.projectId, {
      isMutation: true,
    })
    const result = await bindPersonaService(svc, caller, parsed)
    sendJson(res, 200, result)
    return true
  }

  // 5. GET /api/bridge/v1/personas/:idOrSlug
  const itemMatch = pathname.match(/^\/api\/bridge\/v1\/personas\/([^/]+)$/)
  if (itemMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const idOrSlug = decodePathParam(itemMatch[1]!)
    const parsed = BridgePersonaGetQuerySchema.parse({
      projectId: url.searchParams.get('projectId') ?? '',
      idOrSlug,
      version: parseIntParam(url.searchParams.get('version'), 'version'),
      includeVersions: parseBoolParam(url.searchParams.get('includeVersions')) ?? false,
      diffFrom: parseIntParam(url.searchParams.get('diffFrom'), 'diffFrom'),
    })
    const caller = await resolveBridgeCaller(ctx, bridgeAuth, req, parsed.projectId)
    const result = await getPersonaService(svc, caller, parsed)
    sendJson(res, 200, result)
    return true
  }

  throw new HttpError(404, 'not_found', `Persona bridge route not found: ${method} ${pathname}`)
}
