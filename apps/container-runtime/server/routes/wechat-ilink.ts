// Authenticated Customer-Only HTTP Routes for WeChat ClawBot iLink QR Bind:
// - `POST /api/container/v1/external-endpoints/wechat/qr-start` (plus V5 alias `/api/external-endpoints/wechat/qr-start`)
// - `GET  /api/container/v1/external-endpoints/wechat/qr-status/:sessionId` (plus V5 alias `/api/external-endpoints/wechat/qr-status/:sessionId`)
// Strict security guarantees:
// - Rejects Bridge tokens with `401` and unauthenticated requests with `401`.
// - Rejects guest accounts with `403`.
// - Strict per-subject session ownership (`403` on cross-tenant poll).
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
  const isGuest = await computeIsGuest(ctx, identity)
  if (isGuest) {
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
    } finally {
      cleanup()
    }
    return true
  }

  return false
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
