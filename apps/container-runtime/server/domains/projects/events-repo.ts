import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  PostAgentEventInputSchema,
  ProposeVaultRequestSchema,
  PublishDeliverablesRequestSchema,
  UiComponentInteractRequestSchema,
  computeDmConversationId,
  formatEndpointUri,
  formatWebHumanUri,
  type ArtifactSseUpsertedPayload,
  type CreditHold,
  type CreditLedgerEntry,
  type DeliverableFileRef,
  type EventAttachment,
  type EventLane,
  type EventPayload,
  type Project,
  type ProjectArtifactView,
  type ProjectEvent,
  type ProjectUsageSummary,
  type UiComponentInteractResponse,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapCreditHold, mapProjectEvent, mapSandboxFile } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type ProjectAccessRow,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  buildManualReleaseEventFilter,
  isLiveTeamBoardSseEvent,
  queryCompactedHydrationEvents,
  shouldHideLiveTeamBoardEvents,
} from './event-hydration.ts'
import { resolveReplyToQuoteTx, verifyFileReceiptsTx } from './text-event-enricher.ts'
import { emitTurnStatusDoneTx, emitTurnStatusRunningTx } from './turn-status.ts'
import { deriveConciseChatTitle, isDefaultChatPlaceholderTitle } from './repo/chat-title.ts'
import { isDraftVersionLabel, resolveReleaseVersionLabel } from '../spaces/deliverable-versioning.ts'

export async function findProjectEventByKey(
  db: Pool | PoolClient,
  projectId: string,
  key: string | undefined,
): Promise<ProjectEvent | undefined> {
  if (!key) return
  const { rows } = await db.query(
    `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
    [projectId, key],
  )
  return rows[0] ? mapProjectEvent(rows[0]) : undefined
}

function deriveWebImActorMeta(
  projectId: string,
  subject: string,
  from: 'customer' | 'agent',
  rawRole?: string,
): { senderUri: string; conversationId: string } | undefined {
  try {
    const role = rawRole && /^[a-z][a-z0-9_-]{0,47}$/.test(rawRole.trim()) ? rawRole.trim() : 'frontdesk'
    const agentUri = formatEndpointUri({ kind: 'project_agent', projectId, role })
    const humanUri = formatWebHumanUri(subject)
    return { senderUri: from === 'customer' ? humanUri : agentUri, conversationId: computeDmConversationId(agentUri, humanUri) }
  } catch {
    return undefined
  }
}

export class EventsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async getEvents(
    projectId: string,
    options: {
      afterSeq?: number
      limit?: number
      expectedSubject?: string | ProjectAccessContext
      skipLiveTeamBoardCheck?: boolean
    } = {},
  ): Promise<{
    projectId: string
    events: ProjectEvent[]
    lastSeq: number
    hasMore: boolean
  }> {
    const project = await this.ctx.getProjectAccessRowOrThrow(projectId, options.expectedSubject)
    const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0))
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)))

    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_events
       WHERE project_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [projectId, afterSeq, limit + 1],
    )
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    let events = pageRows.map(mapProjectEvent)
    // Advance cursor across all scanned rows (including hidden internal rows) so SSE never loops
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq

    if (shouldHideWorkingArea(project, options.expectedSubject) && events.length > 0) {
      const filter = await buildManualReleaseEventFilter(this.ctx.pool, projectId)
      events = events.filter(filter)
    }
    const isOperatorOrUnscoped =
      options.expectedSubject === undefined ||
      (typeof options.expectedSubject === 'object' && Boolean(options.expectedSubject.isExplicitOperator))
    if (
      !options.skipLiveTeamBoardCheck &&
      !isOperatorOrUnscoped &&
      events.some((evt) => isLiveTeamBoardSseEvent(evt))
    ) {
      const runtimeEntitlements = this.ctx.resolveRuntimeEntitlementsForSubject
        ? await this.ctx.resolveRuntimeEntitlementsForSubject({
            subject: project.subject,
            billingAccountId: project.billingAccountId,
          })
        : null
      if (runtimeEntitlements?.liveTeamBoard !== true) {
        events = events.filter((evt) => !isLiveTeamBoardSseEvent(evt))
      }
    }

    return { projectId, events, lastSeq, hasMore }
  }

  async getHydrationEvents(
    projectId: string,
    options: {
      limit?: number
      beforeSeq?: number
      expectedSubject?: string | ProjectAccessContext
      project?: Project | ProjectAccessRow
      hideLiveTeamBoard?: boolean
    } = {},
  ): Promise<{
    projectId: string
    events: ProjectEvent[]
    lastEventSeq: number
    hasOlderEvents: boolean
    oldestLoadedSeq: number | null
  }> {
    const project =
      options.project ?? (await this.ctx.getProjectAccessRowOrThrow(projectId, options.expectedSubject))
    let hideLiveTeamBoard = options.hideLiveTeamBoard
    if (hideLiveTeamBoard === undefined) {
      if ('runtimeEntitlements' in project && project.runtimeEntitlements !== undefined) {
        hideLiveTeamBoard = shouldHideLiveTeamBoardEvents(project, options.expectedSubject)
      } else if (
        options.expectedSubject === undefined ||
        (typeof options.expectedSubject === 'object' &&
          Boolean(options.expectedSubject.isExplicitOperator))
      ) {
        hideLiveTeamBoard = false
      } else {
        const runtimeEntitlements = this.ctx.resolveRuntimeEntitlementsForSubject
          ? await this.ctx.resolveRuntimeEntitlementsForSubject({
              subject: project.subject,
              billingAccountId: project.billingAccountId ?? null,
            })
          : null
        hideLiveTeamBoard = runtimeEntitlements?.liveTeamBoard !== true
      }
    }
    return queryCompactedHydrationEvents(this.ctx.pool, project, {
      ...options,
      hideLiveTeamBoard,
    })
  }

  async appendEventTx(
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
    idempotencyKey?: string,
    extraActorMeta?: { senderUri?: string; conversationId?: string },
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const existing = await findProjectEventByKey(client, projectId, idempotencyKey)
    if (existing) return { event: existing, deduplicated: true }
    const event = await this.insertEventTx(client, projectId, actor, payload, idempotencyKey, extraActorMeta)
    return { event, deduplicated: false }
  }

  private async insertEventTx(
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
    idempotencyKey?: string,
    extraActorMeta?: { senderUri?: string; conversationId?: string },
  ): Promise<ProjectEvent> {
    const eventId = `evt_${randomUUID().slice(0, 12)}`
    const card = payload.kind === 'card' || payload.kind === 'ui_component' ? payload : null
    const cardId = card?.kind === 'card' ? card.cardId : card?.componentId
    const actorMeta: Record<string, string> = {}
    if (actor.agentRole) actorMeta.agentRole = actor.agentRole
    if (actor.agentLabel) actorMeta.agentLabel = actor.agentLabel
    if (actor.waveId) actorMeta.waveId = actor.waveId
    if (actor.dispatchId) actorMeta.dispatchId = actor.dispatchId
    if (extraActorMeta?.senderUri) actorMeta.senderUri = extraActorMeta.senderUri
    if (extraActorMeta?.conversationId) actorMeta.conversationId = extraActorMeta.conversationId

    const { rows } = await client.query(
      `INSERT INTO project_events (
         id, project_id, actor_role, actor_id, actor_name, actor_meta,
         payload, card_id, card_status, idempotency_key, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, NOW())
       RETURNING *`,
      [
        eventId,
        projectId,
        actor.role,
        actor.id,
        actor.name ?? null,
        JSON.stringify(actorMeta),
        JSON.stringify(payload),
        cardId ?? null,
        card?.status ?? null,
        idempotencyKey ?? null,
      ],
    )
    const event = mapProjectEvent(rows[0]!)

    // Keep `projects.last_event_seq` anchored to non-`turn_status` events so bridge daemons
    // (which filter out synthetic `turn_status`) never loop-poll on `lastEventSeq > lastHandledSeq`.
    // Customer hydration (`event-hydration.ts`) and SSE hubs still compute true tail seq from `project_events`.
    if (payload.kind !== 'turn_status') {
      await client.query(
        `UPDATE projects SET last_event_seq = $2, updated_at = NOW() WHERE id = $1`,
        [projectId, event.seq],
      )
    }
    return event
  }

  async postCustomerMessage(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    input: {
      body: string
      format?: 'plain' | 'markdown'
      lane?: EventLane
      replyToSeq?: number
      replyToExcerpt?: string
      attachments?: EventAttachment[]
      stagedAnnotationIds?: string[]
      stagedFileIds?: string[]
      meta?: Record<string, unknown>
      idempotencyKey?: string
    },
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const attachments = input.attachments ?? []
    const stagedAnnotationIds = Array.from(
      new Set((input.stagedAnnotationIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ).slice(0, 100)
    const stagedFileIds = Array.from(
      new Set((input.stagedFileIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ).slice(0, 100)
    const trimmed = input.body.trim()
    let fallbackBody = ''
    if (!trimmed) {
      if (stagedAnnotationIds.length > 0 || stagedFileIds.length > 0) {
        const parts: string[] = []
        if (stagedAnnotationIds.length > 0) parts.push(`${stagedAnnotationIds.length} 处文档标记`)
        if (stagedFileIds.length > 0) parts.push(`${stagedFileIds.length} 份新资料`)
        fallbackBody = `请一并处理已暂存的 ${parts.join('和')}。`
      } else if (attachments.length > 0) {
        fallbackBody = '[语音消息]'
      }
    }
    const normalizedBody = trimmed || fallbackBody
    if (!normalizedBody) {
      throw new HttpError(400, 'empty_message', 'Message body cannot be empty')
    }

    let result: {
      event: ProjectEvent
      deduplicated: boolean
      turnStatusEvent: ProjectEvent | null
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }
    try {
      result = await withTransaction(this.ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.ctx.mapProjectRow(projRes.rows[0])
        const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)
        const subject = project.subject
        if (input.idempotencyKey) {
          const existing = await client.query(
            `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
            [project.id, input.idempotencyKey],
          )
          if (existing.rows[0]) {
            return {
              event: mapProjectEvent(existing.rows[0]),
              deduplicated: true,
              turnStatusEvent: null as ProjectEvent | null,
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
            }
          }
        }
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept messages`,
          )
        }
        if (project.status === 'cancelled') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept messages`,
          )
        }
        const shouldAutoReopenCompleted = project.status === 'completed'

        const quotaCheck = await this.ctx.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const hideWorking = shouldHideWorkingArea(project, expectedAccess)

        if (attachments.length > 0) {
          const fileIds = attachments.map((att) => att.fileId)
          const fileCheck = await client.query(
            hideWorking
              ? `SELECT id FROM sandbox_files
                 WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working' AND id = ANY($2::text[])`
              : `SELECT id FROM sandbox_files
                 WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND id = ANY($2::text[])`,
            [project.id, fileIds],
          )
          const foundIds = new Set(fileCheck.rows.map((r) => String(r.id)))
          const missingId = fileIds.find((id) => !foundIds.has(id))
          if (missingId) {
            throw new HttpError(404, 'file_not_found', `Attachment file not found: ${missingId}`)
          }
        }

        const metaObj: Record<string, unknown> = {}
        if (input.meta) {
          for (const key of ['previewProjectId', 'moduleId', 'modulePath', 'sectionTitle'] as const) {
            const v = input.meta[key]
            if (typeof v === 'string' && v.trim()) {
              metaObj[key] = v.trim()
            }
          }
        }
        if (stagedAnnotationIds.length > 0) {
          const annCheck = await client.query(
            hideWorking
              ? `SELECT id FROM project_annotations
                 WHERE project_id = $1 AND id = ANY($2::text[])
                   AND NOT (target_kind = 'file' AND target_id IN (SELECT id FROM sandbox_files WHERE project_id = $1 AND area = 'working'))`
              : `SELECT id FROM project_annotations WHERE project_id = $1 AND id = ANY($2::text[])`,
            [project.id, stagedAnnotationIds],
          )
          const validAnnIds = annCheck.rows.map((r) => String(r.id))
          if (validAnnIds.length > 0) {
            metaObj.stagedAnnotationIds = validAnnIds
          }
        }
        if (stagedFileIds.length > 0) {
          const sfCheck = await client.query(
            hideWorking
              ? `SELECT id, filename, area, path FROM sandbox_files
                 WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working' AND id = ANY($2::text[])
                 ORDER BY created_at ASC`
              : `SELECT id, filename, area, path FROM sandbox_files
                 WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND id = ANY($2::text[])
                 ORDER BY created_at ASC`,
            [project.id, stagedFileIds],
          )
          const rowById = new Map(sfCheck.rows.map((r) => [String(r.id), r]))
          const orderedRows = stagedFileIds
            .map((id) => rowById.get(id))
            .filter((r): r is Record<string, unknown> => Boolean(r))
          const validFileIds = orderedRows.map((r) => String(r.id))
          if (validFileIds.length > 0) {
            metaObj.stagedFileIds = validFileIds
            metaObj.stagedFiles = orderedRows.map((r) => ({
              fileId: String(r.id),
              filename: String(r.filename),
              area: String(r.area),
              path: String(r.path),
            }))
          }
        }

        const resolvedQuote = await resolveReplyToQuoteTx(client, project, {
          replyToSeq: input.replyToSeq,
          replyToExcerpt: input.replyToExcerpt,
          hideWorking,
        })

        const appended = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject, name: actorName ?? undefined },
          {
            kind: 'text',
            body: normalizedBody,
            format: input.format ?? 'plain',
            attachments,
            ...(input.lane ? { lane: input.lane } : {}),
            ...(resolvedQuote.replyToSeq !== undefined
              ? { replyToSeq: resolvedQuote.replyToSeq }
              : {}),
            ...(resolvedQuote.replyToExcerpt !== undefined
              ? { replyToExcerpt: resolvedQuote.replyToExcerpt }
              : {}),
            ...(Object.keys(metaObj).length > 0 ? { meta: metaObj } : {}),
          },
          input.idempotencyKey,
          deriveWebImActorMeta(project.id, actingSubject, 'customer'),
        )
        if (shouldAutoReopenCompleted) {
          await client.query(
            `UPDATE projects SET status = 'in_progress', updated_at = NOW() WHERE id = $1 AND status = 'completed'`,
            [project.id],
          )
        }
        if (!appended.deduplicated && project.kind === 'chat') {
          const autoTitlePending = project.intakeData?.autoTitlePending === true
          let shouldAutoTitle = autoTitlePending
          if (!shouldAutoTitle && isDefaultChatPlaceholderTitle(project.title)) {
            const priorRes = await client.query(
              `SELECT 1 FROM project_events
               WHERE project_id = $1 AND actor_role = 'customer' AND payload->>'kind' = 'text' AND seq < $2
               LIMIT 1`,
              [project.id, appended.event.seq],
            )
            shouldAutoTitle = priorRes.rows.length === 0
          }
          if (shouldAutoTitle) {
            const derivedTitle = deriveConciseChatTitle(input.body)
            if (derivedTitle) {
              await client.query(
                `UPDATE projects
                 SET title = $2,
                     intake_data = COALESCE(intake_data, '{}'::jsonb) - 'autoTitlePending',
                     updated_at = NOW()
                 WHERE id = $1`,
                [project.id, derivedTitle],
              )
            }
          }
        }
        const turnStatusEvent = !appended.deduplicated
          ? await emitTurnStatusRunningTx(client, this.ctx, project, appended.event, input.lane)
          : null
        return {
          ...appended,
          turnStatusEvent,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.ctx.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.ctx.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.ctx.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.ctx.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
    }
    if (result.turnStatusEvent) {
      this.ctx.notifyProject(projectId, result.turnStatusEvent)
    }
    return { event: result.event, deduplicated: result.deduplicated }
  }

  async postAgentEvent(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const body = PostAgentEventInputSchema.parse(rawBody)

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

      let payload: EventPayload
      let nextStatus = project.status
      let nextStageId = project.currentStageId
      let shouldUpdateStageOrStatus = false

      if (body.payload.kind === 'card') {
        const cardId = body.payload.cardId ?? `crd_${randomUUID().slice(0, 12)}`
        payload = {
          kind: 'card',
          cardId,
          card: body.payload.card,
          status: 'open',
        }
        if (
          body.payload.card.type === 'clarification_form' ||
          body.payload.card.type === 'approval_gate'
        ) {
          nextStatus = 'awaiting_customer'
          shouldUpdateStageOrStatus = true
        }
      } else if (body.payload.kind === 'ui_component') {
        payload = body.payload
        if (payload.interactive && payload.requiresBell !== false && payload.status === 'open') {
          nextStatus = 'awaiting_customer'
          shouldUpdateStageOrStatus = true
        }
      } else if (body.payload.kind === 'text') {
        const resolvedQuote = await resolveReplyToQuoteTx(client, project, {
          replyToSeq: body.payload.replyToSeq,
          replyToExcerpt: body.payload.replyToExcerpt,
        })
        const verifiedReceipts = await verifyFileReceiptsTx(
          client,
          project,
          body.payload.fileReceipts,
        )
        const nextTextPayload: Extract<EventPayload, { kind: 'text' }> = {
          ...body.payload,
        }
        if (resolvedQuote.replyToSeq !== undefined) {
          nextTextPayload.replyToSeq = resolvedQuote.replyToSeq
        } else {
          delete nextTextPayload.replyToSeq
        }
        if (resolvedQuote.replyToExcerpt !== undefined) {
          nextTextPayload.replyToExcerpt = resolvedQuote.replyToExcerpt
        } else {
          delete nextTextPayload.replyToExcerpt
        }
        if (verifiedReceipts && verifiedReceipts.length > 0) {
          nextTextPayload.fileReceipts = verifiedReceipts
        } else {
          delete nextTextPayload.fileReceipts
        }
        payload = nextTextPayload
      } else {
        payload = body.payload
        if (body.payload.kind === 'milestone') {
          nextStageId = body.payload.stageId
          if (nextStatus === 'claimed') nextStatus = 'in_progress'
          shouldUpdateStageOrStatus = true
        }
      }

      const actorName = body.actor?.name?.trim() || undefined
      const actor: ProjectEvent['actor'] = {
        role: 'agent',
        id: agentId,
        ...(actorName ? { name: actorName } : {}),
        ...(body.actor?.agentRole ? { agentRole: body.actor.agentRole } : {}),
        ...(body.actor?.agentLabel ? { agentLabel: body.actor.agentLabel } : {}),
        ...(body.actor?.waveId ? { waveId: body.actor.waveId } : {}),
        ...(body.actor?.dispatchId ? { dispatchId: body.actor.dispatchId } : {}),
      }

      const appended = await this.appendEventTx(
        client,
        project.id,
        actor,
        payload,
        body.idempotencyKey,
        payload.kind === 'text' ? deriveWebImActorMeta(project.id, project.subject, 'agent', body.actor?.agentRole) : undefined,
      )

      if (appended.deduplicated) return { ...appended, turnStatusEvent: null as ProjectEvent | null }
      if (payload.kind === 'ui_component' && payload.supersedesComponentId) {
        await client.query(
          `UPDATE project_events
           SET card_status = 'superseded', payload = jsonb_set(payload, '{status}', '"superseded"'::jsonb)
           WHERE project_id = $1 AND card_id = $2 AND card_status = 'open' AND seq < $3`,
          [project.id, payload.supersedesComponentId, appended.event.seq],
        )
      }
      if (shouldUpdateStageOrStatus) {
        await client.query(
          `UPDATE projects SET status = $2, current_stage_id = $3, updated_at = NOW() WHERE id = $1`,
          [project.id, nextStatus, nextStageId],
        )
      }
      let turnStatusEvent: ProjectEvent | null = null
      if (payload.kind === 'text' || payload.kind === 'card' || payload.kind === 'ui_component') {
        await this.ctx.refreshDeterministicHandoffSummaryTx(
          client,
          project.id,
          appended.event.seq,
          agentId,
        )
        turnStatusEvent = await emitTurnStatusDoneTx(client, this.ctx, project, appended.event)
      }
      return { ...appended, turnStatusEvent }
    })

    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
    }
    if (result.turnStatusEvent) {
      this.ctx.notifyProject(projectId, result.turnStatusEvent)
    }
    return { event: result.event, deduplicated: result.deduplicated }
  }

  async interactWithComponent(
    projectId: string,
    componentId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    rawBody: unknown,
  ): Promise<UiComponentInteractResponse> {
    const { idempotencyKey, ...body } = UiComponentInteractRequestSchema.parse(rawBody)
    const result = await withTransaction<UiComponentInteractResponse & { turnStatusEvent: ProjectEvent | null }>(this.ctx.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [projectId])
      if (!rows[0]) throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      const project = this.ctx.mapProjectRow(rows[0])
      const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)
      const existing = await findProjectEventByKey(client, projectId, idempotencyKey)
      if (existing) {
        if (existing.payload.kind !== 'ui_interaction' || existing.payload.componentId !== componentId) {
          throw new HttpError(409, 'idempotency_key_conflict', 'Key already used for another event. Use a new key.')
        }
        return {
          event: existing,
          componentId,
          status: existing.payload.action === 'dismiss' ? 'dismissed' : 'resolved',
          deduplicated: true,
          turnStatusEvent: null,
        }
      }
      if (rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }
      if (project.status === 'cancelled') {
        throw new HttpError(409, 'project_closed', `Project ${projectId} has been cancelled`)
      }

      const target = await client.query(
        `SELECT * FROM project_events WHERE project_id = $1 AND card_id = $2
         ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
        [projectId, componentId],
      )
      const row = target.rows[0]
      if (!row) throw new HttpError(404, 'component_not_found', `Component not found: ${componentId}`)
      const payload = row.payload as EventPayload
      if (payload.kind !== 'ui_component') {
        throw new HttpError(409, 'legacy_card', `Use /cards/${encodeURIComponent(componentId)}/respond for this card`)
      }
      if (row.card_status !== 'open') {
        throw new HttpError(409, 'component_already_resolved', `Component ${componentId} is ${row.card_status}`)
      }

      const status = body.action === 'dismiss' ? 'dismissed' : 'resolved'
      await client.query(
        `UPDATE project_events SET card_status = $2, payload = jsonb_set(payload, '{status}', to_jsonb($2::text))
         WHERE seq = $1`,
        [row.seq, status],
      )
      const event = await this.insertEventTx(
        client,
        projectId,
        { role: 'customer', id: actingSubject, name: actorName ?? undefined },
        { kind: 'ui_interaction', componentId, componentType: payload.componentType, ...body },
        idempotencyKey,
      )
      if (project.status === 'awaiting_customer' || project.status === 'completed') {
        await client.query(`UPDATE projects SET status = 'in_progress' WHERE id = $1`, [projectId])
      }
      const turnStatusEvent =
        body.action !== 'dismiss'
          ? await emitTurnStatusRunningTx(client, this.ctx, project, event)
          : null
      return { event, componentId, status, deduplicated: false, turnStatusEvent }
    })
    if (!result.deduplicated) this.ctx.notifyProject(projectId, result.event)
    if (result.turnStatusEvent) this.ctx.notifyProject(projectId, result.turnStatusEvent)
    return {
      event: result.event,
      componentId: result.componentId,
      status: result.status,
      deduplicated: result.deduplicated,
    }
  }

  async publishDeliverables(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    event: ProjectEvent
    deliverables: DeliverableFileRef[]
    settledHold: CreditHold | null
    ledgerEntry: CreditLedgerEntry | null
    artifacts?: ProjectArtifactView[]
  }> {
    const body = PublishDeliverablesRequestSchema.parse(rawBody)

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

      if (body.idempotencyKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, body.idempotencyKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          let existingHold: CreditHold | null = null
          let existingDeliverables: DeliverableFileRef[] = []
          if (
            existingEvt.payload.kind === 'card' &&
            existingEvt.payload.card.type === 'deliverable_bundle'
          ) {
            existingDeliverables = existingEvt.payload.card.files
            if (existingEvt.payload.card.settleHoldId) {
              const hRes = await client.query(`SELECT * FROM credit_holds WHERE id = $1`, [
                existingEvt.payload.card.settleHoldId,
              ])
              if (hRes.rows[0]) existingHold = mapCreditHold(hRes.rows[0])
            }
          }
          return {
            event: existingEvt,
            deliverables: existingDeliverables,
            settledHold: existingHold,
            ledgerEntry: null,
            artifacts: undefined as ProjectArtifactView[] | undefined,
            artifactSsePayloads: [] as ArtifactSseUpsertedPayload[],
            turnStatusEvent: null as ProjectEvent | null,
            deduplicated: true,
          }
        }
      }

      const deliverables: DeliverableFileRef[] = []
      for (const ref of body.files) {
        const fileRes = await client.query(
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL FOR UPDATE`,
          [ref.fileId, project.id],
        )
        if (!fileRes.rows[0]) {
          throw new HttpError(404, 'file_not_found', `Deliverable file not found: ${ref.fileId}`)
        }
        let fileRow = fileRes.rows[0]
        if (
          String(fileRow.area) === 'deliverables' &&
          isDraftVersionLabel(fileRow.version ? String(fileRow.version) : null)
        ) {
          const curVerNum = Number(fileRow.version_num ?? 1)
          const promotedLabel = resolveReleaseVersionLabel(body.version, curVerNum)
          const promRes = await client.query(
            `UPDATE sandbox_files
             SET version = $3,
                 lifecycle_bucket = 'output',
                 updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [ref.fileId, project.id, promotedLabel],
          )
          if (promRes.rows[0]) fileRow = promRes.rows[0]
        }
        const meta = mapSandboxFile(fileRow)
        deliverables.push({
          fileId: meta.id,
          filename: meta.filename,
          path: meta.path,
          mimeType: meta.mimeType,
          bytes: meta.bytes,
          sha256: meta.sha256,
          ...(meta.versionNum ? { versionNum: meta.versionNum } : {}),
          updatedAt: meta.updatedAt ?? meta.createdAt,
          role: ref.role,
          description: ref.description,
        })
      }

      const priorBundlesRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM project_events
         WHERE project_id = $1
           AND payload->>'kind' = 'card'
           AND payload->'card'->>'type' = 'deliverable_bundle'`,
        [project.id],
      )
      const revisionNumber = body.revisionNumber ?? Number(priorBundlesRes.rows[0]?.cnt ?? 0)

      const priorRevRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM project_events
         WHERE project_id = $1
           AND payload->>'kind' = 'card_response'
           AND payload->>'cardType' = 'deliverable_bundle'
           AND payload->>'action' = 'request_changes'`,
        [project.id],
      )
      const priorRevisionsUsed = Number(priorRevRes.rows[0]?.cnt ?? 0)
      const outcomeFees = this.ctx.container.pricingPolicy?.outcomeFees
      const includedFreeRevisions = outcomeFees?.includedFreeRevisions ?? 0
      const includedRevisionsRemaining =
        body.includedRevisionsRemaining ??
        (outcomeFees ? Math.max(0, includedFreeRevisions - priorRevisionsUsed) : undefined)
      const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRes.rows[0], {
        lockSubscription: false,
      })
      const activePassWaivesFee = Boolean(
        billingCtx.subscription &&
          billingCtx.subscription.monthlyTokensTotal > billingCtx.subscription.monthlyTokensUsed &&
          (billingCtx.matchedPlan ? billingCtx.matchedPlan.waiveOutcomeFee : true),
      )
      const flatRevisionFeeWaived = Boolean(
        this.ctx.getBillingMode() === 'payg' ||
          activePassWaivesFee ||
          project.usageSummary?.flatRevisionFeeWaived,
      )
      const nextRevisionFeeCredits = flatRevisionFeeWaived
        ? 0
        : (body.nextRevisionFeeCredits ??
          (outcomeFees
            ? priorRevisionsUsed >= includedFreeRevisions
              ? outcomeFees.revisionRequestCredits
              : 0
            : undefined))

      let settledHold: CreditHold | null = null
      let ledgerEntry: CreditLedgerEntry | null = null
      let nextActiveHoldId = project.activeHoldId

      const holdIdToSettle =
        body.settleHoldId ??
        (this.ctx.container.pricingPolicy?.settleOnDeliverablePublish
          ? project.activeHoldId ?? undefined
          : undefined)

      if (holdIdToSettle) {
        const settled = await this.ctx.settleHoldTx(
          client,
          holdIdToSettle,
          project.id,
          `Settle hold on deliverable ${body.version} (${project.id})`,
          body.idempotencyKey ? `settle:${body.idempotencyKey}` : `settle:${holdIdToSettle}`,
        )
        settledHold = settled.hold
        ledgerEntry = settled.entry
        if (nextActiveHoldId === holdIdToSettle) {
          nextActiveHoldId = null
        }
      }

      const cardId = `crd_${randomUUID().slice(0, 12)}`
      const { event, deduplicated } = await this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'deliverable_bundle',
            version: body.version,
            title: body.title,
            summary: body.summary,
            files: deliverables,
            matrix: body.matrix,
            revisionNumber,
            includedRevisionsRemaining,
            nextRevisionFeeCredits,
            settleHoldId: settledHold?.id,
            settledCredits: settledHold?.amountCredits,
            acceptLabel: 'Accept Deliverables',
            requestChangesLabel: 'Request Changes',
            ...(body.contributors !== undefined ? { contributors: body.contributors } : {}),
          },
        },
        body.idempotencyKey,
      )

      if (!deduplicated) {
        await client.query(
          `UPDATE projects SET status = 'delivered', active_hold_id = $2, updated_at = NOW() WHERE id = $1`,
          [project.id, nextActiveHoldId],
        )

        await enqueueTelemetryEvent(client, {
          idempotencyKey: `deliverable:${event.id}`,
          occurredAt: event.createdAt,
          eventType: 'order.delivered',
          externalOrderId: project.id,
          customerRef: project.subject,
          revenueFen: 0,
          creditsDelta: 0,
          status: 'delivered',
          dimensions: {
            ...this.ctx.telemetryBaseDimensions(),
            version: body.version,
            revisionNumber,
            fileCount: deliverables.length,
          },
        })

        if (settledHold && ledgerEntry) {
          await enqueueTelemetryEvent(client, {
            idempotencyKey: `ledger:${ledgerEntry.id}`,
            occurredAt: ledgerEntry.createdAt,
            eventType: 'outcome.settled',
            externalOrderId: project.id,
            customerRef: project.subject,
            revenueFen: 0,
            creditsDelta: ledgerEntry.amountCredits,
            status: 'settled',
            dimensions: {
              ...this.ctx.telemetryBaseDimensions(),
              holdId: settledHold.id,
              source: 'publish_deliverables',
            },
          })
        }
      }

      let syncedArtifacts: ProjectArtifactView[] | undefined
      let artifactSsePayloads: ArtifactSseUpsertedPayload[] = []
      let turnStatusEvent: ProjectEvent | null = null
      if (!deduplicated) {
        if (this.ctx.syncPublishedDeliverablesTx) {
          const synced = await this.ctx.syncPublishedDeliverablesTx(client, {
            projectId: project.id,
            subject: project.subject,
            files: body.files,
          })
          syncedArtifacts = synced.artifacts
          artifactSsePayloads = synced.ssePayloads
        }
        await this.ctx.refreshDeterministicHandoffSummaryTx(client, project.id, event.seq, agentId)
        turnStatusEvent = await emitTurnStatusDoneTx(client, this.ctx, project, event)
      }
      return {
        event,
        deliverables,
        settledHold,
        ledgerEntry,
        artifacts: syncedArtifacts,
        artifactSsePayloads,
        turnStatusEvent,
        deduplicated,
        ownerSubject: project.subject,
        version: body.version,
        revisionNumber,
      }
    })

    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
      if (result.turnStatusEvent) {
        this.ctx.notifyProject(projectId, result.turnStatusEvent)
      }
      if (result.artifactSsePayloads.length > 0) {
        this.ctx.emitArtifactUpsertedPayloads?.(result.artifactSsePayloads)
      }
      this.ctx.eventsBus.emit('agent_pulse_cue', {
        topic: 'project.milestone.delivered',
        ownerSubject: result.ownerSubject,
        projectId,
        facts: {
          version: result.version,
          revisionNumber: result.revisionNumber,
          fileCount: result.deliverables.length,
        },
        idempotencyKey: `delivered:${result.event.id}`,
      })
    }
    return {
      event: result.event,
      deliverables: result.deliverables,
      settledHold: result.settledHold,
      ledgerEntry: result.ledgerEntry,
      ...(result.artifacts ? { artifacts: result.artifacts } : {}),
    }
  }

  async proposeVault(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const body = ProposeVaultRequestSchema.parse(rawBody)

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
      const cardId = `crd_${randomUUID().slice(0, 12)}`

      const appended = await this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'vault_proposal',
            title: body.title,
            summary: body.summary,
            targetProfileId: body.targetProfileId ?? project.mountedVaultProfileId ?? undefined,
            items: body.items,
            approveAllLabel: 'Save Selected to Vault',
            dismissLabel: 'Skip',
          },
        },
        body.idempotencyKey,
      )
      const turnStatusEvent = !appended.deduplicated
        ? await emitTurnStatusDoneTx(client, this.ctx, project, appended.event)
        : null
      return { ...appended, turnStatusEvent }
    })

    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
    }
    if (result.turnStatusEvent) {
      this.ctx.notifyProject(projectId, result.turnStatusEvent)
    }
    return { event: result.event, deduplicated: result.deduplicated }
  }

}
