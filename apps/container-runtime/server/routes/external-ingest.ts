// HTTP Routes for Universal External Information Source Endpoints & Built-In `url_ingest`:
// - `POST /api/container/v1/ingest/url` (and V5 alias `POST /api/ingest/url`) — rate-limited 10/min/subject
// - `GET/POST /api/container/v1/external-endpoints`
// - `GET/PATCH/DELETE /api/container/v1/external-endpoints/:id`
// - `GET /api/container/v1/external-ingest/batches`
// Strict customer authentication + tenant isolation; NEVER exposes ciphertext or secret tokens.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../../packages/container-protocol/src/external-ingest.ts'
import { isAuthorizedOperator } from '../auth.ts'
import type { ExternalIngestDomain } from '../domains/external-ingest/index.ts'
import { HttpError } from '../errors.ts'
import {
  computeIsGuest,
  decodePathParam,
  isSubjectWechatBindEligible,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

export type ExternalIngestRouteContext = RouteContext & {
  externalIngest?: ExternalIngestDomain
}

export interface ExternalIngestRateLimiter {
  checkAndConsume(subject: string, nowMs?: number): void
  reset(): void
}

const ENDPOINT_ID_RE = /^\/api(?:\/container\/v1)?\/external-endpoints\/([^/]+)$/

/** Bounded sliding-window per-subject rate limiter (default 10 URL ingests / 60s). */
export function createSubjectSlidingRateLimiter(
  maxPerWindow: number = EXTERNAL_INGEST_DEFAULTS.URL_INGEST_RATE_LIMIT_PER_MIN,
  windowMs = 60_000,
): ExternalIngestRateLimiter {
  const buckets = new Map<string, number[]>()

  return {
    checkAndConsume(subject: string, nowMs = Date.now()) {
      const cutoff = nowMs - windowMs
      const existing = buckets.get(subject)
      const recent = existing ? existing.filter((ts) => ts > cutoff) : []

      if (recent.length >= maxPerWindow) {
        const oldest = recent[0] ?? nowMs
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000))
        buckets.set(subject, recent)
        throw new HttpError(
          429,
          'rate_limited',
          `URL ingest rate limit exceeded (max ${maxPerWindow} per minute)`,
          { retryAfterSeconds, limit: maxPerWindow, windowSeconds: Math.round(windowMs / 1000) },
        )
      }

      recent.push(nowMs)
      buckets.set(subject, recent)

      // Cap map memory footprint under high unique subject churn
      if (buckets.size > 10_000) {
        for (const [key, list] of buckets.entries()) {
          if (list.length === 0 || list[list.length - 1]! <= cutoff) {
            buckets.delete(key)
          }
          if (buckets.size <= 8_000) break
        }
      }
    },
    reset() {
      buckets.clear()
    },
  }
}

const defaultUrlIngestLimiter = createSubjectSlidingRateLimiter()

async function resolveCustomerIdentityForExternalIngest(
  ctx: RouteContext,
  req: IncomingMessage,
): Promise<CustomerRouteIdentity> {
  const { auth, config, store } = ctx
  const identity = await auth.requireCustomerIdentity(req)
  const subject = identity.subject
  const isGuest = await computeIsGuest(ctx, identity)
  const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects, {
    workspaceAccess: store.getWorkspaceAccess(),
    authMode: auth.authMode,
  })
  const isExplicitOperator = Boolean(
    !isGuest && !subject.startsWith('gst_') && config.operatorSubjects.includes(subject),
  )
  return {
    identity,
    subject,
    isGuest,
    isOperator,
    isExplicitOperator,
    access: { subject, isOperator, isGuest, isExplicitOperator },
  }
}

function parsePositiveIntQuery(raw: string | null, fallback: number, max: number): number {
  if (!raw || !raw.trim()) return fallback
  const n = Number(raw.trim())
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new HttpError(400, 'invalid_query', `Query limit must be an integer between 1 and ${max}`)
  }
  return n
}

function resolveDomain(
  ctx: ExternalIngestRouteContext,
  domainOverride?: ExternalIngestDomain,
): ExternalIngestDomain {
  const domain = domainOverride ?? ctx.externalIngest
  if (!domain) {
    throw new HttpError(
      503,
      'external_ingest_unavailable',
      'External ingest service is not enabled on this server',
    )
  }
  return domain
}

/**
 * Route dispatcher matching `apps/container-runtime/server/routes/*` conventions.
 * Handles:
 * - `POST /api/container/v1/ingest/url` & V5 alias `POST /api/ingest/url`
 * - `GET/POST /api/container/v1/external-endpoints`
 * - `GET/PATCH/DELETE /api/container/v1/external-endpoints/:id`
 * - `GET /api/container/v1/external-ingest/batches`
 */
export async function tryRouteExternalIngest(
  ctx: ExternalIngestRouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  options: {
    domain?: ExternalIngestDomain
    rateLimiter?: ExternalIngestRateLimiter
  } = {},
): Promise<boolean> {
  const isUrlIngest = pathname === '/api/container/v1/ingest/url' || pathname === '/api/ingest/url'
  const isEndpointsCollection =
    pathname === '/api/container/v1/external-endpoints' || pathname === '/api/external-endpoints'
  const endpointIdMatch = pathname.match(ENDPOINT_ID_RE)
  const isBatchesCollection = pathname === '/api/container/v1/external-ingest/batches'

  if (!isUrlIngest && !isEndpointsCollection && !endpointIdMatch && !isBatchesCollection) {
    return false
  }

  if (ctx.auth.isBridgeRequest(req)) {
    throw new HttpError(
      401,
      'bridge_token_forbidden',
      'Customer authentication is required for external ingest endpoints',
    )
  }

  const domain = resolveDomain(ctx, options.domain)
  const customer = await resolveCustomerIdentityForExternalIngest(ctx, req)

  // Ineligible / zero-balance guests cannot register persistent external endpoints or invoke outbound URL fetches
  const eligible = await isSubjectWechatBindEligible(ctx, customer.identity, customer.isGuest)
  if (!eligible) {
    throw new HttpError(
      403,
      'guest_forbidden',
      'Authenticated customer account is required for external ingest operations',
    )
  }

  // 1. Built-in SSRF-hardened `url_ingest`
  if (isUrlIngest) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const limiter = options.rateLimiter ?? defaultUrlIngestLimiter
    limiter.checkAndConsume(customer.subject)

    const rawBody = await readJsonBody(req, 64 * 1024)
    if (
      rawBody &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      typeof (rawBody as Record<string, unknown>).projectId === 'string' &&
      String((rawBody as Record<string, unknown>).projectId).trim()
    ) {
      await ctx.store.getProjectOrThrow(
        String((rawBody as Record<string, unknown>).projectId).trim(),
        customer.access,
      )
    }

    const result = await domain.ingestUrl(customer.subject, rawBody)
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  // 2. External Endpoints Collection
  if (isEndpointsCollection) {
    if (method === 'GET') {
      const endpoints = await domain.listEndpoints(customer.subject)
      sendJson(res, 200, { endpoints })
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req, 64 * 1024)
      const rawObj =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : null
      if (
        rawObj?.kind === 'wechat_ilink' &&
        typeof ctx.store?.evaluateAccountEntitlement === 'function'
      ) {
        const existingList = await domain.listEndpoints(customer.subject)
        const activeWechatCount = existingList.filter((e) => e.kind === 'wechat_ilink').length
        const { resolved, decision } = await ctx.store.evaluateAccountEntitlement({
          subject: customer.subject,
          isGuest: customer.isGuest,
          isExplicitOperator: customer.isExplicitOperator,
          key: 'wechatChannelsLimit',
          currentUsage: activeWechatCount,
        })
        if (!decision.allowed) {
          sendJson(res, 403, {
            error: 'entitlement_required',
            code: 'entitlement_required',
            featureKey: 'wechatChannelsLimit',
            currentUsage: activeWechatCount,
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
      try {
        const created = await domain.createEndpoint(customer.subject, rawBody)
        sendJson(res, 201, { endpoint: created })
      } catch (err) {
        if (err instanceof HttpError && err.code === 'entitlement_required') {
          sendJson(res, 403, {
            error: 'entitlement_required',
            code: 'entitlement_required',
            ...(err.details ?? {}),
            message: err.message,
          })
          return true
        }
        throw err
      }
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  // 3. Single External Endpoint (`GET` / `PATCH` / `DELETE`)
  if (endpointIdMatch) {
    const endpointId = decodePathParam(endpointIdMatch[1]!)
    if (method === 'GET') {
      const endpoint = await domain.getEndpoint(customer.subject, endpointId)
      sendJson(res, 200, { endpoint })
      return true
    }
    if (method === 'PATCH') {
      const rawBody = await readJsonBody(req, 64 * 1024)
      const endpoint = await domain.updateEndpoint(customer.subject, endpointId, rawBody)
      sendJson(res, 200, { endpoint })
      return true
    }
    if (method === 'DELETE') {
      const revoked = await domain.revokeEndpoint(customer.subject, endpointId)
      sendJson(res, 200, revoked)
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  // 4. External Ingest Batches Listing
  if (isBatchesCollection) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const endpointId = url.searchParams.get('endpointId')?.trim() || undefined
    const targetProjectId = url.searchParams.get('targetProjectId')?.trim() || undefined
    const limit = parsePositiveIntQuery(url.searchParams.get('limit'), 50, 200)
    const batches = await domain.listBatches(customer.subject, {
      endpointId,
      targetProjectId,
      limit,
    })
    sendJson(res, 200, { batches })
    return true
  }

  return false
}

/**
 * Convenience factory creating a bound route handler for `http.ts` or isolated HTTP tests.
 */
export function registerExternalIngestRoutes(
  domain: ExternalIngestDomain,
  options: { rateLimiter?: ExternalIngestRateLimiter } = {},
) {
  return (
    ctx: RouteContext,
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> =>
    tryRouteExternalIngest(ctx, method, pathname, url, req, res, {
      domain,
      rateLimiter: options.rateLimiter,
    })
}
