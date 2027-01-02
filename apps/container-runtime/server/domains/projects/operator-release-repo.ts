import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  PublishReleaseInputSchema,
  SafeRelativePathSchema,
  UpdateReleaseModeInputSchema,
  type DeliverableFileRef,
  type Project,
  type ProjectEvent,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import {
  loadSubjectAutoReleaseOverride,
  resolveSubjectEffectiveReleaseModeWithOverride,
} from '../operator/operator-overrides-query.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapSandboxFile } from '../shared/mappers.ts'
import type { OperatorProjectSummary, StoreDomainContext } from '../shared/types.ts'

const CloneInputsBodySchema = z.object({
  targetSubject: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(200).optional(),
})

export class OperatorReleaseDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async listProjectsForOperator(
    limit = 100,
    options?: { containerId?: string | null },
  ): Promise<OperatorProjectSummary[]> {
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    const containerIdFilter = options?.containerId?.trim() || null
    const { rows } = containerIdFilter
      ? await this.ctx.pool.query(
          `SELECT p.*,
                  ca.display_name AS customer_display_name,
                  ca.username AS customer_username
           FROM projects p
           LEFT JOIN customer_accounts ca ON ca.subject = p.subject
           WHERE p.container_id = $1 AND p.purged_at IS NULL AND p.status <> 'purged'
           ORDER BY p.updated_at DESC, p.created_at DESC
           LIMIT $2`,
          [containerIdFilter, boundedLimit],
        )
      : await this.ctx.pool.query(
          `SELECT p.*,
                  ca.display_name AS customer_display_name,
                  ca.username AS customer_username
           FROM projects p
           LEFT JOIN customer_accounts ca ON ca.subject = p.subject
           WHERE p.purged_at IS NULL AND p.status <> 'purged'
           ORDER BY p.updated_at DESC, p.created_at DESC
           LIMIT $1`,
          [boundedLimit],
        )
    if (rows.length === 0) return []

    const projects = await this.ctx.enrichProjectRows(rows)
    const projectIds = projects.map((p) => p.id)

    const countsRes = await this.ctx.pool.query(
      `SELECT project_id, area, COUNT(*)::int AS cnt
       FROM sandbox_files
       WHERE project_id = ANY($1::text[])
         AND purged_at IS NULL
         AND deleted_at IS NULL
         AND filename NOT LIKE '.ar-%'
         AND path NOT LIKE '.ar-%'
         AND path NOT LIKE 'specialists/%'
         AND path NOT LIKE 'working/specialists/%'
       GROUP BY project_id, area`,
      [projectIds],
    )

    const countsByProject = new Map<string, { inputs: number; working: number; deliverables: number }>()
    for (const r of countsRes.rows) {
      const pid = String(r.project_id)
      const cur = countsByProject.get(pid) ?? { inputs: 0, working: 0, deliverables: 0 }
      const area = String(r.area)
      const cnt = Number(r.cnt ?? 0)
      if (area === 'inputs') cur.inputs = cnt
      else if (area === 'working') cur.working = cnt
      else if (area === 'deliverables') cur.deliverables = cnt
      countsByProject.set(pid, cur)
    }

    return projects.map((proj, idx) => {
      const rawRow = rows[idx]!
      const counts = countsByProject.get(proj.id) ?? { inputs: 0, working: 0, deliverables: 0 }
      const customerUsername = rawRow.customer_username ? String(rawRow.customer_username) : null
      const customerDisplayName = rawRow.customer_display_name
        ? String(rawRow.customer_display_name)
        : customerUsername
          ? customerUsername
          : proj.subject.startsWith('gst_')
            ? '访客客户'
            : proj.subject
      return {
        ...proj,
        customerDisplayName,
        customerUsername,
        inputsCount: counts.inputs,
        workingCount: counts.working,
        deliverablesCount: counts.deliverables,
        fileCounts: { ...counts },
      }
    })
  }

  async updateProjectReleaseMode(
    projectId: string,
    rawBody: unknown,
  ): Promise<{ project: Project }> {
    const body = UpdateReleaseModeInputSchema.parse(rawBody)
    const updatedRow = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }
      const res = await client.query(
        `UPDATE projects
         SET delivery_release_mode = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, body.deliveryReleaseMode],
      )
      return res.rows[0]!
    })
    const enriched = await this.ctx.enrichProjectRows([updatedRow])
    const updated = enriched[0]!
    this.ctx.eventsBus.emit(`release_mode:${projectId}`, updated.deliveryReleaseMode ?? 'auto')
    return { project: updated }
  }

  async publishOperatorRelease(
    projectId: string,
    operator: { subject: string; name?: string | null },
    rawBody: unknown,
  ): Promise<{
    project: Project
    deliveredFiles: SandboxFile[]
    event: ProjectEvent
    textEvent: ProjectEvent | null
  }> {
    const body = PublishReleaseInputSchema.parse(rawBody)
    const requestedIds = Array.from(new Set(body.workingFileIds ?? []))
    const requestedPaths = Array.from(new Set(body.workingPaths ?? []))

    const preProjRes = await this.ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!preProjRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    if (preProjRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
    }
    const preProject = this.ctx.mapProjectRow(preProjRes.rows[0])

    const workingRes = await this.ctx.pool.query(
      `SELECT * FROM sandbox_files
       WHERE project_id = $1 AND area = 'working' AND purged_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at ASC`,
      [projectId],
    )
    const workingById = new Map<string, Record<string, unknown>>()
    const workingByPath = new Map<string, Record<string, unknown>>()
    for (const r of workingRes.rows) {
      workingById.set(String(r.id), r)
      workingByPath.set(String(r.path), r)
    }

    const chosenRows: Record<string, unknown>[] = []
    const seenIds = new Set<string>()
    for (const fid of requestedIds) {
      const row = workingById.get(fid)
      if (!row) {
        throw new HttpError(404, 'file_not_found', `Working draft file not found: ${fid}`)
      }
      if (!seenIds.has(fid)) {
        seenIds.add(fid)
        chosenRows.push(row)
      }
    }
    for (const p of requestedPaths) {
      const normalized = p.replace(/^\/+/, '').replace(/^working\//, '')
      const row = workingByPath.get(p) ?? workingByPath.get(normalized)
      if (!row) {
        throw new HttpError(404, 'file_not_found', `Working draft path not found: ${p}`)
      }
      const fid = String(row.id)
      if (!seenIds.has(fid)) {
        seenIds.add(fid)
        chosenRows.push(row)
      }
    }
    if (chosenRows.length === 0) {
      throw new HttpError(400, 'no_working_files_selected', '请选择至少一份工作草稿进行正式交付')
    }

    const priorBundlesRes = await this.ctx.pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM project_events
       WHERE project_id = $1
         AND payload->>'kind' = 'card'
         AND payload->'card'->>'type' = 'deliverable_bundle'`,
      [projectId],
    )
    const priorBundleCount = Number(priorBundlesRes.rows[0]?.cnt ?? 0)
    const releaseVersion = body.version?.trim() || `v1.${priorBundleCount}`
    const safeVersionSeg = releaseVersion.replace(/[^a-zA-Z0-9._-]/g, '_') || 'v1.0'

    const stagedCopies: Array<{
      newFileId: string
      relPath: string
      filename: string
      mimeType: string
      stored: { storageRelPath: string; bytes: number; sha256: string }
    }> = []

    try {
      for (const row of chosenRows) {
        const bytes = await this.ctx.storage.readStoredFile(
          String(row.storage_rel_path),
          String(row.sha256),
        )
        const filename = String(row.filename)
        const relPath = SafeRelativePathSchema.parse(`${safeVersionSeg}/${filename}`)
        const newFileId = `fil_${randomUUID().slice(0, 12)}`
        const stored = await this.ctx.storage.writeProjectFile({
          subject: preProject.subject,
          projectId: preProject.id,
          area: 'deliverables',
          fileId: newFileId,
          relativePath: relPath,
          data: bytes,
          expectedSha256: String(row.sha256),
        })
        stagedCopies.push({
          newFileId,
          relPath,
          filename,
          mimeType: String(row.mime_type),
          stored,
        })
      }

      const txResult = await withTransaction(this.ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        if (projRes.rows[0].purged_at) {
          throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
        }
        const project = this.ctx.mapProjectRow(projRes.rows[0])

        const deliveredFiles: SandboxFile[] = []
        const deliverableRefs: DeliverableFileRef[] = []

        for (const copy of stagedCopies) {
          const fileRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES ($1, $2, $3, 'deliverables', $4, $5, $6, $7, $8, $9, 'agent', $10, NOW(), NOW())
             RETURNING *`,
            [
              copy.newFileId,
              project.id,
              project.subject,
              copy.relPath,
              copy.filename,
              copy.mimeType,
              copy.stored.bytes,
              copy.stored.sha256,
              releaseVersion,
              copy.stored.storageRelPath,
            ],
          )
          const mapped = mapSandboxFile(fileRes.rows[0]!)
          deliveredFiles.push(mapped)
          deliverableRefs.push({
            fileId: mapped.id,
            filename: mapped.filename,
            path: mapped.path,
            mimeType: mapped.mimeType,
            bytes: mapped.bytes,
            sha256: mapped.sha256,
            role: 'primary',
            description: '人工审核定稿正式交付件',
          })
        }

        const actorName = operator.name?.trim() || '专属交付团队'
        const deliveryMessage = body.message?.trim() || ''
        // Keep the delivery message cleanly on the deliverable_bundle card so it is not duplicated back-to-back.
        const textEvent: ProjectEvent | null = null

        let nextActiveHoldId = project.activeHoldId
        let settledHoldId: string | undefined
        let settledCredits: number | undefined
        if (this.ctx.container.pricingPolicy?.settleOnDeliverablePublish && project.activeHoldId) {
          const settled = await this.ctx.settleHoldTx(
            client,
            project.activeHoldId,
            project.id,
            `Settle hold on operator release ${releaseVersion} (${project.id})`,
            `settle:operator_release:${project.id}:${project.activeHoldId}`,
          )
          settledHoldId = settled.hold.id
          settledCredits = settled.hold.amountCredits
          nextActiveHoldId = null
        }

        const cardId = `crd_${randomUUID().slice(0, 12)}`
        const bundleSummary =
          deliveryMessage ||
          '专属交付团队已完成本轮人工把关与审核定稿，成稿已推送至右侧画布，请查收并确认验收。'
        const appendedCard = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'agent', id: operator.subject, name: actorName },
          {
            kind: 'card',
            cardId,
            status: 'open',
            card: {
              type: 'deliverable_bundle',
              version: releaseVersion,
              title: body.title?.trim() || `正式交付成稿 (${releaseVersion})`,
              summary: bundleSummary,
              files: deliverableRefs,
              revisionNumber: priorBundleCount,
              ...(settledHoldId ? { settleHoldId: settledHoldId, settledCredits } : {}),
              acceptLabel: '确认验收',
              requestChangesLabel: '提出修改意见',
            },
          },
        )

        const fileUpdatedEvents: ProjectEvent[] = []
        if (deliveredFiles[0]) {
          const primaryFile = deliveredFiles[0]
          const appendedUpdate = await this.ctx.appendEventTx(
            client,
            project.id,
            { role: 'agent', id: operator.subject, name: actorName },
            {
              kind: 'file_updated',
              fileId: primaryFile.id,
              filename: primaryFile.filename,
              version: releaseVersion,
              summary: `已正式发布 ${releaseVersion} 成稿`,
              agentLabel: actorName,
            },
          )
          fileUpdatedEvents.push(appendedUpdate.event)
        }

        const updatedProjRes = await client.query(
          `UPDATE projects
           SET status = 'delivered', active_hold_id = $2, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [project.id, nextActiveHoldId],
        )

        await enqueueTelemetryEvent(client, {
          idempotencyKey: `deliverable:${appendedCard.event.id}`,
          occurredAt: appendedCard.event.createdAt,
          eventType: 'order.delivered',
          externalOrderId: project.id,
          customerRef: project.subject,
          revenueFen: 0,
          creditsDelta: 0,
          status: 'delivered',
          dimensions: {
            ...this.ctx.telemetryBaseDimensions(),
            version: releaseVersion,
            fileCount: deliveredFiles.length,
            source: 'operator_publish_release',
          },
        })

        return {
          updatedRow: updatedProjRes.rows[0]!,
          deliveredFiles,
          event: appendedCard.event,
          textEvent,
          fileUpdatedEvents,
        }
      })

      if (txResult.textEvent) {
        this.ctx.notifyProject(projectId, txResult.textEvent)
      }
      this.ctx.notifyProject(projectId, txResult.event)
      for (const fu of txResult.fileUpdatedEvents) {
        this.ctx.notifyProject(projectId, fu)
      }
      const enriched = await this.ctx.enrichProjectRows([txResult.updatedRow])
      return {
        project: enriched[0]!,
        deliveredFiles: txResult.deliveredFiles,
        event: txResult.event,
        textEvent: txResult.textEvent,
      }
    } catch (err) {
      for (const copy of stagedCopies) {
        await this.ctx.storage.deleteStoredFile(copy.stored.storageRelPath).catch(() => {})
      }
      throw err
    }
  }

  async cloneProjectInputs(
    sourceProjectId: string,
    rawBody: unknown,
  ): Promise<{
    project: Project
    copiedFiles: number
    copiedBytes: number
    files: SandboxFile[]
  }> {
    const body = CloneInputsBodySchema.parse(rawBody)
    const srcProjRes = await this.ctx.pool.query(`SELECT * FROM projects WHERE id = $1`, [
      sourceProjectId,
    ])
    if (!srcProjRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${sourceProjectId}`)
    }
    if (srcProjRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${sourceProjectId} has been purged`)
    }
    const sourceProject = this.ctx.mapProjectRow(srcProjRes.rows[0])

    // Strictly copy ONLY `area = 'inputs' AND purged_at IS NULL` — zero working/, zero deliverables/, zero events!
    const inputFilesRes = await this.ctx.pool.query(
      `SELECT * FROM sandbox_files
       WHERE project_id = $1 AND area = 'inputs' AND purged_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at ASC`,
      [sourceProject.id],
    )

    const newProjectId = `prj_${randomUUID().slice(0, 12)}`
    const targetSubject = body.targetSubject
    const newTitle = body.title?.trim() || `${sourceProject.title} (输入克隆)`

    const stagedCopies: Array<{
      newFileId: string
      relativePath: string
      filename: string
      mimeType: string
      version: string | null
      stored: { storageRelPath: string; bytes: number; sha256: string }
    }> = []

    try {
      for (const row of inputFilesRes.rows) {
        const newFileId = `fil_${randomUUID().slice(0, 12)}`
        const relativePath = SafeRelativePathSchema.parse(String(row.path))
        const expectedBytes = Number(row.bytes)
        const expectedSha256 = String(row.sha256)
        const copied = await this.ctx.storage.copyProjectFileBlob({
          sourceSubject: sourceProject.subject,
          sourceProjectId: sourceProject.id,
          sourceStorageRelPath: String(row.storage_rel_path),
          expectedSourceSha256: expectedSha256,
          expectedBytes,
          subject: targetSubject,
          projectId: newProjectId,
          area: 'inputs',
          fileId: newFileId,
          relativePath,
        })
        if (!copied) {
          throw new HttpError(
            500,
            'clone_blob_copy_failed',
            `Failed to copy input blob for file ${String(row.id)} (${String(row.path)})`,
          )
        }
        stagedCopies.push({
          newFileId,
          relativePath,
          filename: String(row.filename),
          mimeType: String(row.mime_type),
          version: row.version ? String(row.version) : null,
          stored: copied,
        })
      }

      const txResult = await withTransaction(this.ctx.pool, async (client) => {
        const activeBilling = await this.ctx.resolveActiveBillingAccountTx(
          client,
          targetSubject,
          null,
          { grantStarter: true },
        )
        const dbAutoRelease = await loadSubjectAutoReleaseOverride(client, targetSubject)
        const deliveryReleaseMode = resolveSubjectEffectiveReleaseModeWithOverride({
          dbAutoRelease,
          globalDeliveryReleaseMode: this.ctx.deliveryReleaseMode,
          autoReleaseSubjects: this.ctx.autoReleaseSubjects,
          subject: targetSubject,
        })
        const initialStage = this.ctx.container.stages[0]?.id ?? null
        const intakeData = {
          clonedFromProjectId: sourceProject.id,
          clonedInputsOnly: true,
        }
        const { rows: projRows } = await client.query(
          `INSERT INTO projects (
             id, container_id, subject, billing_account_id, title, status, workflow_mode,
             delivery_release_mode, payment_status, upload_unlocked, studio_status, quota_status,
             usage_monthly_pass_tokens, current_stage_id, intake_data,
             mounted_vault_profile_id, last_event_seq, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'open', 'direct',
             $6, 'unpaid', TRUE, NULL, 'normal',
             0, $7, $8::jsonb,
             NULL, 0, NOW(), NOW()
           )
           RETURNING *`,
          [
            newProjectId,
            this.ctx.container.id,
            targetSubject,
            activeBilling.account.id,
            newTitle,
            deliveryReleaseMode,
            initialStage,
            JSON.stringify(intakeData),
          ],
        )

        const files: SandboxFile[] = []
        let copiedBytes = 0
        for (const copy of stagedCopies) {
          const { rows: fileRows } = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES ($1, $2, $3, 'inputs', $4, $5, $6, $7, $8, $9, 'customer', $10, NOW(), NOW())
             RETURNING *`,
            [
              copy.newFileId,
              newProjectId,
              targetSubject,
              copy.relativePath,
              copy.filename,
              copy.mimeType,
              copy.stored.bytes,
              copy.stored.sha256,
              copy.version,
              copy.stored.storageRelPath,
            ],
          )
          files.push(mapSandboxFile(fileRows[0]!))
          copiedBytes += copy.stored.bytes
        }

        return { projectRow: projRows[0]!, files, copiedBytes }
      })

      const enriched = await this.ctx.enrichProjectRows([txResult.projectRow])
      return {
        project: enriched[0]!,
        copiedFiles: txResult.files.length,
        copiedBytes: txResult.copiedBytes,
        files: txResult.files,
      }
    } catch (err) {
      for (const copy of stagedCopies) {
        await this.ctx.storage.deleteStoredFile(copy.stored.storageRelPath).catch(() => {})
      }
      throw err
    }
  }
}
