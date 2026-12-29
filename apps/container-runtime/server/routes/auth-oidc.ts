// OIDC interactive login, signin.agentrouter.top AuthRequest start, callback (navigation & JSON), and back-channel logout.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  buildOidcErrorRedirectLocation,
  mapOidcCallbackErrorCode,
} from '../domains/auth/oidc-helpers.ts'
import { HttpError } from '../errors.ts'
import { headerStr, readRawBody, sendJson, type RouteContext } from './helpers.ts'

const OidcStartBodySchema = z.object({
  returnTo: z.string().max(1024).optional(),
  return_to: z.string().max(1024).optional(),
  fresh: z.boolean().optional(),
  silent: z.boolean().optional(),
  prompt: z.enum(['none', 'login', 'consent', 'select_account']).optional(),
  maxAge: z.number().int().nonnegative().max(86_400 * 365).optional(),
  max_age: z.number().int().nonnegative().max(86_400 * 365).optional(),
})

function wantsJsonCallbackResponse(req: IncomingMessage, url: URL): boolean {
  if (url.searchParams.get('format') === 'json') return true
  if (headerStr(req, 'x-requested-with')?.trim().toLowerCase() === 'fetch') return true
  const accept = (headerStr(req, 'accept') ?? '').toLowerCase()
  return accept.includes('application/json') && !accept.includes('text/html')
}

async function readOptionalJsonObject(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown>> {
  const raw = Buffer.from(await readRawBody(req, maxBytes)).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

async function extractLogoutToken(req: IncomingMessage): Promise<string> {
  const raw = Buffer.from(await readRawBody(req, 64 * 1024)).toString('utf8').trim()
  if (!raw) return ''
  const contentType = (headerStr(req, 'content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      return typeof parsed?.logout_token === 'string' ? parsed.logout_token.trim() : ''
    } catch {
      return ''
    }
  }
  return new URLSearchParams(raw).get('logout_token')?.trim() ?? ''
}

export async function tryRouteOidcAuth(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { auth } = ctx

  if (method === 'GET' && pathname === '/api/container/v1/auth/oidc/login') {
    const rawReturnTo = url.searchParams.get('returnTo') ?? url.searchParams.get('return_to')
    const { redirectUrl, setCookie } = await auth.buildOidcLoginRedirect(req, rawReturnTo)
    res.writeHead(302, {
      Location: redirectUrl,
      'Set-Cookie': setCookie,
      'Cache-Control': 'no-store',
    })
    res.end()
    return true
  }

  if (method === 'POST' && pathname === '/api/container/v1/auth/oidc/start') {
    const body = OidcStartBodySchema.parse(await readOptionalJsonObject(req))
    if ((body.silent === true || body.prompt === 'none') && !auth.hasSharedSigninHint(req)) {
      const signinInterfaceUrl = auth.getSigninInterfaceUrl()
      if (!signinInterfaceUrl || !auth.oidc?.clientId) {
        throw new HttpError(400, 'oidc_login_unavailable', 'OIDC sign-in interface is not configured')
      }
      sendJson(
        res,
        200,
        {
          skipped: true,
          reason: 'no_signin_hint',
          authRequest: null,
          signinInterfaceUrl,
        },
        {
          'Cache-Control': 'no-store',
          Vary: 'Cookie',
        },
      )
      return true
    }
    const started = await auth.startOidcAuthRequest(req, {
      returnTo: body.returnTo ?? body.return_to,
      fresh: body.fresh,
      prompt: body.prompt,
      maxAge: body.maxAge ?? body.max_age,
    })
    sendJson(
      res,
      200,
      {
        authRequest: started.authRequest,
        signinInterfaceUrl: started.signinInterfaceUrl,
      },
      {
        'Set-Cookie': started.setCookie,
        'Cache-Control': 'no-store',
      },
    )
    return true
  }

  if (method === 'GET' && pathname === '/api/container/v1/auth/oidc/callback') {
    if (auth.authMode !== 'oidc' || !auth.oidc?.clientId) {
      throw new HttpError(400, 'oidc_login_unavailable', 'OIDC callback is not configured')
    }
    const jsonMode = wantsJsonCallbackResponse(req, url)
    const respondOidcError = (errorCode: string, status = 400): true => {
      if (jsonMode) {
        sendJson(
          res,
          status,
          { error: { code: errorCode, message: 'OIDC sign-in callback failed' } },
          {
            'Set-Cookie': auth.clearOidcTransactionCookieHeader(),
            'Cache-Control': 'no-store',
          },
        )
        return true
      }
      res.writeHead(302, {
        Location: buildOidcErrorRedirectLocation(errorCode),
        'Set-Cookie': auth.clearOidcTransactionCookieHeader(),
        'Cache-Control': 'no-store',
      })
      res.end()
      return true
    }

    const providerError = url.searchParams.get('error')?.trim()
    if (providerError) {
      return respondOidcError(mapOidcCallbackErrorCode({ providerError }), 400)
    }
    const code = url.searchParams.get('code')?.trim() ?? ''
    const state = url.searchParams.get('state')?.trim() ?? ''
    if (!code || !state) {
      return respondOidcError('oidc_invalid_callback', 400)
    }
    try {
      const completed = await auth.handleOidcCallback(req, code, state)
      if (jsonMode) {
        sendJson(
          res,
          200,
          {
            ok: true,
            authenticated: true,
            subject: completed.subject,
            name: completed.name,
            returnTo: completed.returnTo,
          },
          {
            'Set-Cookie': completed.setCookies,
            'Cache-Control': 'no-store',
          },
        )
        return true
      }
      res.writeHead(302, {
        Location: completed.returnTo,
        'Set-Cookie': completed.setCookies,
        'Cache-Control': 'no-store',
      })
      res.end()
      return true
    } catch (err) {
      if (err instanceof HttpError && err.code === 'oidc_login_unavailable') {
        throw err
      }
      const status = err instanceof HttpError && err.status === 401 ? 401 : 400
      return respondOidcError(mapOidcCallbackErrorCode({ err }), status)
    }
  }

  if (method === 'POST' && pathname === '/api/container/v1/auth/oidc/backchannel-logout') {
    if (auth.authMode !== 'oidc') {
      throw new HttpError(400, 'oidc_login_unavailable', 'OIDC back-channel logout is not configured')
    }
    const logoutToken = await extractLogoutToken(req)
    if (!logoutToken) {
      sendJson(
        res,
        400,
        { error: { code: 'invalid_logout_token', message: 'Missing logout_token' } },
        { 'Cache-Control': 'no-store' },
      )
      return true
    }
    try {
      await auth.handleOidcBackchannelLogout(logoutToken)
    } catch (err) {
      const code = err instanceof HttpError ? err.code : 'invalid_logout_token'
      const message = err instanceof HttpError ? err.message : 'OIDC logout_token verification failed'
      sendJson(res, 400, { error: { code, message } }, { 'Cache-Control': 'no-store' })
      return true
    }
    sendJson(res, 200, { ok: true }, { 'Cache-Control': 'no-store' })
    return true
  }

  return false
}
