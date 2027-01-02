// HTTP Routes for `AgentPulse` v1.0:
// - Bridge Plane (`/api/bridge/v1/projects/:projectId/pulses*`): `requireBridgeAuth` + `X-Bridge-Project-Id` guard
// - Operator Control Plane (`/api/operator/v1/pulses*`): `resolveOperatorPrincipal`, `X-Operator-Protocol-Version: v1`,
//   `Cache-Control: private, no-store`, and immutable `operator_audit_logs` on live mutations.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ZodError } from 'zod'
import {
  AgentPulseSourceSchema,
  AgentPulseStatusSchema,
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
  type AgentPulseSource,
  type AgentPulseStatus,
} from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../auth.ts'
import { loadAgentPulseConfig } from '../domains/pulse/pulse-config.ts'
import {
  cancelBridgePulse,
  createBridgePulse,
  getBridgePulse,
  listBridgePulses,
  listOperatorPulses,
  patchOperatorPulse,
} from '../domains/pulse/pulse-repo.ts'
import { startAgentPulseWorker, type AgentPulseWorker } from '../domains/pulse/pulse-worker.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'
import { resolveOperatorPrincipal } from './operator-control-plane.ts'

const BRIDGE_COLLECTION_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/pulses$/
const BRIDGE_ITEM_RE = /^\/api\/bridge\/v1\/projects\/([^/]+)\/pulses\/([^/]+)$/
const OPERATOR_ITEM_RE = /^\/api\/operator\/v1\/pulses\/([^/]+)$/

const OPERATOR_BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  [OPERATOR_PROTOCOL_VERSION_HEADER]: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
})

function enforceBridgeProjectScope(
  ctx: RouteContext,
  bridgeAuth: BridgeAuthContext,
  req: IncomingMessage,
  projectId: string,
): void {
  const scopedProjectId = ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'pulses')
  ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'pulses')
  if (scopedProjectId && scopedProjectId !== projectId) {
    throw new HttpError(
      403,
      'bridge_project_scope_mismatch',
      `Bridge caller scoped to ${scopedProjectId} cannot access pulses for ${projectId}`,
    )
  }
}

function parseCsvEnum<T extends string>(
  raw: string | null,
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  fieldName: string,
): T[] | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const out: T[] = []
  for (const part of trimmed.split(',').map((s) => s.trim()).filter(Boolean)) {
    const parsed = schema.safeParse(part)
    if (!parsed.success || !parsed.data) {
      throw new HttpError(400, 'invalid_query', `Invalid ${fieldName} filter: ${part}`)
    }
    out.push(parsed.data)
  }
  return out.length > 0 ? out : undefined
}

function parseLimitQuery(url: URL, max = 100): number | undefined {
  const raw = url.searchParams.get('limit')?.trim()
  if (!raw) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new HttpError(400, 'invalid_query', `limit must be an integer between 1 and ${max}`)
  }
  return n
}

export async function tryRouteBridgePulses(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const colMatch = pathname.match(BRIDGE_COLLECTION_RE)
  const itemMatch = colMatch ? null : pathname.match(BRIDGE_ITEM_RE)
  if (!colMatch && !itemMatch) return false

  const bridgeAuth = ctx.auth.requireBridgeAuth(req)
  const projectId = decodePathParam((colMatch ?? itemMatch)![1]!)
  enforceBridgeProjectScope(ctx, bridgeAuth, req, projectId)
  if (
    (method === 'POST' || method === 'DELETE') &&
    bridgeAuth.kind === 'project_lease' &&
    typeof ctx.store?.assertLeaseEpochForMutation === 'function'
  ) {
    await ctx.store.assertLeaseEpochForMutation(projectId, bridgeAuth.leaseEpoch)
  }

  const pulseConfig = ctx.agentPulseWorker?.pulseConfig ?? loadAgentPulseConfig(process.env)

  if (colMatch) {
    if (method === 'POST') {
      const rawBody = await readJsonBody(req, 64 * 1024)
      const result = await createBridgePulse(ctx.store.pool, projectId, rawBody, pulseConfig)
      if (!result.deduplicated && result.pulse.nextFireAt) {
        const dueMs = Date.parse(result.pulse.nextFireAt)
        if (Number.isFinite(dueMs) && dueMs <= Date.now() + 5_000) {
          ctx.agentPulseWorker?.nudge()
        }
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }

    if (method === 'GET') {
      const statuses = parseCsvEnum<AgentPulseStatus>(
        url.searchParams.get('status'),
        AgentPulseStatusSchema,
        'status',
      )
      const sources = parseCsvEnum<AgentPulseSource>(
        url.searchParams.get('source'),
        AgentPulseSourceSchema,
        'source',
      )
      const limit = parseLimitQuery(url, 100)
      const result = await listBridgePulses(ctx.store.pool, projectId, { statuses, sources, limit })
      sendJson(res, 200, result)
      return true
    }

    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (itemMatch) {
    const pulseId = decodePathParam(itemMatch[2]!)
    if (method === 'GET') {
      const result = await getBridgePulse(ctx.store.pool, projectId, pulseId)
      sendJson(res, 200, result)
      return true
    }
    if (method === 'DELETE') {
      const result = await cancelBridgePulse(ctx.store.pool, projectId, pulseId)
      sendJson(res, 200, result)
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  return false
}

function buildOperatorMeta(ctx: RouteContext) {
  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: ctx.config.container.id,
    appId: ctx.config.containerAppId,
  }
}

function sendOperatorPulseError(
  ctx: RouteContext,
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  if (status >= 500) ctx.accessGate.recordHttp5xx?.()
  sendJson(
    res,
    status,
    { ...buildOperatorMeta(ctx), error: { code, message, ...(details ? { details } : {}) } },
    { ...OPERATOR_BASE_HEADERS },
  )
}

export async function tryRouteOperatorPulses(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isList = pathname === '/api/operator/v1/pulses'
  const isTrigger = pathname === '/api/operator/v1/pulses/trigger'
  const itemMatch = !isList && !isTrigger ? pathname.match(OPERATOR_ITEM_RE) : null
  if (!isList && !isTrigger && !itemMatch) return false

  try {
    const principal = await resolveOperatorPrincipal(ctx, req)

    if (isList) {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const rawSource = url.searchParams.get('source')?.trim() || undefined
      const rawStatus = url.searchParams.get('status')?.trim() || undefined
      const source = rawSource ? AgentPulseSourceSchema.parse(rawSource) : undefined
      const status = rawStatus ? AgentPulseStatusSchema.parse(rawStatus) : undefined
      const limit = parseLimitQuery(url, 200)
      const data = await listOperatorPulses(ctx.store.pool, {
        subject: url.searchParams.get('subject')?.trim() || undefined,
        projectId: url.searchParams.get('projectId')?.trim() || undefined,
        source,
        status,
        cueKind: url.searchParams.get('cueKind')?.trim() || undefined,
        limit,
      })
      const workerStatus = ctx.agentPulseWorker?.getStatus() ?? {
        enabled: loadAgentPulseConfig(process.env).enabled,
        pollIntervalMs: 0,
        lastTickAt: null,
        activePackIds: ['platform-core-v1'],
      }
      sendJson(
        res,
        200,
        { ...buildOperatorMeta(ctx), ok: true, workerStatus, ...data },
        { ...OPERATOR_BASE_HEADERS },
      )
      return true
    }

    if (isTrigger) {
      if (method !== 'POST') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const rawBody = await readJsonBody(req, 64 * 1024)
      let ephemeralWorker: AgentPulseWorker | null = null
      const worker =
        ctx.agentPulseWorker ??
        (ephemeralWorker = startAgentPulseWorker({
          pool: ctx.store.pool,
          store: ctx.store,
          config: ctx.config,
          pulseConfig: { ...loadAgentPulseConfig(process.env), pollIntervalMs: 0 },
        }))
      try {
        const result = await worker.triggerOperatorPulse({
          principal,
          rawBody,
          containerId: ctx.config.container.id,
        })
        sendJson(
          res,
          result.dryRun || result.deduplicated ? 200 : 201,
          { ...buildOperatorMeta(ctx), ok: true, ...result },
          { ...OPERATOR_BASE_HEADERS },
        )
        return true
      } finally {
        if (ephemeralWorker) await ephemeralWorker.stop().catch(() => {})
      }
    }

    if (itemMatch) {
      if (method !== 'PATCH') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const pulseId = decodePathParam(itemMatch[1]!)
      const rawBody = await readJsonBody(req, 64 * 1024)
      const result = await patchOperatorPulse(ctx.store.pool, {
        principal,
        pulseId,
        rawBody,
        containerId: ctx.config.container.id,
      })
      sendJson(
        res,
        200,
        { ...buildOperatorMeta(ctx), ok: true, ...result },
        { ...OPERATOR_BASE_HEADERS },
      )
      return true
    }

    return false
  } catch (err) {
    if (res.headersSent) {
      try { res.end() } catch { /* ignore */ }
      return true
    }
    if (err instanceof HttpError) {
      sendOperatorPulseError(ctx, res, err.status, err.code, err.message, err.details)
      return true
    }
    if (err instanceof ZodError) {
      sendOperatorPulseError(
        ctx,
        res,
        400,
        'validation_error',
        err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
      )
      return true
    }
    sendOperatorPulseError(
      ctx,
      res,
      500,
      'internal_error',
      err instanceof Error ? err.message : String(err),
    )
    return true
  }
}
