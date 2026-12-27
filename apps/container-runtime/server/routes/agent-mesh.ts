// HTTP routes for Universal Agent-to-Agent Event Mesh (`AgentEvents`):
// - Bridge / Operator plane (`/api/bridge/v1/mesh/*`) with strict PR #97 token privilege separation
// - Customer same-tenant peer-link management (`/api/container/v1/mesh/links*`)
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  MeshDeliveryStatusSchema,
  parseEndpointUri,
  type MeshDeliveryStatus,
} from '@agentrouter-top/container-protocol'
import {
  ackMeshDelivery,
  createMeshPeerLink,
  deleteMeshPeerLink,
  listMeshDeliveries,
  listMeshPeerLinks,
  listMeshPeers,
  sendMeshMessage,
} from '../domains/signals/agent-mesh-repo.ts'
import type { MeshCallerAuth } from '../domains/signals/mesh-acl.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  headerStr,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const MESH_DELIVERY_ACK_RE = /^\/api\/bridge\/v1\/mesh\/deliveries\/([^/]+)\/ack$/
const CUSTOMER_MESH_LINK_ITEM_RE = /^\/api\/container\/v1\/mesh\/links\/([^/]+)$/

function resolveBridgeOrOperatorCaller(ctx: RouteContext, req: IncomingMessage): MeshCallerAuth {
  const opEval = ctx.auth.isExplicitOperatorTokenRequest(req)
  if (opEval.matched) {
    return {
      kind: 'operator',
      actorId: `token:${opEval.actorLabel}`,
    }
  }
  if (ctx.auth.isBridgeRequest(req)) {
    return {
      kind: 'bridge',
      actorId: headerStr(req, 'x-agent-id')?.trim() || 'bridge',
      scopedProjectId: headerStr(req, 'x-bridge-project-id')?.trim() || null,
    }
  }
  throw new HttpError(401, 'unauthorized', 'Bridge or Operator token required')
}

function parseDeliveriesQuery(url: URL): {
  toUri?: string
  projectId?: string
  statuses?: MeshDeliveryStatus[]
  afterSeq?: number
  limit?: number
} {
  const query: {
    toUri?: string
    projectId?: string
    statuses?: MeshDeliveryStatus[]
    afterSeq?: number
    limit?: number
  } = {}

  const toUri = url.searchParams.get('toUri')?.trim()
  if (toUri) query.toUri = toUri

  const projectId = url.searchParams.get('projectId')?.trim()
  if (projectId) query.projectId = projectId.slice(0, 128)

  const rawStatus = url.searchParams.get('status')?.trim()
  if (rawStatus) {
    const statuses: MeshDeliveryStatus[] = []
    for (const part of rawStatus.split(',').map((s) => s.trim()).filter(Boolean)) {
      const parsed = MeshDeliveryStatusSchema.safeParse(part)
      if (!parsed.success) {
        throw new HttpError(400, 'invalid_query', `Invalid mesh delivery status: ${part}`)
      }
      statuses.push(parsed.data)
    }
    if (statuses.length > 0) query.statuses = statuses
  }

  const rawAfterSeq = url.searchParams.get('afterSeq')?.trim()
  if (rawAfterSeq !== undefined && rawAfterSeq !== '') {
    const n = Number(rawAfterSeq)
    if (!Number.isInteger(n) || n < 0) {
      throw new HttpError(400, 'invalid_query', 'afterSeq must be a non-negative integer')
    }
    query.afterSeq = n
  }

  const rawLimit = url.searchParams.get('limit')?.trim()
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit)
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 200')
    }
    query.limit = n
  }

  return query
}

/**
 * Handles `/api/bridge/v1/mesh/*` routes. Mounted BEFORE the generic `/api/bridge/v1` catch-all
 * so explicit `OPERATOR_TOKEN`/`ADMIN_TOKEN` callers can authenticate cleanly alongside `BRIDGE_TOKEN`,
 * while strict sender privilege separation blocks `BRIDGE_TOKEN` from spoofing `agent://platform/*`.
 */
export async function tryRouteBridgeMesh(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isSend = pathname === '/api/bridge/v1/mesh/send'
  const isPeers = pathname === '/api/bridge/v1/mesh/peers'
  const isDeliveries = pathname === '/api/bridge/v1/mesh/deliveries'
  const ackMatch = pathname.match(MESH_DELIVERY_ACK_RE)

  if (!isSend && !isPeers && !isDeliveries && !ackMatch) {
    return false
  }

  const caller = resolveBridgeOrOperatorCaller(ctx, req)

  if (isSend) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const rawBody = await readJsonBody(req, 256 * 1024)
    const result = await sendMeshMessage(ctx.store.pool, rawBody, {
      caller,
      eventsBus: ctx.store.eventsBus,
      sameTenantPolicy: ctx.config.meshSameTenantPolicy,
      pairRateLimitPerMin: ctx.config.meshRateLimitPairPerMin,
      defaultActorId: caller.actorId ?? undefined,
    })
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  if (isPeers) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const projectId = url.searchParams.get('projectId')?.trim()
    if (!projectId) {
      throw new HttpError(400, 'missing_project_id', 'Query parameter projectId is required')
    }
    if (caller.kind === 'bridge' && caller.scopedProjectId && projectId !== caller.scopedProjectId) {
      throw new HttpError(
        403,
        'mesh_project_scope_mismatch',
        `Bridge caller scoped to ${caller.scopedProjectId} cannot list peers for ${projectId}`,
      )
    }
    const result = await listMeshPeers(ctx.store.pool, projectId, {
      sameTenantPolicy: ctx.config.meshSameTenantPolicy,
    })
    sendJson(res, 200, result)
    return true
  }

  if (isDeliveries) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const query = parseDeliveriesQuery(url)
    if (caller.kind === 'bridge' && caller.scopedProjectId) {
      if (query.projectId && query.projectId !== caller.scopedProjectId) {
        throw new HttpError(
          403,
          'mesh_project_scope_mismatch',
          `Bridge caller scoped to ${caller.scopedProjectId} cannot query deliveries for ${query.projectId}`,
        )
      }
      if (query.toUri) {
        const parsedTo = parseEndpointUri(query.toUri)
        if (parsedTo.kind !== 'project_agent' || parsedTo.projectId !== caller.scopedProjectId) {
          throw new HttpError(
            403,
            'mesh_project_scope_mismatch',
            `Bridge caller scoped to ${caller.scopedProjectId} cannot query deliveries for ${query.toUri}`,
          )
        }
      }
      query.projectId = caller.scopedProjectId
    }
    const result = await listMeshDeliveries(ctx.store.pool, query)
    sendJson(res, 200, result)
    return true
  }

  if (ackMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const deliveryId = decodePathParam(ackMatch[1]!)
    const rawBody = await readJsonBody(req)
    const result = await ackMeshDelivery(ctx.store.pool, deliveryId, rawBody, {
      scopedProjectId: caller.kind === 'bridge' ? caller.scopedProjectId : null,
    })
    sendJson(res, 200, result)
    return true
  }

  return false
}

/**
 * Handles customer-owned same-tenant peer links (`/api/container/v1/mesh/links*`).
 */
export async function tryRouteCustomerMesh(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isCollection = pathname === '/api/container/v1/mesh/links'
  const itemMatch = pathname.match(CUSTOMER_MESH_LINK_ITEM_RE)

  if (!isCollection && !itemMatch) {
    return false
  }

  if (isCollection) {
    if (method === 'GET') {
      const result = await listMeshPeerLinks(ctx.store.pool, customer.subject)
      sendJson(res, 200, result)
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req)
      if (typeof ctx.store?.evaluateAccountEntitlement === 'function') {
        const existing = await listMeshPeerLinks(ctx.store.pool, customer.subject)
        const activeLinks = existing.links.filter((l) => l.enabled)
        const rawObj =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
            ? (rawBody as Record<string, unknown>)
            : null
        const candidateSrcUri =
          typeof rawObj?.sourceProjectId === 'string'
            ? `agent://project/${rawObj.sourceProjectId}/${typeof rawObj.sourceRole === 'string' ? rawObj.sourceRole : '*'}`
            : null
        const candidateTgtUri =
          typeof rawObj?.targetProjectId === 'string'
            ? `agent://project/${rawObj.targetProjectId}/${typeof rawObj.targetRole === 'string' ? rawObj.targetRole : '*'}`
            : null
        const isUpsertOfExisting =
          Boolean(candidateSrcUri && candidateTgtUri) &&
          activeLinks.some(
            (l) => l.sourceUri === candidateSrcUri && l.targetUri === candidateTgtUri,
          )
        if (!isUpsertOfExisting) {
          const { resolved, decision } = await ctx.store.evaluateAccountEntitlement({
            subject: customer.subject,
            isGuest: customer.isGuest,
            isExplicitOperator: customer.isExplicitOperator,
            key: 'peerAgentContactsLimit',
            currentUsage: activeLinks.length,
          })
          if (!decision.allowed) {
            sendJson(res, 403, {
              error: 'entitlement_required',
              code: 'entitlement_required',
              featureKey: 'peerAgentContactsLimit',
              currentUsage: activeLinks.length,
              limit: decision.currentValue,
              currentPlanId: resolved.planId,
              currentPlanName: resolved.planName,
              requiredPlanId: decision.requiredPlanId,
              requiredPlanName: decision.requiredPlanName,
              upgradeSuggested: decision.upgradeSuggested,
              message: ctx.store.formatEntitlementBlockedMessage(decision),
            })
            return true
          }
        }
      }
      const result = await createMeshPeerLink(
        ctx.store.pool,
        customer.subject,
        rawBody,
        customer.subject,
      )
      sendJson(res, 201, result)
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  if (itemMatch) {
    if (method !== 'DELETE') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const linkId = decodePathParam(itemMatch[1]!)
    const result = await deleteMeshPeerLink(ctx.store.pool, customer.subject, linkId)
    sendJson(res, 200, result)
    return true
  }

  return false
}
