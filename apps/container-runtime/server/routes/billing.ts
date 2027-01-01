import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleStoreBillingWebhookWithDedupe } from '../domains/billing/store-billing-webhook-dedupe.ts'
import {
  STORE_HEADER_APP_ID,
  STORE_HEADER_DELIVERY_ID,
  STORE_HEADER_IDEMPOTENCY_KEY,
  STORE_HEADER_SIGNATURE_256,
  STORE_HEADER_TIMESTAMP,
  handleStoreEntitlementWebhook,
  reconcileStoreEntitlementOrder,
} from '../domains/billing/store-entitlement-receiver.ts'
import { HttpError } from '../errors.ts'
import {
  CreateTopUpOrderBodySchema,
  buildEpayCheckoutUrl,
  epayMoneyCents,
  epayVerify,
} from '../payment.ts'
import {
  DevSimulatedCheckoutBodySchema,
  GrantCreditsBodySchema,
  computeIsGuest,
  decodePathParam,
  headerStr,
  readJsonBody,
  readRawBody,
  resolveRequestBaseUrl,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

export async function tryRoutePreAuthBilling(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, auth } = ctx
    if (method === 'GET' && pathname === '/api/container/v1/billing/plans') {
      const identity = await auth.resolveCustomerIdentity(req)
      const isGuest = await computeIsGuest(ctx, identity)
      const isExplicitOperator = Boolean(
        identity &&
          !isGuest &&
          !identity.subject.startsWith('gst_') &&
          config.operatorSubjects.includes(identity.subject),
      )
      const entitlements = await store.resolveAccountEntitlements({
        subject: identity?.subject ?? null,
        isGuest,
        isExplicitOperator,
      })
      const billingSnapshot = identity?.subject
        ? await store.getBillingSnapshot(identity.subject, {
            isGuest,
            isExplicitOperator,
          })
        : null
      const returnUrl = config.publicBaseUrl || (req?.headers ? resolveRequestBaseUrl(req) : '')
      const creditsPerYuan = config.container?.pricingPolicy?.creditsPerYuan ?? 100
      const localPlans = store.getEntitlementPlans()
      const useStoreCatalog =
        config.billingAuthorityMode === 'platform_shared' ||
        (config.billingAuthorityMode === 'hybrid' && localPlans.length === 0)
      const liveCatalog = useStoreCatalog
        ? await store.billingAuthority?.getLiveStoreCatalog?.({
            subject: identity?.subject ?? null,
            isGuest,
            returnUrl,
            creditsPerYuan,
          }) ?? null
        : null
      const allowWalletDraw =
        config.storeBilling?.allowWalletDraw !== false &&
        (billingSnapshot
          ? billingSnapshot.wallet.allowWalletDraw !== false
          : store.billingAuthority?.isWalletDrawAllowed?.() !== false)
      const storeCheckout =
        store.billingAuthority?.getCheckoutLinks?.({ returnUrl, allowWalletDraw }) ?? null
      sendJson(res, 200, {
        billingMode: config.container?.pricingPolicy?.billingMode ?? 'outcome_hybrid',
        billingAuthorityMode: config.billingAuthorityMode,
        allowWalletDraw,
        monthlyPassOnly: !allowWalletDraw,
        currency: config.container?.pricingPolicy?.currency ?? 'CNY',
        creditsPerYuan,
        catalogSource: liveCatalog ? 'store_live' : 'local',
        plans: liveCatalog ? liveCatalog.plans : localPlans,
        planCatalog: liveCatalog ? liveCatalog.planCatalog : store.getPlanCatalog(),
        entitlementDefinitions: store.getEntitlementDefinitions(),
        defaultEntitlements: store.getDefaultEntitlements(),
        entitlements,
        billingSnapshot,
        ...(storeCheckout ? { storeCheckout } : {}),
      })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/store-events') {
      const rawBytes = await readRawBody(req, 1024 * 1024)
      const rawBody = Buffer.from(rawBytes).toString('utf8')
      const outcome = await handleStoreBillingWebhookWithDedupe({
        rawBody,
        eventIdHeader: headerStr(req, 'x-agentrouter-event-id'),
        timestampHeader: headerStr(req, 'x-agentrouter-timestamp'),
        signatureHeader: headerStr(req, 'x-agentrouter-signature'),
        webhookSecret: config.storeBilling?.webhookSecret,
        replayWindowSeconds: config.storeBilling?.webhookReplayWindowSeconds ?? 300,
        pool: store.pool,
        invalidateStoreAccountCache: (account) => store.billingAuthority?.invalidateStoreAccountCache?.(account),
        reconcileBillingAccount: (billingAccountId) => store.reconcileBlockedProjectsForBillingAccount(billingAccountId),
        reconcileSubjectFallback: (subject) => store.reconcileBlockedProjectsForSubject(subject),
      })
      sendJson(res, 200, outcome)
      return true
    }

    if (
      method === 'POST' &&
      (pathname === '/api/container/v1/billing/store-entitlements' ||
        pathname === '/api/container/v1/billing/store-entitlements/grant')
    ) {
      const rawBytes = await readRawBody(req, 1024 * 1024)
      const rawBody = Buffer.from(rawBytes).toString('utf8')
      const entCfg = store.billingAuthority.getStoreEntitlementWebhookConfig()
      const outcome = await handleStoreEntitlementWebhook({
        rawBody,
        signatureHeader: headerStr(req, STORE_HEADER_SIGNATURE_256),
        timestampHeader: headerStr(req, STORE_HEADER_TIMESTAMP),
        idempotencyKeyHeader: headerStr(req, STORE_HEADER_IDEMPOTENCY_KEY),
        appIdHeader: headerStr(req, STORE_HEADER_APP_ID),
        deliveryIdHeader: headerStr(req, STORE_HEADER_DELIVERY_ID),
        webhookSecret: entCfg.webhookSecret,
        expectedAppId: entCfg.appId,
        enforceAppId: entCfg.enforceAppId,
        maxSkewSeconds: entCfg.maxSkewSeconds,
        pool: store.pool,
        catalogEntries: store.getPlanCatalog(),
        invalidateStoreAccountCache: (account) =>
          store.billingAuthority?.invalidateStoreAccountCache?.(account),
        reconcileBillingAccount: (billingAccountId) =>
          store.reconcileBlockedProjectsForBillingAccount(billingAccountId),
      })
      sendJson(res, 200, outcome)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/store-entitlements/reconcile') {
      auth.requireOperatorAuth(req)
      const body = (await readJsonBody(req)) as Record<string, unknown>
      const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : ''
      if (!orderId) {
        throw new HttpError(400, 'invalid_order_id', 'orderId is required')
      }
      const outcome = await reconcileStoreEntitlementOrder(orderId, {
        pool: store.pool,
        storeClient: store.platformStoreClient,
        storeBaseUrl: config.storeBilling?.baseUrl,
        appId: config.storeBilling?.appId || config.containerAppId,
        appSecret: config.storeBilling?.appSecret,
        timeoutMs: config.storeBilling?.snapshotTimeoutMs,
        catalogEntries: store.getPlanCatalog(),
        invalidateStoreAccountCache: (account) =>
          store.billingAuthority?.invalidateStoreAccountCache?.(account),
        reconcileBillingAccount: (billingAccountId) =>
          store.reconcileBlockedProjectsForBillingAccount(billingAccountId),
      })
      sendJson(res, 200, outcome)
      return true
    }

    if (method === 'GET' && pathname === '/api/container/v1/payments/epay/notify') {
      if (!config.epay) {
        throw new HttpError(503, 'epay_not_configured', 'Epay gateway is not configured')
      }
      const query: Record<string, string> = {}
      for (const [k, v] of url.searchParams.entries()) {
        query[k] = v
      }
      if (!epayVerify(query, config.epay.key)) {
        throw new HttpError(400, 'invalid_signature', 'Epay callback signature verification failed')
      }
      if (query.pid !== config.epay.pid) {
        throw new HttpError(400, 'invalid_pid', 'Epay merchant pid mismatch')
      }
      if (query.trade_status !== 'TRADE_SUCCESS') {
        throw new HttpError(400, 'invalid_trade_status', 'Epay trade_status is not TRADE_SUCCESS')
      }
      const outTradeNo = query.out_trade_no?.trim() ?? ''
      const paidFen = epayMoneyCents(query.money ?? '')
      if (!outTradeNo || paidFen === null) {
        throw new HttpError(400, 'invalid_notify_params', 'Missing out_trade_no or invalid money')
      }

      await store.completeEpayTopUpOrder({
        outTradeNo,
        paidFen,
        tradeNo: query.trade_no?.trim() || undefined,
      })

      const okBody = Buffer.from('success', 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(okBody.byteLength),
      })
      res.end(okBody)
      return true
    }


    if (method === 'POST' && pathname === '/api/container/v1/credits/grant') {
      auth.requireOperatorAuth(req)
      const body = GrantCreditsBodySchema.parse(await readJsonBody(req))
      const result = await store.grantCredits(body)
      sendJson(res, 201, result)
      return true
    }

    // Privileged operator/admin project quota bonus grant endpoint (guarded strictly by OPERATOR_TOKEN or ADMIN_TOKEN)
    const quotaGrantMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/quota-grant$/)
    if (method === 'POST' && quotaGrantMatch) {
      auth.requireOperatorAuth(req)
      const projectId = decodePathParam(quotaGrantMatch[1]!)
      const result = await store.grantProjectQuotaBonus(projectId, await readJsonBody(req))
      sendJson(res, 200, result)
      return true
    }


    if (method === 'POST' && pathname === '/api/container/v1/credits/topup') {
      if (auth.isExplicitOperatorTokenRequest(req).isBridgeToken) {
        throw new HttpError(
          403,
          'operator_forbidden',
          'Bridge tokens are forbidden on credit top-up endpoints (OPERATOR_TOKEN or ADMIN_TOKEN required)',
        )
      }
      const allowSelfTopup = auth.authMode === 'dev_header' && config.allowDevSelfTopup
      if (!allowSelfTopup) {
        auth.requireOperatorAuth(req)
        const rawBody = (await readJsonBody(req)) as Record<string, unknown>
        const bodySubject = typeof rawBody.subject === 'string' ? rawBody.subject.trim() : ''
        const fallbackIdentity = bodySubject ? null : await auth.resolveCustomerIdentity(req)
        const targetSubject = bodySubject || fallbackIdentity?.subject || ''
        if (!targetSubject) {
          throw new HttpError(400, 'invalid_subject', 'subject is required for credit top-up')
        }
        const result = await store.topUpCredits(targetSubject, rawBody)
        sendJson(res, 201, result)
        return true
      }
      const identity = await auth.requireCustomerIdentity(req)
      const result = await store.topUpCredits(identity.subject, await readJsonBody(req))
      sendJson(res, 201, result)
      return true
    }

    // Unified organization wallet top-up: supports strict operator/admin grant OR org owner/admin dev simulated top-up
    const orgTopUpMatch = pathname.match(/^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/topup$/)
    if (method === 'POST' && orgTopUpMatch) {
      const orgId = decodePathParam(orgTopUpMatch[1]!)
      const opEval = auth.isExplicitOperatorTokenRequest(req)
      if (opEval.isBridgeToken) {
        throw new HttpError(
          403,
          'operator_forbidden',
          'Bridge tokens are forbidden on organization credit top-up endpoints (OPERATOR_TOKEN or ADMIN_TOKEN required)',
        )
      }
      const isOperatorOrAdmin = opEval.matched
      const caller = isOperatorOrAdmin
        ? await auth.resolveCustomerIdentity(req)
        : await auth.requireCustomerIdentity(req)
      const allowSimulated =
        config.allowDevSimulatedPayment ||
        (auth.authMode === 'dev_header' && config.allowDevSelfTopup)
      const result = await store.topUpOrganization(orgId, {
        callerSubject: caller?.subject ?? null,
        isAdminOrBridge: isOperatorOrAdmin,
        allowSimulated,
        rawBody: await readJsonBody(req),
      })
      sendJson(res, 201, result)
      return true
    }
  return false
}

export async function tryRouteCustomerBilling(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, auth } = ctx
  const { identity, subject, access } = customer
    if (method === 'GET' && pathname === '/api/container/v1/credits') {
      const status = await store.getCreditStatus(subject, identity.name)
      sendJson(res, 200, {
        ...status,
        topupConfig: {
          epayEnabled: Boolean(config.epay),
          allowDevSelfTopup: auth.authMode === 'dev_header' && config.allowDevSelfTopup,
          ...(config.allowDevSimulatedPayment ? { allowDevSimulatedPayment: true } : {}),
        },
      })
      return true
    }

    // ---- Unified Billing, Monthly Pass & Enterprise Organization Routes -----------------------------------

    if (method === 'GET' && pathname === '/api/container/v1/billing/summary') {
      const summary = await store.getBillingSummary(subject, identity.name)
      const entitlements = await store.resolveAccountEntitlements({
        subject,
        isGuest: customer.isGuest,
        isExplicitOperator: customer.isExplicitOperator,
        billingAccountId: summary.activeAccount.id,
      })
      const billingSnapshot = await store.getBillingSnapshot(subject, {
        isGuest: customer.isGuest,
        isExplicitOperator: customer.isExplicitOperator,
        billingAccountId: summary.activeAccount.id,
      })
      const returnUrl = config.publicBaseUrl || (req?.headers ? resolveRequestBaseUrl(req) : '')
      const creditsPerYuan = config.container?.pricingPolicy?.creditsPerYuan ?? 100
      const localPlans = store.getEntitlementPlans()
      const useStoreCatalog =
        config.billingAuthorityMode === 'platform_shared' ||
        (config.billingAuthorityMode === 'hybrid' && localPlans.length === 0)
      const liveCatalog = useStoreCatalog
        ? await store.billingAuthority?.getLiveStoreCatalog?.({
            subject,
            isGuest: customer.isGuest,
            returnUrl,
            creditsPerYuan,
          }) ?? null
        : null
      const allowWalletDraw =
        config.storeBilling?.allowWalletDraw !== false &&
        billingSnapshot.wallet.allowWalletDraw !== false
      const storeCheckout =
        store.billingAuthority?.getCheckoutLinks?.({ returnUrl, allowWalletDraw }) ?? null
      sendJson(res, 200, {
        ...summary,
        allowWalletDraw,
        monthlyPassOnly: !allowWalletDraw,
        billingAuthorityMode: config.billingAuthorityMode,
        billingSnapshot,
        ...(storeCheckout ? { storeCheckout } : {}),
        catalogSource: liveCatalog ? 'store_live' : 'local',
        projectUsage: Array.isArray(summary.projectUsage) ? summary.projectUsage : [],
        monthlyPlans: liveCatalog ? liveCatalog.plans : localPlans,
        planCatalog: liveCatalog ? liveCatalog.planCatalog : store.getPlanCatalog(),
        entitlementDefinitions: store.getEntitlementDefinitions(),
        entitlements,
        topupConfig: allowWalletDraw
          ? {
              epayEnabled: Boolean(config.epay),
              allowDevSelfTopup: auth.authMode === 'dev_header' && config.allowDevSelfTopup,
              ...(config.allowDevSimulatedPayment ? { allowDevSimulatedPayment: true } : {}),
            }
          : {
              epayEnabled: false,
              allowDevSelfTopup: false,
              allowWalletDraw: false,
            },
      })
      return true
    }

    if (method === 'GET' && pathname === '/api/container/v1/billing/store-checkout') {
      const allowWalletDraw =
        config.storeBilling?.allowWalletDraw !== false &&
        store.billingAuthority?.isWalletDrawAllowed?.() !== false
      const links = store.billingAuthority?.getCheckoutLinks?.({
        offerId: url.searchParams.get('offerId'),
        revision: url.searchParams.get('revision'),
        returnUrl: url.searchParams.get('returnUrl') || config.publicBaseUrl || (req?.headers ? resolveRequestBaseUrl(req) : ''),
        topUpAmountYuan: url.searchParams.get('amount') ? Number(url.searchParams.get('amount')) : undefined,
        allowWalletDraw,
      })
      if (!links) {
        throw new HttpError(400, 'store_checkout_unavailable', 'Store checkout is only enabled in platform_shared or hybrid mode')
      }
      sendJson(res, 200, {
        billingAuthorityMode: config.billingAuthorityMode,
        allowWalletDraw,
        monthlyPassOnly: !allowWalletDraw,
        storeCheckout: links,
      })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/trial/claim') {
      if (customer.isGuest) {
        throw new HttpError(403, 'guest_trial_ineligible', '请先登录正式账号后再领取新人体验额度')
      }
      // Strictly strip caller-supplied `ilinkBotFingerprint` and unverified `referral_trial` (P0-9 anti-farming lock).
      const claimed = await store.claimTrialGrant({
        ownerSubject: subject,
        displayName: identity.name,
        isGuest: customer.isGuest,
        claimKind: 'trial_welcome',
      })
      if (!claimed.granted) {
        const statusCode = claimed.reason === 'guest_ineligible' ? 403 : 409
        sendJson(res, statusCode, {
          error: claimed.reason,
          code: claimed.reason,
          granted: false,
          workerFrozenReason: claimed.workerFrozenReason,
          subscription: claimed.subscription,
        })
        return true
      }
      sendJson(res, 201, claimed)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/subscriptions') {
      const allowSimulated =
        config.allowDevSimulatedPayment ||
        (auth.authMode === 'dev_header' && config.allowDevSelfTopup)
      const result = await store.subscribeToMonthlyPlan(
        subject,
        identity.name,
        await readJsonBody(req),
        { allowSimulated },
      )
      sendJson(res, 201, result)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/organizations') {
      const result = await store.createOrganization(subject, identity.name, await readJsonBody(req))
      sendJson(res, 201, result)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/context') {
      const result = await store.switchBillingContext(subject, identity.name, await readJsonBody(req))
      sendJson(res, 200, result)
      return true
    }

    if (
      (method === 'POST' || method === 'PATCH') &&
      pathname === '/api/container/v1/billing/wallet-overflow'
    ) {
      const result = await store.setBillingAccountWalletOverflow(
        subject,
        identity.name,
        await readJsonBody(req),
      )
      const reconciled = result.autoPlatformOverflow
        ? await store.reconcileBlockedProjectsForBillingAccount(result.billingAccountId)
        : []
      sendJson(res, 200, {
        ...result,
        reconciledCount: reconciled.length,
        resumedProjectIds: reconciled.filter((r) => r.unblocked).map((r) => r.projectId),
      })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/topup') {
      const allowSimulated =
        config.allowDevSimulatedPayment ||
        (auth.authMode === 'dev_header' && config.allowDevSelfTopup)
      if (!allowSimulated) {
        throw new HttpError(
          403,
          'dev_simulated_payment_disabled',
          'Simulated wallet top-up is disabled on this runtime',
        )
      }
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const billingAccountId =
        typeof rawBody.billingAccountId === 'string' && rawBody.billingAccountId.trim()
          ? rawBody.billingAccountId.trim()
          : null
      const amountCredits = Number(rawBody.amountCredits)
      if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
        throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
      }
      const walletSubject = await store.resolveTopUpWalletSubject(subject, billingAccountId)
      const result = await store.topUpCredits(walletSubject, {
        amountCredits,
        reason:
          typeof rawBody.reason === 'string' && rawBody.reason.trim()
            ? rawBody.reason.trim()
            : '模拟支付充值',
        idempotencyKey:
          typeof rawBody.idempotencyKey === 'string' && rawBody.idempotencyKey.trim()
            ? rawBody.idempotencyKey.trim()
            : `sim_topup_${randomUUID()}`,
      })
      sendJson(res, 201, result)
      return true
    }

    const orgMembersMatch = pathname.match(/^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/members$/)
    if (orgMembersMatch) {
      const orgId = decodePathParam(orgMembersMatch[1]!)
      if (method === 'GET') {
        const period = url.searchParams.get('period')?.trim() || undefined
        const result = await store.listOrganizationMembers(subject, orgId, period)
        sendJson(res, 200, result)
        return true
      }
      if (method === 'POST') {
        const result = await store.addOrganizationMember(subject, orgId, await readJsonBody(req))
        sendJson(res, 201, result)
        return true
      }
    }

    const orgMemberPatchMatch = pathname.match(
      /^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/members\/([^/]+)$/,
    )
    if (method === 'PATCH' && orgMemberPatchMatch) {
      const orgId = decodePathParam(orgMemberPatchMatch[1]!)
      const memberSubject = decodePathParam(orgMemberPatchMatch[2]!)
      const result = await store.updateOrganizationMember(
        subject,
        orgId,
        memberSubject,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return true
    }

    const orgUsageMatch = pathname.match(/^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/usage$/)
    if (method === 'GET' && orgUsageMatch) {
      const orgId = decodePathParam(orgUsageMatch[1]!)
      const period = url.searchParams.get('period')?.trim() || undefined
      const result = await store.getOrganizationUsage(subject, orgId, period)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/payments/dev-simulated/checkout') {
      if (!config.allowDevSimulatedPayment) {
        throw new HttpError(
          403,
          'dev_simulated_payment_disabled',
          'Dev simulated payment is disabled on this runtime',
        )
      }
      const body = DevSimulatedCheckoutBodySchema.parse(await readJsonBody(req))
      const result = await store.devSimulatedCheckout(subject, body)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/credits/topup-orders') {
      if (!config.epay) {
        throw new HttpError(503, 'epay_not_configured', 'Epay gateway is not configured')
      }
      const body = CreateTopUpOrderBodySchema.parse(await readJsonBody(req))
      const baseOrigin = config.publicBaseUrl || resolveRequestBaseUrl(req)
      const order = await store.createTopUpOrder({
        subject,
        amountYuan: body.amountYuan,
        paymentType: body.paymentType,
        idempotencyKey: body.idempotencyKey,
        buildCheckoutUrl: ({ orderId, outTradeNo, amountFen }) =>
          buildEpayCheckoutUrl({
            epay: config.epay!,
            publicBaseUrl: baseOrigin,
            orderId,
            outTradeNo,
            paymentType: body.paymentType,
            amountFen,
            productName: `${config.container.branding.title} Credits`,
          }),
      })
      sendJson(res, 201, order)
      return true
    }

    const topUpOrderMatch = pathname.match(/^\/api\/container\/v1\/credits\/topup-orders\/([^/]+)$/)
    if (method === 'GET' && topUpOrderMatch) {
      const orderId = decodePathParam(topUpOrderMatch[1]!)
      const order = await store.getTopUpOrder(subject, orderId)
      sendJson(res, 200, order)
      return true
    }
  return false
}
