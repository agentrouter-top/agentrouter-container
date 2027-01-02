import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  CreateAnnotationBatchRequestSchema,
  CreateAnnotationRequestSchema,
  ListAnnotationsQuerySchema,
  ResolveAnnotationsRequestSchema,
  UpdateAnnotationRequestSchema,
  type ArtifactAnchor,
  type Project,
  type ProjectAnnotation,
  type ProjectEvent,
  type ProjectUsageSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapProjectAnnotation, mapProjectEvent } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'

export class AnnotationsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async verifyAnnotationTargetTx(
    client: PoolClient,
    projectId: string,
    subject: string,
    anchor: ArtifactAnchor,
    hideWorking = false,
  ): Promise<void> {
    if (anchor.targetKind === 'file') {
      const { rows } = await client.query(
        hideWorking
          ? `SELECT id FROM sandbox_files
             WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'`
          : `SELECT id FROM sandbox_files
             WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
        [anchor.targetId, projectId],
      )
      if (!rows[0]) {
        throw new HttpError(404, 'target_not_found', `Target file not found: ${anchor.targetId}`)
      }
      return
    }
    if (anchor.targetKind === 'space_file') {
      const { rows } = await client.query(
        `SELECT id FROM space_files
         WHERE id = $1 AND (scope = 'shared_studio' OR (scope = 'shared_customer' AND owner_subject = $2))`,
        [anchor.targetId, subject],
      )
      if (!rows[0]) {
        throw new HttpError(
          404,
          'target_not_found',
          `Target space file not found: ${anchor.targetId}`,
        )
      }
      return
    }
    if (anchor.targetKind === 'timeline_event') {
      const { rows } = await client.query(
        `SELECT id FROM project_events WHERE id = $1 AND project_id = $2`,
        [anchor.targetId, projectId],
      )
      if (!rows[0]) {
        throw new HttpError(
          404,
          'target_not_found',
          `Target timeline event not found: ${anchor.targetId}`,
        )
      }
    }
  }

  async listAnnotations(
    projectId: string,
    rawQuery: unknown,
    expectedSubject?: string | ProjectAccessContext,
    preloadedProject?: Project,
  ): Promise<{ projectId: string; annotations: ProjectAnnotation[] }> {
    const project = preloadedProject ?? (await this.ctx.getProjectOrThrow(projectId, expectedSubject))
    const query = ListAnnotationsQuerySchema.parse(rawQuery)

    const conditions = ['project_id = $1']
    const params: unknown[] = [projectId]
    if (shouldHideWorkingArea(project, expectedSubject)) {
      conditions.push(
        `NOT (target_kind = 'file' AND target_id IN (SELECT id FROM sandbox_files WHERE project_id = $1 AND area = 'working'))`,
      )
    }
    if (query.targetId) {
      params.push(query.targetId)
      conditions.push(`target_id = $${params.length}`)
    }
    if (query.status) {
      params.push(query.status)
      conditions.push(`status = $${params.length}`)
    }
    if (query.batchId) {
      params.push(query.batchId)
      conditions.push(`batch_id = $${params.length}`)
    }

    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM project_annotations
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at ASC, id ASC`,
      params,
    )
    return {
      projectId,
      annotations: rows.map(mapProjectAnnotation),
    }
  }

  async createAnnotation(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    rawBody: unknown,
  ): Promise<{ annotation: ProjectAnnotation; event: ProjectEvent }> {
    const body = CreateAnnotationRequestSchema.parse(rawBody)
    const presets = this.ctx.getAnnotationPresets()
    const preset = presets.find((p) => p.id === body.presetId)
    if (!preset) {
      throw new HttpError(
        400,
        'invalid_annotation_preset',
        `Unknown annotation preset "${body.presetId}"`,
      )
    }
    const comment = body.comment?.trim() ? body.comment.trim() : null
    if (preset.requiresComment && !comment) {
      throw new HttpError(
        400,
        'comment_required',
        `Annotation preset "${preset.id}" requires a non-empty comment`,
      )
    }

    let result: {
      annotation: ProjectAnnotation
      event: ProjectEvent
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
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept annotations`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept annotations`,
          )
        }

        // Do NOT gate on uploadUnlocked in consult mode
        const quotaCheck = await this.ctx.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        await this.verifyAnnotationTargetTx(
          client,
          project.id,
          actingSubject,
          body.anchor,
          shouldHideWorkingArea(project, expectedAccess),
        )

        const annotationId = `ann_${randomUUID().slice(0, 12)}`
        const { event } = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject, name: actorName ?? undefined },
          {
            kind: 'annotation',
            annotationId,
            presetId: preset.id,
            presetLabel: preset.label,
            intent: preset.intent,
            status: 'open',
            anchor: body.anchor,
            ...(comment !== null ? { comment } : {}),
          },
        )

        const { rows } = await client.query(
          `INSERT INTO project_annotations (
             id, project_id, target_kind, target_id, anchor_json,
             preset_id, preset_label, intent, comment, status,
             batch_id, triage_decision, specialist_role,
             created_by_role, created_by_id, created_by_name,
             event_seq, resolution_seq, resolution_note, metadata,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5::jsonb,
             $6, $7, $8, $9, 'open',
             NULL, NULL, NULL,
             'customer', $10, $11,
             $12, NULL, NULL, $13::jsonb,
             NOW(), NOW()
           )
           RETURNING *`,
          [
            annotationId,
            project.id,
            body.anchor.targetKind,
            body.anchor.targetId,
            JSON.stringify(body.anchor),
            preset.id,
            preset.label,
            preset.intent,
            comment,
            actingSubject,
            actorName?.trim() || null,
            event.seq,
            JSON.stringify(body.metadata ?? {}),
          ],
        )

        return {
          annotation: mapProjectAnnotation(rows[0]!),
          event,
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
    this.ctx.notifyProject(projectId, result.event)
    this.ctx.notifyAnnotation(projectId, result.annotation)
    return { annotation: result.annotation, event: result.event }
  }

  async createAnnotationBatch(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    rawBody: unknown,
  ): Promise<{ batchId: string; annotations: ProjectAnnotation[]; event: ProjectEvent }> {
    const body = CreateAnnotationBatchRequestSchema.parse(rawBody)
    const presets = this.ctx.getAnnotationPresets()
    const presetMap = new Map(presets.map((p) => [p.id, p]))

    const prepared = body.items.map((item) => {
      const preset = presetMap.get(item.presetId)
      if (!preset) {
        throw new HttpError(
          400,
          'invalid_annotation_preset',
          `Unknown annotation preset "${item.presetId}"`,
        )
      }
      const comment = item.comment?.trim() ? item.comment.trim() : null
      if (preset.requiresComment && !comment) {
        throw new HttpError(
          400,
          'comment_required',
          `Annotation preset "${preset.id}" requires a non-empty comment`,
        )
      }
      return {
        item,
        preset,
        comment,
        annotationId: `ann_${randomUUID().slice(0, 12)}`,
      }
    })

    let result: {
      batchId: string
      annotations: ProjectAnnotation[]
      event: ProjectEvent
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
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept annotations`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept annotations`,
          )
        }

        // Do NOT gate on uploadUnlocked in consult mode
        const quotaCheck = await this.ctx.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const hideWorking = shouldHideWorkingArea(project, expectedAccess)
        const checkedTargets = new Set<string>()
        for (const entry of prepared) {
          const key = `${entry.item.anchor.targetKind}:${entry.item.anchor.targetId}`
          if (!checkedTargets.has(key)) {
            await this.verifyAnnotationTargetTx(
              client,
              project.id,
              actingSubject,
              entry.item.anchor,
              hideWorking,
            )
            checkedTargets.add(key)
          }
        }

        const batchId = `bat_${randomUUID().slice(0, 12)}`
        const summary = body.summary?.trim() ? body.summary.trim() : undefined
        const { event } = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject, name: actorName ?? undefined },
          {
            kind: 'annotation_batch',
            batchId,
            annotationIds: prepared.map((p) => p.annotationId),
            ...(summary ? { summary } : {}),
          },
        )

        const annotations: ProjectAnnotation[] = []
        for (const entry of prepared) {
          const { rows } = await client.query(
            `INSERT INTO project_annotations (
               id, project_id, target_kind, target_id, anchor_json,
               preset_id, preset_label, intent, comment, status,
               batch_id, triage_decision, specialist_role,
               created_by_role, created_by_id, created_by_name,
               event_seq, resolution_seq, resolution_note, metadata,
               created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5::jsonb,
               $6, $7, $8, $9, 'open',
               $10, NULL, NULL,
               'customer', $11, $12,
               $13, NULL, NULL, $14::jsonb,
               NOW(), NOW()
             )
             RETURNING *`,
            [
              entry.annotationId,
              project.id,
              entry.item.anchor.targetKind,
              entry.item.anchor.targetId,
              JSON.stringify(entry.item.anchor),
              entry.preset.id,
              entry.preset.label,
              entry.preset.intent,
              entry.comment,
              batchId,
              actingSubject,
              actorName?.trim() || null,
              event.seq,
              JSON.stringify(entry.item.metadata ?? {}),
            ],
          )
          annotations.push(mapProjectAnnotation(rows[0]!))
        }

        return {
          batchId,
          annotations,
          event,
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
    this.ctx.notifyProject(projectId, result.event)
    for (const ann of result.annotations) {
      this.ctx.notifyAnnotation(projectId, ann)
    }
    return {
      batchId: result.batchId,
      annotations: result.annotations,
      event: result.event,
    }
  }

  async updateAnnotationAsCustomer(
    projectId: string,
    annotationId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ annotation: ProjectAnnotation }> {
    const body = UpdateAnnotationRequestSchema.parse(rawBody)
    if (
      body.triageDecision !== undefined ||
      body.batchId !== undefined ||
      body.specialistRole !== undefined ||
      body.resolutionNote !== undefined
    ) {
      throw new HttpError(
        403,
        'forbidden',
        'Customers cannot modify agent triage or resolution fields',
      )
    }
    if (body.status !== undefined && body.status !== 'open' && body.status !== 'dismissed') {
      throw new HttpError(
        403,
        'forbidden',
        'Customers may only update annotation status to "open" or "dismissed"',
      )
    }

    const annotation = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(project, expectedAccess)
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${project.id} has been purged and can no longer modify annotations`,
        )
      }
      if (project.status === 'cancelled' || project.status === 'completed') {
        throw new HttpError(
          409,
          'project_closed',
          `Project ${project.id} is ${project.status} and can no longer modify annotations`,
        )
      }

      const existingRes = await client.query(
        `SELECT * FROM project_annotations WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [annotationId, projectId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${annotationId}`)
      }
      if (
        shouldHideWorkingArea(project, expectedAccess) &&
        String(existing.target_kind) === 'file'
      ) {
        const targetFileRes = await client.query(
          `SELECT area FROM sandbox_files WHERE id = $1 AND project_id = $2`,
          [String(existing.target_id), projectId],
        )
        if (targetFileRes.rows[0] && String(targetFileRes.rows[0].area) === 'working') {
          throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${annotationId}`)
        }
      }

      const nextComment =
        body.comment !== undefined
          ? body.comment?.trim()
            ? body.comment.trim()
            : null
          : (existing.comment !== null && existing.comment !== undefined
              ? String(existing.comment)
              : null)
      const nextStatus = body.status ?? String(existing.status)

      const { rows } = await client.query(
        `UPDATE project_annotations
         SET comment = $3, status = $4, updated_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [annotationId, projectId, nextComment, nextStatus],
      )
      return mapProjectAnnotation(rows[0]!)
    })

    this.ctx.notifyAnnotation(projectId, annotation)
    return { annotation }
  }

  async updateAnnotationAsBridge(
    projectId: string,
    annotationId: string,
    rawBody: unknown,
  ): Promise<{ annotation: ProjectAnnotation }> {
    const body = UpdateAnnotationRequestSchema.parse(rawBody)

    const annotation = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${projectId} has been purged and can no longer modify annotations`,
        )
      }

      const existingRes = await client.query(
        `SELECT * FROM project_annotations WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [annotationId, projectId],
      )
      const existing = existingRes.rows[0]
      if (!existing) {
        throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${annotationId}`)
      }

      const nextComment =
        body.comment !== undefined
          ? body.comment?.trim()
            ? body.comment.trim()
            : null
          : (existing.comment !== null && existing.comment !== undefined
              ? String(existing.comment)
              : null)
      const nextStatus = body.status ?? String(existing.status)
      const nextTriageDecision =
        body.triageDecision !== undefined
          ? body.triageDecision
          : (existing.triage_decision ? String(existing.triage_decision) : null)
      const nextBatchId =
        body.batchId !== undefined
          ? body.batchId
          : (existing.batch_id ? String(existing.batch_id) : null)
      const nextSpecialistRole =
        body.specialistRole !== undefined
          ? body.specialistRole
          : (existing.specialist_role ? String(existing.specialist_role) : null)
      const nextResolutionNote =
        body.resolutionNote !== undefined
          ? body.resolutionNote?.trim()
            ? body.resolutionNote.trim()
            : null
          : (existing.resolution_note !== null && existing.resolution_note !== undefined
              ? String(existing.resolution_note)
              : null)

      const { rows } = await client.query(
        `UPDATE project_annotations
         SET comment = $3,
             status = $4,
             triage_decision = $5,
             batch_id = $6,
             specialist_role = $7,
             resolution_note = $8,
             updated_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [
          annotationId,
          projectId,
          nextComment,
          nextStatus,
          nextTriageDecision,
          nextBatchId,
          nextSpecialistRole,
          nextResolutionNote,
        ],
      )
      return mapProjectAnnotation(rows[0]!)
    })

    this.ctx.notifyAnnotation(projectId, annotation)
    return { annotation }
  }

  async resolveAnnotationsAsBridge(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    annotations: ProjectAnnotation[]
    event: ProjectEvent
    deduplicated: boolean
  }> {
    const body = ResolveAnnotationsRequestSchema.parse(rawBody)
    const uniqueIds = [...new Set(body.annotationIds)]
    const eventIdemKey = body.idempotencyKey ? `resolve:${body.idempotencyKey}` : undefined

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRes.rows[0].purged_at) {
        throw new HttpError(
          409,
          'project_purged',
          `Project ${projectId} has been purged and can no longer resolve annotations`,
        )
      }
      const agentId =
        agentIdHeader ?? (projRes.rows[0].claimed_by ? String(projRes.rows[0].claimed_by) : 'agent')

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          const annRes = await client.query(
            `SELECT * FROM project_annotations
             WHERE project_id = $1 AND id = ANY($2::text[])
             ORDER BY created_at ASC, id ASC`,
            [projectId, uniqueIds],
          )
          return {
            annotations: annRes.rows.map(mapProjectAnnotation),
            event: existingEvt,
            deduplicated: true,
          }
        }
      }

      const targetRes = await client.query(
        `SELECT id FROM project_annotations
         WHERE project_id = $1 AND id = ANY($2::text[])
         FOR UPDATE`,
        [projectId, uniqueIds],
      )
      const foundIds = new Set(targetRes.rows.map((r) => String(r.id)))
      const missingId = uniqueIds.find((id) => !foundIds.has(id))
      if (missingId) {
        throw new HttpError(404, 'annotation_not_found', `Annotation not found: ${missingId}`)
      }

      const note = body.note?.trim() ? body.note.trim() : undefined
      const { event } = await this.ctx.appendEventTx(
        client,
        projectId,
        { role: 'agent', id: agentId },
        {
          kind: 'annotation_resolution',
          annotationIds: uniqueIds,
          status: body.status,
          ...(body.triageDecision ? { triageDecision: body.triageDecision } : {}),
          ...(body.specialistRole ? { specialistRole: body.specialistRole } : {}),
          ...(note ? { note } : {}),
          ...(body.targetAnchor ? { targetAnchor: body.targetAnchor } : {}),
        },
        eventIdemKey,
      )

      const updatedRes = await client.query(
        `UPDATE project_annotations
         SET status = $3,
             triage_decision = COALESCE($4::text, triage_decision),
             specialist_role = COALESCE($5::text, specialist_role),
             resolution_note = COALESCE($6::text, resolution_note),
             resolution_seq = $7,
             updated_at = NOW()
         WHERE project_id = $1 AND id = ANY($2::text[])
         RETURNING *`,
        [
          projectId,
          uniqueIds,
          body.status,
          body.triageDecision ?? null,
          body.specialistRole ?? null,
          note ?? null,
          event.seq,
        ],
      )

      const byId = new Map(updatedRes.rows.map((r) => [String(r.id), mapProjectAnnotation(r)]))
      const ordered = uniqueIds
        .map((id) => byId.get(id))
        .filter((a): a is ProjectAnnotation => Boolean(a))

      await this.ctx.refreshDeterministicHandoffSummaryTx(client, projectId, event.seq, agentId)

      return {
        annotations: ordered,
        event,
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
      for (const ann of result.annotations) {
        this.ctx.notifyAnnotation(projectId, ann)
      }
    }
    return result
  }

}
