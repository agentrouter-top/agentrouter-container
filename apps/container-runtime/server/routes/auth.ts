import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ABP_PROTOCOL_VERSION,
  ModelTokenRequestSchema,
  estimateContainerPricing,
} from '@agentrouter-top/container-protocol'
import { isAuthorizedOperator, type CustomerIdentity } from '../auth.ts'
import {
  buildOidcErrorRedirectLocation,
  mapOidcCallbackErrorCode,
} from '../domains/auth/oidc-helpers.ts'
import { resolveEffectiveReleaseMode } from '../config.ts'
import {
  loadSubjectAutoReleaseOverride,
  resolveSubjectEffectiveReleaseModeWithOverride,
} from '../domains/operator/operator-overrides-query.ts'
import { HttpError } from '../errors.ts'
import {
  DevSessionBodySchema,
  RedeemInviteBodySchema,
  computeIsGuest,
  isSubjectWechatBindEligible,
  readJsonBody,
  resolveRequestBaseUrl,
  resolveWechatVaultConfigured,
  sendJson,
  type RouteContext,
} from './helpers.ts'

export async function handleRedeemInvite(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { config, auth, accessGate } = ctx
    const identity = await auth.requireCustomerIdentity(req)
    const isGuest = await computeIsGuest(ctx, identity)
    const body = RedeemInviteBodySchema.parse(await readJsonBody(req))
    const redeemed = await accessGate.redeemInviteCode(identity.subject, body.code)
    const isExplicitOperator = Boolean(
      identity && !isGuest && !identity.subject.startsWith('gst_') && config.operatorSubjects.includes(identity.subject),
    )
    const aiAccess = await accessGate.evaluateAccess({
      subject: identity.subject,
      isGuest,
      isOperator: isExplicitOperator,
    })
    sendJson(res, 200, { ...redeemed, aiAccess })
}

export async function tryRoutePublicAuth(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, auth, accessGate } = ctx
    if (method === 'GET' && pathname === '/api/container/v1/definition') {
      sendJson(res, 200, {
        container: config.container,
        catalog: config.catalog,
        pricingEstimate: estimateContainerPricing(config.container, config.catalog),
        limits: {
          maxUploadBytes: config.maxUploadBytes,
          maxProjectStorageBytes: config.maxProjectStorageBytes,
        },
      })
      return true
    }

    if (method === 'GET' && pathname === '/api/container/v1/catalog') {
      sendJson(res, 200, {
        protocolVersion: ABP_PROTOCOL_VERSION,
        catalog: config.catalog,
        container: config.container,
        pricingEstimate: estimateContainerPricing(config.container, config.catalog),
      })
      return true
    }

    if (method === 'GET' && pathname === '/api/container/v1/me') {
      const identity = await auth.resolveCustomerIdentity(req)
      const isGuest = await computeIsGuest(ctx, identity)
      const workspaceAccess = store.getWorkspaceAccess()
      const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects, {
        workspaceAccess,
        authMode: auth.authMode,
      })
      const isExplicitOperator = Boolean(
        identity &&
          !isGuest &&
          !identity.subject.startsWith('gst_') &&
          config.operatorSubjects.includes(identity.subject),
      )
      const aiAccess = await accessGate.evaluateAccess({
        subject: identity?.subject ?? null,
        isGuest,
        isOperator: isExplicitOperator,
      })
      const entitlements = await store.resolveAccountEntitlements({
        subject: identity?.subject ?? null,
        isGuest,
        isExplicitOperator,
      })
      const runtimeEntitlements = identity?.subject
        ? await store.resolveRuntimeEntitlementsForSubject({
            subject: identity.subject,
            isGuest,
            isExplicitOperator,
          })
        : {
            planId: entitlements.planId,
            planName: entitlements.planName,
            collaborationModes: [
              'single',
              ...(Array.isArray(entitlements.values.collaborationModes)
                ? entitlements.values.collaborationModes.map(String)
                : ['teamwork']),
            ],
            liveTeamBoard: entitlements.values.liveTeamBoard === true,
            swarmUpgradePlanName:
              entitlements.upgradeTargets.collaborationModes?.byValue?.swarm?.planName ??
              entitlements.upgradeTargets.collaborationModes?.planName ??
              null,
            reserveEffortLevel: store.resolveLaneQuotaPolicy().policy.reserveEffortLevel ?? 'medium',
            reserveEffortApplyStrategy:
              store.resolveLaneQuotaPolicy().policy.reserveEffortApplyStrategy ??
              'prompt_only_no_respawn',
          }
      const dbAutoRelease = identity?.subject
        ? await loadSubjectAutoReleaseOverride(store.pool, identity.subject)
        : null
      const effectiveDeliveryReleaseMode = identity?.subject
        ? resolveSubjectEffectiveReleaseModeWithOverride({
            dbAutoRelease,
            globalDeliveryReleaseMode: config.deliveryReleaseMode,
            autoReleaseSubjects: config.autoReleaseSubjects,
            subject: identity.subject,
          })
        : resolveEffectiveReleaseMode(config, identity?.subject)
      const wechatBindEligible = await isSubjectWechatBindEligible(ctx, identity, isGuest)
      const wechatVaultConfigured = resolveWechatVaultConfigured(ctx)
      sendJson(res, 200, {
        authenticated: Boolean(identity),
        subject: identity?.subject ?? null,
        name: identity?.name ?? null,
        isGuest,
        isOperator,
        isExplicitOperator,
        wechatBindEligible,
        wechatVaultConfigured,
        deliveryReleaseMode: effectiveDeliveryReleaseMode,
        maxUploadBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        voiceTranscribeEnabled: config.asrEnabled,
        meetingCaptureEnabled: Boolean(
          config.asrEnabled &&
            config.container.audioIngest?.enabled !== false &&
            (isExplicitOperator || entitlements.values.meetingCaptureEnabled !== false),
        ),
        aiAccess,
        entitlements,
        runtimeEntitlements,
        reserveEffortLevel: runtimeEntitlements.reserveEffortLevel,
        billingAuthorityMode: config.billingAuthorityMode,
        entitlementDefinitions: store.getEntitlementDefinitions(),
        workspaceAccess,
        authMode: auth.authMode,
        oidcLoginUrl: auth.getOidcLoginUrl(),
      })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/redeem-invite') {
      await handleRedeemInvite(ctx, req, res)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/guest') {
      if (auth.authMode !== 'local_account' && auth.authMode !== 'dev_header') {
        throw new HttpError(
          403,
          'guest_disabled',
          'Guest sessions are only enabled in local_account or dev_header mode',
        )
      }
      const existing = await auth.resolveCustomerIdentity(req)
      if (existing) {
        sendJson(res, 200, {
          authenticated: true,
          subject: existing.subject,
          name: existing.name,
          isGuest: await computeIsGuest(ctx, existing),
          authMode: auth.authMode,
        })
        return true
      }
      const guestSubject = `gst_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const guestName = '访客客户'
      await store.ensurePersonalBillingAccount(guestSubject, guestName)
      const setCookie = auth.createSessionCookieHeader(guestSubject, guestName)
      sendJson(
        res,
        201,
        {
          authenticated: true,
          subject: guestSubject,
          name: guestName,
          isGuest: true,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/session') {
      if (auth.authMode !== 'dev_header') {
        throw new HttpError(
          403,
          'dev_session_disabled',
          'Direct session creation is only enabled when AUTH_MODE=dev_header',
        )
      }
      const body = DevSessionBodySchema.parse(await readJsonBody(req))
      const setCookie = auth.createSessionCookieHeader(body.subject, body.name)
      sendJson(
        res,
        200,
        {
          authenticated: true,
          subject: body.subject,
          name: body.name ?? body.subject,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/register') {
      if (auth.authMode !== 'local_account') {
        throw new HttpError(
          403,
          'local_account_disabled',
          'Local account registration is only enabled when AUTH_MODE=local_account',
        )
      }
      const frontdoorPrimitive = config.container.primitives.find((p) => p.id === 'frontdoor')
      if (frontdoorPrimitive?.config?.allowSelfSignup === false) {
        throw new HttpError(
          403,
          'self_signup_disabled',
          '当前工作台未开放自助注册，请使用已授权的操作员账号登录',
        )
      }
      const existing = await auth.resolveCustomerIdentity(req)
      const guestSubject =
        existing?.source === 'session_cookie' && existing.subject.startsWith('gst_')
          ? existing.subject
          : null
      const account = await store.registerLocalAccount(await readJsonBody(req), guestSubject)
      await store.ensurePersonalBillingAccount(account.subject, account.name)
      const setCookie = auth.createSessionCookieHeader(account.subject, account.name)
      sendJson(
        res,
        201,
        {
          authenticated: true,
          subject: account.subject,
          username: account.username,
          name: account.name,
          isGuest: false,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/login') {
      if (auth.authMode !== 'local_account') {
        throw new HttpError(
          403,
          'local_account_disabled',
          'Local account login is only enabled when AUTH_MODE=local_account',
        )
      }
      const account = await store.loginLocalAccount(await readJsonBody(req))
      const setCookie = auth.createSessionCookieHeader(account.subject, account.name)
      sendJson(
        res,
        200,
        {
          authenticated: true,
          subject: account.subject,
          username: account.username,
          name: account.name,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/logout') {
      sendJson(res, 200, { authenticated: false }, { 'Set-Cookie': auth.clearSessionCookieHeader() })
      return true
    }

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

    if (method === 'GET' && pathname === '/api/container/v1/auth/oidc/callback') {
      if (auth.authMode !== 'oidc' || !auth.oidc?.clientId) {
        throw new HttpError(400, 'oidc_login_unavailable', 'OIDC callback is not configured')
      }
      const redirectOidcError = (errorCode: string): true => {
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
        return redirectOidcError(mapOidcCallbackErrorCode({ providerError }))
      }
      const code = url.searchParams.get('code')?.trim() ?? ''
      const state = url.searchParams.get('state')?.trim() ?? ''
      if (!code || !state) {
        return redirectOidcError('oidc_invalid_callback')
      }
      try {
        const { setCookies, returnTo } = await auth.handleOidcCallback(req, code, state)
        res.writeHead(302, {
          Location: returnTo,
          'Set-Cookie': setCookies,
          'Cache-Control': 'no-store',
        })
        res.end()
        return true
      } catch (err) {
        if (err instanceof HttpError && err.code === 'oidc_login_unavailable') {
          throw err
        }
        return redirectOidcError(mapOidcCallbackErrorCode({ err }))
      }
    }

    if (method === 'POST' && pathname === '/api/container/v1/model-tokens') {
      const opEval = auth.isExplicitOperatorTokenRequest(req)
      const isOperatorToken = opEval.matched && !opEval.isBridgeToken
      const isBridge = auth.isBridgeRequest(req) && !(opEval.isBridgeToken && opEval.hadExplicitTokenHeader)
      let identity: CustomerIdentity | null = null
      let isGuest = false
      let isExplicitOperator = false
      if (!isBridge && !isOperatorToken) {
        if (opEval.hadExplicitTokenHeader) {
          throw new HttpError(401, 'unauthorized', 'Invalid operator or admin token')
        }
        identity = await auth.requireCustomerIdentity(req)
        isGuest = await computeIsGuest(ctx, identity)
        isExplicitOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects, {
          workspaceAccess: store.getWorkspaceAccess(),
          authMode: auth.authMode,
        })
      }
      const body = ModelTokenRequestSchema.parse(await readJsonBody(req))
      const modelComputeEnabled = config.container.primitives.some(
        (p) => p.id === 'model_compute' && p.enabled,
      )
      if (!modelComputeEnabled) {
        throw new HttpError(
          403,
          'primitive_disabled',
          'Primitive "model_compute" is disabled for this container',
        )
      }
      if (!isBridge && !isOperatorToken && !isExplicitOperator) {
        if (isGuest || identity?.subject.startsWith('gst_')) {
          throw new HttpError(
            403,
            'guest_model_token_forbidden',
            'Guest sessions cannot retrieve shared model gateway credentials',
          )
        }
        throw new HttpError(
          403,
          'model_token_operator_required',
          'Shared model gateway credentials are restricted to authenticated bridge and operator callers',
        )
      }
      if (!config.modelGateway) {
        throw new HttpError(
          503,
          'model_compute_not_configured',
          'Model compute gateway is not configured on this runtime',
        )
      }
      if (
        body.model &&
        config.modelGateway.allowedModels.length > 0 &&
        !config.modelGateway.allowedModels.includes(body.model)
      ) {
        throw new HttpError(
          403,
          'model_not_allowed',
          `Requested model "${body.model}" is not in allowedModels`,
        )
      }
      sendJson(
        res,
        200,
        {
          baseUrl: config.modelGateway.baseUrl,
          apiKey: config.modelGateway.apiKey,
          allowedModels: config.modelGateway.allowedModels,
        },
        { 'Cache-Control': 'no-store' },
      )
      return true
    }

  return false
}
