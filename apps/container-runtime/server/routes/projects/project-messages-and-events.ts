// Project annotations, events listing, customer messages, low-rating followup,
// SSE event stream, and interactive card response routes.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { UiComponentInteractRequestSchema } from '@agentrouter-top/container-protocol'
import { parseEventsFormatParam, projectEventsForV2Stream } from '../../domains/projects/event-normalizer.ts'
import { findProjectEventByKey } from '../../domains/projects/events-repo.ts'
import { shouldHideWorkingArea } from '../../domains/shared/types.ts'
import { getProjectFreshnessSnapshot } from '../../domains/signals/turn-sla-watchdog.ts'
import {
  PostCustomerMessageBodySchema,
  decodePathParam,
  openSseStream,
  parseAnnotationQuery,
  parseCursor,
  readJsonBody,
  resolveClientIp,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'
import {
  applyServerQuotePrefix,
  clampEventsQueryLimit,
  evaluateMessageCollaborationEntitlement,
} from './project-message-guards.ts'
import {
  CollaborationModeParamSchema,
  LowRatingFollowupBodySchema,
  SERVER_ALLOWED_SLASH_COMMANDS,
  buildLowRatingFollowupText,
  validateCustomerMessageSlashCommand,
} from './slash-and-intake.ts'

export { applyServerQuotePrefix, clampEventsQueryLimit }

export async function tryRouteProjectMessagesAndEvents(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { store, accessGate } = ctx
  const { identity, subject, isGuest, isOperator, isExplicitOperator, access } = customer

  if (method === 'GET' && rest === '/annotations') {
    sendJson(res, 200, await store.listAnnotations(projectId, parseAnnotationQuery(url), access))
    return true
  }

  if (method === 'POST' && rest === '/annotations') {
    sendJson(res, 201, await store.createAnnotation(projectId, access, identity.name, await readJsonBody(req)))
    return true
  }

  if (method === 'POST' && rest === '/annotations/batch') {
    const existingProj = await store.getProjectOrThrow(projectId, access)
    const isManualRelease = existingProj.deliveryReleaseMode === 'manual_release'
    await accessGate.assertAiTurnAllowed({
      projectId, subject, clientIp: resolveClientIp(req), isGuest,
      isOperator: isExplicitOperator, skipConcurrentTurnLock: isManualRelease,
      studioStatus: existingProj.studioStatus,
    })
    const result = await store.createAnnotationBatch(projectId, access, identity.name, await readJsonBody(req))
    if (!isManualRelease) accessGate.markTurnInFlight(projectId)
    sendJson(res, 201, result)
    return true
  }

  const customerAnnotationPatchMatch = rest.match(/^\/annotations\/([^/]+)$/)
  if (method === 'PATCH' && customerAnnotationPatchMatch) {
    const annotationId = decodePathParam(customerAnnotationPatchMatch[1]!)
    sendJson(res, 200, await store.updateAnnotationAsCustomer(
      projectId, annotationId, access, await readJsonBody(req),
    ))
    return true
  }

  if (method === 'GET' && rest === '/events') {
    const normalizeForV2 = parseEventsFormatParam(url) === 'v2'
    const afterSeq = parseCursor(url, req)
    const rawBeforeSeq = url.searchParams.get('beforeSeq')?.trim()
    const parsedBeforeSeq = rawBeforeSeq ? Number(rawBeforeSeq) : NaN
    const limit = clampEventsQueryLimit(url.searchParams.get('limit'))
    if (Number.isFinite(parsedBeforeSeq) && parsedBeforeSeq > 0) {
      const page = await store.getHydrationEvents(projectId, {
        beforeSeq: Math.floor(parsedBeforeSeq), limit, expectedSubject: access,
        ...(normalizeForV2 ? { hideLiveTeamBoard: true } : {}),
      })
      sendJson(res, 200, {
        projectId,
        events: normalizeForV2
          ? projectEventsForV2Stream(page.events)
          : page.events.filter((evt) => evt.payload.kind !== 'turn_status'),
        lastSeq: page.events.length > 0 ? page.events[page.events.length - 1]!.seq : 0,
        lastEventSeq: page.lastEventSeq, hasMore: page.hasOlderEvents,
        hasOlderEvents: page.hasOlderEvents, oldestLoadedSeq: page.oldestLoadedSeq,
      })
      return true
    }
    const page = await store.getEvents(projectId, {
      afterSeq, limit, expectedSubject: access, skipLiveTeamBoardCheck: normalizeForV2,
    })
    sendJson(
      res,
      200,
      normalizeForV2
        ? { ...page, events: projectEventsForV2Stream(page.events) }
        : { ...page, events: page.events.filter((evt) => evt.payload.kind !== 'turn_status') },
    )
    return true
  }

  if (method === 'POST' && (rest === '/events' || rest === '/messages')) {
    const rawBody = await readJsonBody(req)
    const parsed = PostCustomerMessageBodySchema.parse(rawBody)
    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : null
    const rawMetaObj =
      rawObj?.meta && typeof rawObj.meta === 'object' && !Array.isArray(rawObj.meta)
        ? (rawObj.meta as Record<string, unknown>)
        : null
    const rawSlashCmd =
      rawObj?.slashCommand !== undefined ? rawObj.slashCommand : rawMetaObj?.slashCommand
    const slashValidation = validateCustomerMessageSlashCommand(parsed.body, rawSlashCmd)
    if (!slashValidation.ok) {
      sendJson(res, 400, {
        error: 'slash_command_not_allowed',
        code: 'slash_command_not_allowed',
        command: slashValidation.command,
        allowedCommands: SERVER_ALLOWED_SLASH_COMMANDS.map((c) => `/${c}`),
        message: slashValidation.message,
      })
      return true
    }

    const rawCollabMode =
      rawObj?.collaborationMode !== undefined ? rawObj.collaborationMode : rawMetaObj?.collaborationMode
    const requestedCollaborationMode =
      rawCollabMode !== undefined && rawCollabMode !== null && rawCollabMode !== ''
        ? CollaborationModeParamSchema.parse(rawCollabMode)
        : undefined

    const existingProj = await store.getProjectOrThrow(projectId, access)
    const existingWorkerQuotaState =
      existingProj.usageSummary?.laneQuota?.workerQuotaState ??
      existingProj.usageSummary?.workerQuotaState ??
      null

    const entEval = await evaluateMessageCollaborationEntitlement({
      ctx, customer, projectId, res, requestedCollaborationMode,
      slashCommand: slashValidation.slashCommand, existingWorkerQuotaState,
    })
    if (entEval.blocked) return true
    const { swarmRequested, effectiveCollaborationMode, effectiveSlashCommand, downgradedSwarmInfo } = entEval

    const isManualRelease = existingProj.deliveryReleaseMode === 'manual_release'
    await accessGate.assertAiTurnAllowed({
      projectId, subject, clientIp: resolveClientIp(req), isGuest,
      isOperator: isExplicitOperator, skipConcurrentTurnLock: isManualRelease,
      studioStatus: existingProj.studioStatus,
    })

    const { finalBody, finalFormat } = applyServerQuotePrefix(parsed.body, parsed.format, parsed.quote)
    const previewContextMeta: Record<string, unknown> = {}
    const previewProjectId = parsed.previewProjectId ?? parsed.meta?.previewProjectId
    const moduleId = parsed.moduleId ?? parsed.meta?.moduleId
    const modulePath = parsed.modulePath ?? parsed.meta?.modulePath
    const sectionTitle = parsed.sectionTitle ?? parsed.meta?.sectionTitle
    if (previewProjectId) previewContextMeta.previewProjectId = previewProjectId
    if (moduleId) previewContextMeta.moduleId = moduleId
    if (modulePath) previewContextMeta.modulePath = modulePath
    if (sectionTitle) previewContextMeta.sectionTitle = sectionTitle

    if (downgradedSwarmInfo) {
      previewContextMeta.collaborationMode = downgradedSwarmInfo.to
      previewContextMeta.swarmDowngradedByEntitlement = true
      if (existingWorkerQuotaState === 'reserve_only') {
        previewContextMeta.swarmDowngradedByReserve = true
        previewContextMeta.workerQuotaState = 'reserve_only'
      }
      previewContextMeta.upgradeTarget = {
        planId: downgradedSwarmInfo.requiredPlanId,
        planName: downgradedSwarmInfo.requiredPlanName,
      }
      previewContextMeta.entitlementDowngrade = downgradedSwarmInfo
    } else if (swarmRequested && existingWorkerQuotaState === 'reserve_only') {
      // Gracefully downgrade `/swarm` to Frontdesk chat in `reserve_only` (NEVER 402-block!)
      previewContextMeta.collaborationMode = 'single'
      previewContextMeta.swarmDowngradedByReserve = true
      previewContextMeta.workerQuotaState = 'reserve_only'
    } else {
      if (effectiveCollaborationMode) previewContextMeta.collaborationMode = effectiveCollaborationMode
      if (effectiveSlashCommand) previewContextMeta.slashCommand = effectiveSlashCommand
    }

    const result = await store.postCustomerMessage(projectId, access, identity.name, {
      body: finalBody, format: finalFormat, lane: parsed.lane,
      replyToSeq: parsed.replyToSeq,
      replyToExcerpt: parsed.replyToExcerpt,
      attachments: parsed.attachments,
      stagedAnnotationIds: parsed.stagedAnnotationIds,
      stagedFileIds: parsed.stagedFileIds,
      ...(Object.keys(previewContextMeta).length > 0 ? { meta: previewContextMeta } : {}),
      idempotencyKey: parsed.idempotencyKey,
    })
    if (!result.deduplicated && !isManualRelease) accessGate.markTurnInFlight(projectId)
    sendJson(
      res,
      result.deduplicated ? 200 : 201,
      downgradedSwarmInfo ? { ...result, downgraded: downgradedSwarmInfo } : result,
    )
    return true
  }

  if (method === 'POST' && rest === '/rating-followup') {
    const existingProj = await store.getProjectOrThrow(projectId, access)
    const parsedFollowup = LowRatingFollowupBodySchema.parse(await readJsonBody(req))
    if (
      existingProj.deliveryReleaseMode === 'manual_release' ||
      existingProj.status === 'cancelled' ||
      existingProj.studioStatus?.state === 'running'
    ) {
      sendJson(res, 200, {
        ok: true, skipped: true,
        reason:
          existingProj.deliveryReleaseMode === 'manual_release'
            ? 'manual_release'
            : existingProj.studioStatus?.state === 'running'
              ? 'frontdesk_busy'
              : 'project_closed',
      })
      return true
    }
    const ratingKey = parsedFollowup.ratingEventId ?? `${projectId}_${parsedFollowup.rating}`
    const posted = await store.postAgentEvent(projectId, existingProj.claimedBy ?? 'frontdesk', {
      idempotencyKey: `rating_followup_${ratingKey}`.slice(0, 128),
      payload: {
        kind: 'text',
        body: buildLowRatingFollowupText(parsedFollowup.rating),
        format: 'plain',
        attachments: [],
        meta: { kind: 'rating_inline_followup', rating: parsedFollowup.rating, ratingEventId: ratingKey },
      },
    })
    sendJson(res, posted.deduplicated ? 200 : 201, {
      ok: true, skipped: false, deduplicated: posted.deduplicated, event: posted.event,
    })
    return true
  }

  if (method === 'GET' && rest === '/events/stream') {
    const normalizeForV2 = parseEventsFormatParam(url) === 'v2'
    const existingProj = typeof store.getProjectAccessRowOrThrow === 'function'
      ? await store.getProjectAccessRowOrThrow(projectId, access)
      : await store.getProjectOrThrow(projectId, access)
    const afterSeq = parseCursor(url, req)
    const hideWorking = shouldHideWorkingArea(existingProj, access)
    const resolveLiveBoard = async (): Promise<boolean> => {
      if (isExplicitOperator) return true
      if (normalizeForV2) return false
      if (typeof store.resolveRuntimeEntitlementsForSubject === 'function') {
        const ent = await store.resolveRuntimeEntitlementsForSubject({
          subject: existingProj.subject, isGuest: existingProj.subject.startsWith('gst_'),
          isExplicitOperator: false, billingAccountId: existingProj.billingAccountId ?? null,
        })
        return ent.liveTeamBoard === true
      }
      return 'runtimeEntitlements' in existingProj && existingProj.runtimeEntitlements?.liveTeamBoard === true
    }
    const [initialFreshness, liveTeamBoardEntitled] = await Promise.all([
      getProjectFreshnessSnapshot(store.pool, existingProj, { onlineTtlMs: ctx.config.executorOnlineTtlMs, hideWorking }),
      resolveLiveBoard(),
    ])
    openSseStream(
      ctx, projectId, afterSeq, req, res, access,
      existingProj.deliveryReleaseMode ?? 'auto', existingProj.subject, liveTeamBoardEntitled,
      initialFreshness, { normalizeForV2 },
    )
    return true
  }

  const interactMatch = rest.match(/^\/components\/([^/]+)\/interact$/)
  if (method === 'POST' && interactMatch) {
    const componentId = decodePathParam(interactMatch[1]!)
    const rawBody = await readJsonBody(req)
    const { action, idempotencyKey } = UiComponentInteractRequestSchema.parse(rawBody)
    let isManualRelease = false
    if (action !== 'dismiss') {
      const project = await store.getProjectOrThrow(projectId, access)
      isManualRelease = project.deliveryReleaseMode === 'manual_release'
      // A replay must still succeed while the original turn is in flight.
      const replay = await findProjectEventByKey(store.pool, projectId, idempotencyKey)
      if (!replay) {
        await accessGate.assertAiTurnAllowed({
          projectId, subject, clientIp: resolveClientIp(req), isGuest,
          isOperator: isExplicitOperator, skipConcurrentTurnLock: isManualRelease,
          studioStatus: project.studioStatus,
        })
      }
    }
    const result = await store.interactWithComponent(projectId, componentId, access, identity.name, rawBody)
    if (!result.deduplicated && !isManualRelease && action !== 'dismiss') {
      accessGate.markTurnInFlight(projectId)
    }
    sendJson(res, 200, result)
    return true
  }

  const cardRespondMatch = rest.match(/^\/cards\/([^/]+)\/respond$/)
  if (method === 'POST' && cardRespondMatch) {
    const cardId = decodePathParam(cardRespondMatch[1]!)
    const rawCardBody = (await readJsonBody(req)) as Record<string, unknown>
    const cardAction = typeof rawCardBody?.action === 'string' ? rawCardBody.action : ''
    if (
      cardAction === 'submit' || cardAction === 'approve' ||
      cardAction === 'request_changes' || cardAction === 'request_revision'
    ) {
      const existingProj = await store.getProjectOrThrow(projectId, access)
      await accessGate.assertAiTurnAllowed({
        projectId, subject, clientIp: resolveClientIp(req), isGuest,
        isOperator: isExplicitOperator || isOperator,
        skipConcurrentTurnLock: existingProj.deliveryReleaseMode === 'manual_release',
        studioStatus: existingProj.studioStatus,
      })
    }
    sendJson(res, 200, await store.respondToCard(projectId, cardId, access, rawCardBody))
    return true
  }

  return false
}
