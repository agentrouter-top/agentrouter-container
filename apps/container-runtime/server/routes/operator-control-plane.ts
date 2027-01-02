// Substrate Operator Control Plane v1 HTTP Router (`/api/operator/v1/*`).
// Security invariants:
//   - Mounted BEFORE `/api/container/v1/*` in `server/http.ts`.
//   - Hard privilege separation: strictly authenticates via `resolveOperatorPrincipal()`
//     (rejects `BRIDGE_TOKEN`, non-allowlisted sessions, guests, and empty OPERATOR_SUBJECTS with 403).
//   - EVERY response (2xx AND 4xx/5xx) sets `Cache-Control: private, no-store`,
//     `X-Content-Type-Options: nosniff`, `X-Operator-Protocol-Version: v1`, and stamps
//     `{ schemaVersion: 'v1', generatedAt, containerId, appId }`.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ZodError } from 'zod'
import {
  OPERATOR_AUDIT_ACTIONS,
  OPERATOR_AUDIT_TARGET_TYPES,
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
  OperatorProjectFilterStatusSchema,
  type OperatorAuditAction,
  type OperatorAuditTargetType,
  type OperatorProjectFilterStatus,
} from '@agentrouter-top/container-protocol'
import type { OperatorPrincipal } from '../auth.ts'
import { buildOperatorActivityDigest } from '../domains/operator/activity-digest.ts'
import { HttpError } from '../errors.ts'
import {
  computeIsGuest,
  decodePathParam,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const OPERATOR_BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  [OPERATOR_PROTOCOL_VERSION_HEADER]: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
})

function buildEnvelopeMeta(ctx: RouteContext) {
  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: ctx.config.container.id,
    appId: ctx.config.containerAppId,
  }
}

function parseOptionalIntQuery(
  url: URL,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = url.searchParams.get(name)?.trim()
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new HttpError(
      400,
      'validation_error',
      `Query parameter "${name}" must be an integer between ${min} and ${max}`,
    )
  }
  return num
}

function parseOptionalBoolQuery(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name)?.trim().toLowerCase()
  if (!raw) return undefined
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new HttpError(
    400,
    'validation_error',
    `Query parameter "${name}" must be "true" or "false"`,
  )
}

function parseOptionalIsoQuery(url: URL, name: string): string | undefined {
  const raw = url.searchParams.get(name)?.trim()
  if (!raw) return undefined
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw new HttpError(
      400,
      'validation_error',
      `Query parameter "${name}" must be a valid ISO-8601 timestamp`,
    )
  }
  return new Date(ms).toISOString()
}

export async function resolveOperatorPrincipal(
  ctx: RouteContext,
  req: IncomingMessage,
): Promise<OperatorPrincipal> {
  return ctx.auth.resolveOperatorPrincipal(req, {
    operatorSubjects: ctx.config.operatorSubjects,
    computeIsGuest: (identity) => computeIsGuest(ctx, identity),
  })
}

function sendOperatorError(
  ctx: RouteContext,
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (status >= 500) {
    ctx.accessGate.recordHttp5xx?.()
  }
  sendJson(
    res,
    status,
    {
      ...buildEnvelopeMeta(ctx),
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
    },
    {
      ...OPERATOR_BASE_HEADERS,
      ...(extraHeaders ?? {}),
    },
  )
}

export async function tryRouteOperatorControlPlane(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (pathname !== '/api/operator/v1' && !pathname.startsWith('/api/operator/v1/')) {
    return false
  }

  try {
    const principal = await resolveOperatorPrincipal(ctx, req)
    const envCtx = {
      containerId: ctx.config.container.id,
      appId: ctx.config.containerAppId,
    }

    // 1. GET /api/operator/v1/fleet/live
    if (pathname === '/api/operator/v1/fleet/live') {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const activeWindowMinutes = parseOptionalIntQuery(url, 'activeWindowMinutes', 1, 1440)
      const windowMinutes = parseOptionalIntQuery(url, 'windowMinutes', 5, 1440)
      const body = await ctx.store.operator.getFleetLive({
        config: ctx.config,
        accessGate: ctx.accessGate,
        buildHash: ctx.getBuildHash(),
        draining: ctx.isDraining ? ctx.isDraining() : false,
        uptimeSeconds: ctx.getUptimeSeconds ? ctx.getUptimeSeconds() : Math.floor(process.uptime()),
        activeSseConnections: ctx.activeSseCleanups.size,
        checkHealth: () => ctx.store.checkHealth(),
        query: { activeWindowMinutes, windowMinutes },
      })
      sendJson(res, 200, body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 1b. GET /api/operator/v1/activity/digest
    if (pathname === '/api/operator/v1/activity/digest') {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const hours = parseOptionalIntQuery(url, 'hours', 1, 168)
      const projectId = url.searchParams.get('projectId')?.trim() || undefined
      const subject = url.searchParams.get('subject')?.trim() || undefined
      const limit = parseOptionalIntQuery(url, 'limit', 1, 100)
      const maxMessagesPerProject = parseOptionalIntQuery(url, 'maxMessagesPerProject', 1, 50)
      const body = await buildOperatorActivityDigest(
        ctx.store.pool,
        { ...envCtx, executorOnlineTtlMs: ctx.config.executorOnlineTtlMs },
        {
          hours,
          projectId,
          subject,
          limit,
          maxMessagesPerProject,
        },
      )
      sendJson(res, 200, body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 2. GET /api/operator/v1/audit (and alias /api/operator/v1/audit-logs)
    if (pathname === '/api/operator/v1/audit' || pathname === '/api/operator/v1/audit-logs') {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const limit = parseOptionalIntQuery(url, 'limit', 1, 200)
      const beforeSeq = parseOptionalIntQuery(url, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER)
      const offset = parseOptionalIntQuery(url, 'offset', 0, 1_000_000)
      const actor = url.searchParams.get('actor')?.trim() || undefined
      const rawAction = url.searchParams.get('action')?.trim() || undefined
      const rawTargetType = url.searchParams.get('targetType')?.trim() || undefined
      const targetId = url.searchParams.get('targetId')?.trim() || undefined
      const since = parseOptionalIsoQuery(url, 'since')
      const until = parseOptionalIsoQuery(url, 'until')

      let action: OperatorAuditAction | undefined
      if (rawAction) {
        if (!(OPERATOR_AUDIT_ACTIONS as readonly string[]).includes(rawAction)) {
          throw new HttpError(400, 'validation_error', `Invalid action filter: ${rawAction}`)
        }
        action = rawAction as OperatorAuditAction
      }

      let targetType: OperatorAuditTargetType | undefined
      if (rawTargetType) {
        if (!(OPERATOR_AUDIT_TARGET_TYPES as readonly string[]).includes(rawTargetType)) {
          throw new HttpError(400, 'validation_error', `Invalid targetType filter: ${rawTargetType}`)
        }
        targetType = rawTargetType as OperatorAuditTargetType
      }

      const body = await ctx.store.operator.listAuditLogs(envCtx, {
        limit,
        beforeSeq,
        offset,
        actor,
        action,
        targetType,
        targetId,
        since,
        until,
      })
      sendJson(res, 200, body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 2b. GET /api/operator/v1/users?q=&limit=
    if (pathname === '/api/operator/v1/users') {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const q = url.searchParams.get('q')?.trim() || undefined
      const limit = parseOptionalIntQuery(url, 'limit', 1, 100)
      const body = await ctx.store.operator.listUsers(envCtx, { q, limit })
      sendJson(res, 200, body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 2c. GET /api/operator/v1/projects?subject=&status=&q=&includeArchived=&limit=
    if (pathname === '/api/operator/v1/projects') {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const subject = url.searchParams.get('subject')?.trim() || undefined
      const q = url.searchParams.get('q')?.trim() || undefined
      const includeArchived = parseOptionalBoolQuery(url, 'includeArchived')
      const limit = parseOptionalIntQuery(url, 'limit', 1, 200)
      const rawStatus = url.searchParams.get('status')?.trim()
      let statuses: OperatorProjectFilterStatus[] | undefined
      if (rawStatus) {
        const parts = rawStatus
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        const validated: OperatorProjectFilterStatus[] = []
        for (const part of parts) {
          const parsed = OperatorProjectFilterStatusSchema.safeParse(part)
          if (!parsed.success) {
            throw new HttpError(400, 'validation_error', `Invalid status filter: ${part}`)
          }
          validated.push(parsed.data)
        }
        if (validated.length > 0) statuses = validated
      }
      const body = await ctx.store.operator.listProjects(envCtx, {
        subject,
        statuses,
        q,
        includeArchived,
        limit,
      })
      sendJson(res, 200, body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 3. GET /api/operator/v1/users/:subject/pulse
    const pulseMatch = pathname.match(/^\/api\/operator\/v1\/users\/([^/]+)\/pulse$/)
    if (pulseMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const subject = decodePathParam(pulseMatch[1]!)
      const projectLimit = parseOptionalIntQuery(url, 'projectLimit', 1, 100)
      const includeArchived = parseOptionalBoolQuery(url, 'includeArchived')
      const gateWindowHours = parseOptionalIntQuery(url, 'gateWindowHours', 1, 168)
      const signalLimit = parseOptionalIntQuery(url, 'signalLimit', 1, 50)
      const deliverableLimit = parseOptionalIntQuery(url, 'deliverableLimit', 1, 50)

      const body = await ctx.store.operator.getUserPulse({
        subject,
        config: ctx.config,
        accessGate: ctx.accessGate,
        getProjectQuota: (subj, isGuest, isExplicitOperator) =>
          ctx.store.getProjectQuotaForAccess({
            subject: subj,
            isGuest,
            isOperator: isExplicitOperator,
            isExplicitOperator,
          }),
        query: {
          projectLimit,
          includeArchived,
          gateWindowHours,
          signalLimit,
          deliverableLimit,
        },
      })
      sendJson(res, 200, body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 4. POST /api/operator/v1/users/:subject/credits/grant
    const grantMatch = pathname.match(/^\/api\/operator\/v1\/users\/([^/]+)\/credits\/grant$/)
    if (grantMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const subject = decodePathParam(grantMatch[1]!)
      const rawBody = await readJsonBody(req)
      const result = await ctx.store.operator.grantOrAdjustUserCredits({
        principal,
        subject,
        rawBody,
        envCtx,
      })
      ctx.businessSyncReporter.notifyMutation()
      sendJson(res, result.status, result.body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 5. PATCH /api/operator/v1/users/:subject/overrides
    const overridesMatch = pathname.match(/^\/api\/operator\/v1\/users\/([^/]+)\/overrides$/)
    if (overridesMatch) {
      if (method !== 'PATCH') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const subject = decodePathParam(overridesMatch[1]!)
      const rawBody = await readJsonBody(req)
      const result = await ctx.store.operator.patchUserOverrides({
        principal,
        accessGate: ctx.accessGate,
        subject,
        rawBody,
        envCtx,
      })
      ctx.businessSyncReporter.notifyMutation()
      sendJson(res, result.status, result.body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    // 6. PATCH /api/operator/v1/projects/:projectId/control
    const controlMatch = pathname.match(/^\/api\/operator\/v1\/projects\/([^/]+)\/control$/)
    if (controlMatch) {
      if (method !== 'PATCH') {
        throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
      }
      const projectId = decodePathParam(controlMatch[1]!)
      const rawBody = await readJsonBody(req)
      const result = await ctx.store.operator.controlProject({
        principal,
        accessGate: ctx.accessGate,
        projectId,
        rawBody,
        envCtx,
      })
      ctx.businessSyncReporter.notifyMutation()
      sendJson(res, result.status, result.body, { ...OPERATOR_BASE_HEADERS })
      return true
    }

    sendOperatorError(
      ctx,
      res,
      404,
      'not_found',
      `Operator route not found: ${method} ${pathname}`,
    )
    return true
  } catch (err) {
    if (res.headersSent) {
      try {
        res.end()
      } catch {
        // ignore
      }
      return true
    }
    if (err instanceof HttpError) {
      const extraHeaders: Record<string, string> = {}
      const retryAfter = err.details?.retryAfterSeconds
      if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
        extraHeaders['Retry-After'] = String(Math.ceil(retryAfter))
      }
      sendOperatorError(ctx, res, err.status, err.code, err.message, err.details, extraHeaders)
      return true
    }
    if (err instanceof ZodError) {
      sendOperatorError(
        ctx,
        res,
        400,
        'validation_error',
        err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
      )
      return true
    }
    const message = err instanceof Error ? err.message : String(err)
    sendOperatorError(ctx, res, 500, 'internal_error', message)
    return true
  }
}
