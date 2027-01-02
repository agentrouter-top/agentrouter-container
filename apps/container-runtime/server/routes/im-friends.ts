// HTTP Routes for V5.1 Agent QQ `PR-Q2` Friend Contact Card & Cross-User Friend Handshake:
// - Customer Web Plane (rejects `BRIDGE_TOKEN` with 401):
//     GET  /api/container/v1/im/my-card
//     POST /api/container/v1/im/friend-requests
//     POST /api/container/v1/im/friend-requests/:contactId/respond
// - Bridge Plane (`requireBridgeAuth` + `X-Bridge-Project-Id` scope):
//     POST /api/bridge/v1/projects/:projectId/im/friend-requests
//     POST /api/bridge/v1/projects/:projectId/im/friend-requests/respond
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PoolClient } from 'pg'
import type { BridgeAuthContext } from '../auth.ts'
import { getAgentSelfProfile } from '../domains/im/im-contacts-repo.ts'
import {
  mintFriendContactCard,
  type FriendCardSecretOptions,
} from '../domains/im/im-friend-card.ts'
import {
  respondFriendRequest,
  sendFriendRequest,
  type FriendServiceDeps,
} from '../domains/im/im-friend-service.ts'
import { HttpError } from '../errors.ts'
import {
  decodePathParam,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const CUSTOMER_IM_MY_CARD_PATH = '/api/container/v1/im/my-card'
const CUSTOMER_IM_FRIEND_REQUESTS_PATH = '/api/container/v1/im/friend-requests'
const CUSTOMER_IM_FRIEND_RESPOND_RE = /^\/api\/container\/v1\/im\/friend-requests\/([^/]+)\/respond$/

const BRIDGE_IM_FRIEND_REQUESTS_RE =
  /^\/api\/bridge\/v1\/projects\/([^/]+)\/im\/friend-requests$/
const BRIDGE_IM_FRIEND_RESPOND_RE =
  /^\/api\/bridge\/v1\/projects\/([^/]+)\/im\/friend-requests\/respond$/

export function buildFriendCardSecretOptions(ctx: RouteContext): FriendCardSecretOptions {
  return {
    friendCardSecret: ctx.config.imFriendCardSecret ?? null,
    externalEndpointMasterKey: ctx.config.externalIngest?.masterKey ?? null,
    sessionSecret: ctx.config.sessionSecret,
  }
}

export async function isSubjectGuestForIm(ctx: RouteContext, subject: string): Promise<boolean> {
  if (!subject.startsWith('gst_')) return false
  try {
    const res = await ctx.store.pool.query(
      `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    return res.rows.length === 0
  } catch {
    return true
  }
}

async function resolveOwnerDisplayNameForCard(
  ctx: RouteContext,
  ownerSubject: string,
  fallbackDisplayName?: string | null,
): Promise<string | null> {
  const selfProfile = await getAgentSelfProfile(ctx.store.pool, ownerSubject).catch(() => null)
  if (selfProfile?.displayName) return selfProfile.displayName
  if (fallbackDisplayName?.trim()) return fallbackDisplayName.trim().slice(0, 80)
  try {
    const res = await ctx.store.pool.query(
      `SELECT display_name FROM customer_accounts WHERE subject = $1 LIMIT 1`,
      [ownerSubject],
    )
    if (res.rows[0]?.display_name) return String(res.rows[0].display_name).slice(0, 80)
  } catch {
    // non-fatal
  }
  return null
}

export async function mintOptionalBridgeMyCard(
  ctx: RouteContext,
  ownerSubject: string,
): Promise<string | null> {
  if (await isSubjectGuestForIm(ctx, ownerSubject)) return null
  const displayName = await resolveOwnerDisplayNameForCard(ctx, ownerSubject)
  const card = mintFriendContactCard(
    {
      ownerSubject,
      isGuest: false,
      appId: ctx.config.containerAppId,
      displayName,
    },
    buildFriendCardSecretOptions(ctx),
  )
  return card.contactCard
}

function buildFriendServiceDeps(
  ctx: RouteContext,
  caller: { subject: string; isGuest?: boolean; isExplicitOperator?: boolean },
): FriendServiceDeps {
  return {
    pool: ctx.store.pool,
    eventsBus: ctx.store.eventsBus,
    appId: ctx.config.containerAppId,
    secretOptions: buildFriendCardSecretOptions(ctx),
    ...(typeof ctx.store?.evaluateAccountEntitlement === 'function'
      ? {
          assertPeerLimitTx: async (client: PoolClient, subject: string, activeCount: number) => {
            let subjectIsGuest: boolean | undefined
            let subjectIsExplicitOperator: boolean | undefined
            if (subject === caller.subject) {
              subjectIsGuest = caller.isGuest
              subjectIsExplicitOperator = caller.isExplicitOperator
            } else {
              subjectIsGuest = subject.startsWith('gst_')
                ? (
                    await client
                      .query(`SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`, [subject])
                      .catch(() => ({ rows: [] }))
                  ).rows.length === 0
                : false
              subjectIsExplicitOperator =
                !subjectIsGuest && ctx.config.operatorSubjects.includes(subject)
            }
            const { resolved, decision } = await ctx.store.evaluateAccountEntitlement({
              subject,
              isGuest: subjectIsGuest,
              isExplicitOperator: subjectIsExplicitOperator,
              queryable: client,
              key: 'peerAgentContactsLimit',
              currentUsage: activeCount,
            })
            if (!decision.allowed) {
              throw new HttpError(
                403,
                'entitlement_required',
                ctx.store.formatEntitlementBlockedMessage(decision),
                {
                  featureKey: 'peerAgentContactsLimit',
                  currentUsage: activeCount,
                  limit: decision.currentValue,
                  currentPlanId: resolved.planId,
                  currentPlanName: resolved.planName,
                  requiredPlanId: decision.requiredPlanId,
                  requiredPlanName: decision.requiredPlanName,
                  upgradeSuggested: decision.upgradeSuggested,
                },
              )
            }
          },
        }
      : {}),
  }
}

function maybeSendEntitlementError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof HttpError && err.code === 'entitlement_required') {
    sendJson(res, 403, {
      error: 'entitlement_required',
      code: 'entitlement_required',
      ...(err.details ?? {}),
      message: err.message,
    })
    return true
  }
  return false
}

export async function tryRouteCustomerImFriends(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isMyCard = pathname === CUSTOMER_IM_MY_CARD_PATH
  const isSendReq = pathname === CUSTOMER_IM_FRIEND_REQUESTS_PATH
  const respondMatch = !isMyCard && !isSendReq ? pathname.match(CUSTOMER_IM_FRIEND_RESPOND_RE) : null
  if (!isMyCard && !isSendReq && !respondMatch) return false

  if (ctx.auth.isBridgeRequest(req)) {
    throw new HttpError(
      401,
      'bridge_token_forbidden',
      'Customer authentication is required for IM friend settings',
    )
  }

  if (isMyCard) {
    if (method !== 'GET') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const displayName = await resolveOwnerDisplayNameForCard(
      ctx,
      customer.subject,
      customer.identity.name,
    )
    const card = mintFriendContactCard(
      {
        ownerSubject: customer.subject,
        isGuest: customer.isGuest,
        appId: ctx.config.containerAppId,
        displayName,
      },
      buildFriendCardSecretOptions(ctx),
    )
    sendJson(res, 200, card)
    return true
  }

  const deps = buildFriendServiceDeps(ctx, {
    subject: customer.subject,
    isGuest: customer.isGuest,
    isExplicitOperator: customer.isExplicitOperator,
  })

  if (isSendReq) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const rawBody = await readJsonBody(req, 32 * 1024)
    try {
      const result = await sendFriendRequest(deps, {
        ownerSubject: customer.subject,
        ownerDisplayName: customer.identity.name ?? null,
        isGuest: customer.isGuest,
        rawBody,
        updatedBy: 'owner',
      })
      sendJson(res, result.created ? 201 : 200, result)
    } catch (err) {
      if (maybeSendEntitlementError(res, err)) return true
      throw err
    }
    return true
  }

  if (respondMatch) {
    if (method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }
    const contactId = decodePathParam(respondMatch[1]!)
    const rawBody = await readJsonBody(req, 32 * 1024)
    try {
      const result = await respondFriendRequest(deps, {
        ownerSubject: customer.subject,
        isGuest: customer.isGuest,
        contactId,
        rawBody,
        updatedBy: 'owner',
      })
      sendJson(res, 200, result)
    } catch (err) {
      if (maybeSendEntitlementError(res, err)) return true
      throw err
    }
    return true
  }

  return false
}

export async function tryRouteBridgeImFriends(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  enforceProjectScope: (
    bridgeAuth: BridgeAuthContext,
    req: IncomingMessage,
    projectId: string,
  ) => void,
): Promise<boolean> {
  const reqMatch = pathname.match(BRIDGE_IM_FRIEND_REQUESTS_RE)
  const respMatch = reqMatch ? null : pathname.match(BRIDGE_IM_FRIEND_RESPOND_RE)
  const match = reqMatch ?? respMatch
  if (!match) return false

  const bridgeAuth = ctx.auth.requireBridgeAuth(req)
  const projectId = decodePathParam(match[1]!)
  enforceProjectScope(bridgeAuth, req, projectId)
  if (method !== 'POST') {
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }
  if (
    bridgeAuth.kind === 'project_lease' &&
    typeof ctx.store?.assertLeaseEpochForMutation === 'function'
  ) {
    await ctx.store.assertLeaseEpochForMutation(projectId, bridgeAuth.leaseEpoch)
  }

  const project = await ctx.store.getProjectOrThrow(projectId)
  const isGuest = await isSubjectGuestForIm(ctx, project.subject)
  const isExplicitOperator = !isGuest && ctx.config.operatorSubjects.includes(project.subject)
  const deps = buildFriendServiceDeps(ctx, {
    subject: project.subject,
    isGuest,
    isExplicitOperator,
  })
  const rawBody = await readJsonBody(req, 32 * 1024)

  try {
    if (reqMatch) {
      const result = await sendFriendRequest(deps, {
        ownerSubject: project.subject,
        isGuest,
        rawBody,
        updatedBy: 'agent',
      })
      sendJson(res, result.created ? 201 : 200, result)
      return true
    }

    const result = await respondFriendRequest(deps, {
      ownerSubject: project.subject,
      isGuest,
      rawBody,
      updatedBy: 'agent',
    })
    sendJson(res, 200, result)
    return true
  } catch (err) {
    if (maybeSendEntitlementError(res, err)) return true
    throw err
  }
}
