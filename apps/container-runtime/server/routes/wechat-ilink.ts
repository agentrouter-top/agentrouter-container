// Authenticated Customer-Only HTTP Routes for WeChat ClawBot iLink QR Bind
// AND Bridge-Only Outbound External Channel Reply Route:
// - `POST /api/container/v1/external-endpoints/wechat/qr-start` (plus V5 alias `/api/external-endpoints/wechat/qr-start`)
// - `GET  /api/container/v1/external-endpoints/wechat/qr-status/:sessionId` (plus V5 alias `/api/external-endpoints/wechat/qr-status/:sessionId`)
// - `POST /api/bridge/v1/external-endpoints/:endpointId/reply` (Bridge-authenticated outbound Agent -> WeChat reply)
// Strict security guarantees:
// - Rejects Bridge tokens with `401` and unauthenticated requests with `401` on customer routes.
// - Rejects ineligible/zero-balance guest accounts with `403 guest_forbidden`.
// - Strict per-subject session ownership (`403` on cross-tenant poll) & per-channel reply isolation (`403`).
// - Fail-closed `503` when production credential vault master key is unset.
// - ZERO plaintext or ciphertext secrets ever returned in responses.
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ExternalIngestDomain } from '../domains/external-ingest/index.ts'
import { HttpError } from '../errors.ts'
import {
  createSubjectSlidingRateLimiter,
  type ExternalIngestRateLimiter,
  type ExternalIngestRouteContext,
} from './external-ingest.ts'
import {
  computeIsGuest,
  decodePathParam,
  headerStr,
  isSubjectWechatBindEligible,
  readJsonBody,
  sendJson,
  type RouteContext,
} from './helpers.ts'

const QR_START_PATHS = new Set([
  '/api/container/v1/external-endpoints/wechat/qr-start',
  '/api/external-endpoints/wechat/qr-start',
])

const QR_STATUS_RE =
  /^\/api(?:\/container\/v1)?\/external-endpoints\/wechat\/qr-status\/([^/]+)$/

const BRIDGE_EXTERNAL_REPLY_RE = /^\/api\/bridge\/v1\/external-endpoints\/([^/]+)\/reply$/

const defaultWechatQrStartLimiter = createSubjectSlidingRateLimiter(15, 60_000)
const defaultWechatQrStatusLimiter = createSubjectSlidingRateLimiter(60, 60_000)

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

function attachClientDisconnectAbort(
  req: IncomingMessage,
  res: ServerResponse,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => {
    if (!res.writableEnded) {
      controller.abort(new Error('client_disconnected'))
    }
  }
  req.once('aborted', onAbort)
  res.once('close', onAbort)
  return {
    signal: controller.signal,
    cleanup: () => {
      req.removeListener('aborted', onAbort)
      res.removeListener('close', onAbort)
    },
  }
}

export async function tryRouteWechatIlink(
  ctx: ExternalIngestRouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  options: {
    domain?: ExternalIngestDomain
    qrStartRateLimiter?: ExternalIngestRateLimiter
    qrStatusRateLimiter?: ExternalIngestRateLimiter
  } = {},
): Promise<boolean> {
  const isQrStart = QR_START_PATHS.has(pathname)
  const statusMatch = pathname.match(QR_STATUS_RE)

  if (!isQrStart && !statusMatch) {
    return false
  }

  // Hard boundary: Bridge tokens are NEVER permitted on customer WeChat bind endpoints (`401`).
  if (ctx.auth.isBridgeRequest(req)) {
    throw new HttpError(
      401,
      'bridge_token_forbidden',
      'Customer authentication is required for WeChat binding endpoints',
    )
  }

  const domain = resolveDomain(ctx, options.domain)
  const identity = await ctx.auth.requireCustomerIdentity(req)
  const eligible = await isSubjectWechatBindEligible(ctx, identity)
  if (!eligible) {
    throw new HttpError(
      403,
      'guest_forbidden',
      'Authenticated customer account is required to bind WeChat',
    )
  }
  const ownerSubject = identity.subject

  if (isQrStart) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const limiter = options.qrStartRateLimiter ?? defaultWechatQrStartLimiter
    limiter.checkAndConsume(ownerSubject)

    const rawBody = await readJsonBody(req, 32 * 1024)
    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : null
    const rebindEndpointId =
      typeof rawObj?.rebindEndpointId === 'string' && rawObj.rebindEndpointId.trim()
        ? rawObj.rebindEndpointId.trim()
        : null
    if (rebindEndpointId) {
      const targetEndpoint = await domain.getEndpoint(ownerSubject, rebindEndpointId)
      if (targetEndpoint.kind !== 'wechat_ilink') {
        throw new HttpError(
          400,
          'invalid_rebind_endpoint',
          `Endpoint ${rebindEndpointId} is not a WeChat channel`,
        )
      }
      if (targetEndpoint.status === 'revoked') {
        throw new HttpError(
          409,
          'endpoint_revoked',
          `WeChat channel ${rebindEndpointId} has been revoked and cannot be rebound`,
        )
      }
    } else if (typeof ctx.store?.evaluateAccountEntitlement === 'function') {
      const existingList = await domain.listEndpoints(ownerSubject)
      const activeWechatCount = existingList.filter((e) => e.kind === 'wechat_ilink').length
      const isGuest = await computeIsGuest(ctx, identity)
      const isExplicitOperator =
        !isGuest && !ownerSubject.startsWith('gst_') && ctx.config.operatorSubjects.includes(ownerSubject)
      const { resolved, decision } = await ctx.store.evaluateAccountEntitlement({
        subject: ownerSubject,
        isGuest,
        isExplicitOperator,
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

    const { signal, cleanup } = attachClientDisconnectAbort(req, res)
    try {
      const started = await domain.startWechatQrSession(ownerSubject, rawBody, signal)
      sendJson(res, 201, started)
    } finally {
      cleanup()
    }
    return true
  }

  if (statusMatch) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const statusLimiter = options.qrStatusRateLimiter ?? defaultWechatQrStatusLimiter
    statusLimiter.checkAndConsume(ownerSubject)

    const sessionId = decodePathParam(statusMatch[1]!)
    const verifyCode = url.searchParams.get('verifyCode')?.trim() || undefined
    if (verifyCode && !/^[A-Za-z0-9]{1,32}$/.test(verifyCode)) {
      throw new HttpError(400, 'invalid_verify_code', 'Invalid verifyCode query parameter')
    }

    const { signal, cleanup } = attachClientDisconnectAbort(req, res)
    try {
      const result = await domain.pollWechatQrStatus(ownerSubject, sessionId, {
        verifyCode,
        signal,
      })
      sendJson(res, 200, result)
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
    } finally {
      cleanup()
    }
    return true
  }

  return false
}

/**
 * Bridge-authenticated outbound channel reply route:
 * `POST /api/bridge/v1/external-endpoints/:endpointId/reply`
 * Strictly verifies Bridge auth (`requireBridgeAuth`), optional `X-Bridge-Project-Id` scope,
 * cross-tenant ownership, 24h WeChat `context_token` window, rate limits, and idempotency.
 */
export async function tryRouteBridgeExternalChannelReply(
  ctx: ExternalIngestRouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: { domain?: ExternalIngestDomain } = {},
): Promise<boolean> {
  const match = pathname.match(BRIDGE_EXTERNAL_REPLY_RE)
  if (!match) return false

  const bridgeAuth = ctx.auth.requireBridgeAuth(req)
  if (method !== 'POST') {
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  const domain = resolveDomain(ctx, options.domain)
  const endpointId = decodePathParam(match[1]!)
  const rawBody = await readJsonBody(req, 64 * 1024)
  const scopedProjectId = ctx.auth.resolveScopedProjectId(
    bridgeAuth,
    req,
    'external channel reply',
  )
  if (
    bridgeAuth.kind === 'project_lease' &&
    typeof ctx.store?.assertLeaseEpochForMutation === 'function'
  ) {
    await ctx.store.assertLeaseEpochForMutation(bridgeAuth.projectId, bridgeAuth.leaseEpoch)
  }

  // Use authoritative PUBLIC_BASE_URL when configured; when unset (local dev/tests),
  // strictly validate X-Forwarded-Proto (http/https only) and derive host from req.headers.host
  // (NEVER trusting spoofable X-Forwarded-Host headers for outbound WeChat share URLs!).
  let publicBaseUrl: string | undefined = ctx.config.publicBaseUrl?.trim() || undefined
  if (!publicBaseUrl) {
    const rawFwdProto = headerStr(req, 'x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    if (rawFwdProto && rawFwdProto !== 'http' && rawFwdProto !== 'https') {
      throw new HttpError(400, 'invalid_public_base_url', 'Invalid X-Forwarded-Proto header')
    }
    const rawFwdHost = headerStr(req, 'x-forwarded-host')?.split(',')[0]?.trim()
    if (rawFwdHost && !/^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/.test(rawFwdHost)) {
      throw new HttpError(400, 'invalid_public_base_url', 'Invalid X-Forwarded-Host header')
    }
    const directHost = req.headers.host?.trim()
    if (directHost) {
      publicBaseUrl = `${rawFwdProto || 'http'}://${directHost}`
    }
  }

  const result = await domain.replyExternalChannel({
    endpointId,
    rawBody,
    scopedProjectId,
    publicBaseUrl,
  })
  sendJson(res, 200, result)
  return true
}

export function registerWechatIlinkRoutes(
  domain: ExternalIngestDomain,
  options: {
    qrStartRateLimiter?: ExternalIngestRateLimiter
    qrStatusRateLimiter?: ExternalIngestRateLimiter
  } = {},
) {
  return (
    ctx: RouteContext,
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> =>
    tryRouteWechatIlink(ctx, method, pathname, url, req, res, {
      domain,
      qrStartRateLimiter: options.qrStartRateLimiter,
      qrStatusRateLimiter: options.qrStatusRateLimiter,
    })
}
