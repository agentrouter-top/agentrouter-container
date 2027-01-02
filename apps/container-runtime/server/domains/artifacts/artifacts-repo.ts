// First-Class Logical Artifact Substrate Repository (`project_artifacts`).
// Bridges multi-app declarative ArtifactSubstrateConfig, PR #96 in-place versioning,
// PR #91 tree CRUD/trash/rollback lifecycle, streaming ZIP packs, and real-time SSE.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  ArchiveProjectArtifactInputSchema,
  ListProjectArtifactsQuerySchema,
  PatchProjectArtifactInputSchema,
  UpsertProjectArtifactInputSchema,
  inferArtifactKindForFile,
  resolveArtifactSubstrateConfig,
  type ArtifactCounts,
  type ArtifactCreator,
  type ArtifactPinMode,
  type ArtifactSseArchivedPayload,
  type ArtifactSseUpsertedPayload,
  type ArtifactSubstrateConfig,
  type Project,
  type ProjectArtifactView,
  type SandboxArea,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { resolveEffectiveBucket } from '../spaces/tree-taxonomy.ts'
import {
  ARTIFACT_VIEW_SELECT_SQL,
  buildArtifactViewFromJoinedRow,
  compareArtifactViews,
  computeArtifactCountsQuery,
  normalizeMetadata,
  notifyArtifactsArchivedForFilesQuery,
  notifyArtifactsForFilesQuery,
  resolveArtifactRevisionBytesQuery,
  resolveAuthenticatedHtmlPreviewQuery,
  resolvePackEntriesForCustomerQuery,
  shouldUpdateExistingPublishedArtifact,
  syncArtifactsOnFilesRenamedOrMovedQuery,
  touchArtifactsForFileVersionQuery,
  type PublishedDeliverableArtifactInput,
  type ResolvedArtifactRevision,
} from './artifacts-helpers.ts'
import type { ZipPackPolicyLimits, ZipPackSourceEntry } from './zip-pack.ts'

export type { PublishedDeliverableArtifactInput, ResolvedArtifactRevision }

export class ArtifactsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  getConfig(): ArtifactSubstrateConfig {
    return resolveArtifactSubstrateConfig(this.ctx.container.artifactSubstrate)
  }

  private emitUpserted(payload: ArtifactSseUpsertedPayload): void {
    this.ctx.eventsBus.emit(`artifact_upserted:${payload.projectId}`, payload)
  }

  private emitArchived(payload: ArtifactSseArchivedPayload): void {
    this.ctx.eventsBus.emit(`artifact_archived:${payload.projectId}`, payload)
  }

  async computeCounts(
    projectId: string,
    hideWorking: boolean,
    queryable: Pool | PoolClient = this.ctx.pool,
  ): Promise<ArtifactCounts> {
    return computeArtifactCountsQuery(queryable, this.getConfig(), projectId, hideWorking)
  }

  async getArtifactViewById(
    projectId: string,
    artifactId: string,
    hideWorking = false,
    queryable: Pool | PoolClient = this.ctx.pool,
  ): Promise<ProjectArtifactView | null> {
    const { rows } = await queryable.query(
      `${ARTIFACT_VIEW_SELECT_SQL}
       WHERE pa.project_id = $1 AND pa.id = $2
       LIMIT 1`,
      [projectId, artifactId],
    )
    return rows[0] ? buildArtifactViewFromJoinedRow(rows[0], hideWorking) : null
  }

  private async assertPinnedVersionExistsTx(
    client: PoolClient,
    projectId: string,
    fileId: string,
    currentVersionNum: number,
    pinnedVersionNum: number,
  ): Promise<void> {
    if (pinnedVersionNum === currentVersionNum) return
    const verRes = await client.query(
      `SELECT 1 FROM sandbox_file_versions
       WHERE project_id = $1 AND file_id = $2 AND version_num = $3
       LIMIT 1`,
      [projectId, fileId, pinnedVersionNum],
    )
    if (!verRes.rows[0]) {
      throw new HttpError(
        404,
        'version_not_found',
        `File ${fileId} does not have version v${pinnedVersionNum}`,
      )
    }
  }

  async listArtifacts(
    projectId: string,
    rawQuery: unknown,
    expectedAccess?: string | ProjectAccessContext,
    preloadedProject?: Project,
  ): Promise<{
    projectId: string
    config: ArtifactSubstrateConfig
    artifacts: ProjectArtifactView[]
    counts: ArtifactCounts
  }> {
    const query = ListProjectArtifactsQuerySchema.parse(rawQuery ?? {})
    const project = preloadedProject ?? (await this.ctx.getProjectOrThrow(projectId, expectedAccess))
    const hideWorking = shouldHideWorkingArea(project, expectedAccess)
    const config = this.getConfig()

    const params: unknown[] = [project.id]
    const clauses: string[] = ['pa.project_id = $1']
    if (query.status !== 'all') {
      params.push(query.status)
      clauses.push(`pa.status = $${params.length}`)
    }
    if (query.kind) {
      params.push(query.kind)
      clauses.push(`pa.kind = $${params.length}`)
    }
    if (hideWorking) clauses.push(`sf.area <> 'working'`)
    if (!query.includeStale) clauses.push(`sf.deleted_at IS NULL AND sf.purged_at IS NULL`)

    const [{ rows }, counts] = await Promise.all([
      this.ctx.pool.query(
        `${ARTIFACT_VIEW_SELECT_SQL}
         WHERE ${clauses.join(' AND ')}
         ORDER BY pa.display_order ASC, pa.updated_at DESC, pa.created_at ASC`,
        params,
      ),
      this.computeCounts(project.id, hideWorking),
    ])

    const artifacts = rows.map((r) => buildArtifactViewFromJoinedRow(r, hideWorking))
    return { projectId: project.id, config, artifacts, counts }
  }

  async upsertArtifact(
    projectId: string,
    rawBody: unknown,
    options: { createdBy?: ArtifactCreator; expectedAccess?: string | ProjectAccessContext } = {},
  ): Promise<{ artifact: ProjectArtifactView; created: boolean }> {
    const body = UpsertProjectArtifactInputSchema.parse(rawBody ?? {})
    const config = this.getConfig()
    const createdBy: ArtifactCreator = options.createdBy ?? 'agent'

    const txRes = await withTransaction(this.ctx.pool, async (client) => {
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
      if (options.expectedAccess !== undefined) {
        this.ctx.requireProjectAccess(project, options.expectedAccess)
      }
      const hideWorking = shouldHideWorkingArea(project, options.expectedAccess)

      let existingArtifactRow: Record<string, unknown> | null = null
      if (body.artifactId) {
        const res = await client.query(
          `SELECT pa.*, sf.area AS file_area
           FROM project_artifacts pa
           INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
           WHERE pa.id = $1 AND pa.project_id = $2
           FOR UPDATE OF pa`,
          [body.artifactId, project.id],
        )
        const existing = res.rows[0]
        if (!existing || (hideWorking && String(existing.file_area) === 'working')) {
          throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${body.artifactId}`)
        }
        existingArtifactRow = existing
      }

      const targetFileId = body.fileId ?? (existingArtifactRow ? String(existingArtifactRow.file_id) : '')
      if (!targetFileId) {
        throw new HttpError(400, 'missing_file_id', 'Either fileId or artifactId is required')
      }

      const fileRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
        [targetFileId, project.id],
      )
      const fileRow = fileRes.rows[0]
      if (!fileRow || (hideWorking && String(fileRow.area) === 'working')) {
        throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${targetFileId}`)
      }

      if (!existingArtifactRow) {
        const activeRes = await client.query(
          `SELECT * FROM project_artifacts
           WHERE project_id = $1 AND file_id = $2 AND status = 'active'
           FOR UPDATE`,
          [project.id, targetFileId],
        )
        existingArtifactRow = activeRes.rows[0] ?? null
      }

      const filename = String(fileRow.filename)
      const filePath = String(fileRow.path)
      const fileArea = String(fileRow.area) as SandboxArea
      const mimeType = String(fileRow.mime_type)
      const currentVersionNum = Math.max(1, Number(fileRow.version_num ?? 1))
      const effBucket = resolveEffectiveBucket({
        area: fileArea,
        path: filePath,
        filename,
        mimeType,
        lifecycleBucket: fileRow.lifecycle_bucket ? String(fileRow.lifecycle_bucket) : null,
      })

      const inferred = inferArtifactKindForFile(
        {
          filename,
          path: filePath,
          mimeType,
          lifecycleBucket: effBucket,
          area: fileArea,
          explicitKind: body.kind ?? null,
          explicitIncludeInPack: body.includeInPack ?? null,
        },
        config,
      )

      let artifactId: string
      let created = false

      if (existingArtifactRow) {
        artifactId = String(existingArtifactRow.id)
        if (
          String(existingArtifactRow.status) === 'active' &&
          targetFileId !== String(existingArtifactRow.file_id)
        ) {
          const conflictRes = await client.query(
            `SELECT id FROM project_artifacts
             WHERE project_id = $1 AND file_id = $2 AND status = 'active' AND id <> $3
             LIMIT 1`,
            [project.id, targetFileId, artifactId],
          )
          if (conflictRes.rows[0]) {
            throw new HttpError(
              409,
              'artifact_file_conflict',
              `Target file ${targetFileId} is already bound to active artifact ${String(conflictRes.rows[0].id)}`,
            )
          }
        }
        const nextKind = body.kind ?? String(existingArtifactRow.kind)
        const nextTitle = body.title ?? String(existingArtifactRow.title)
        const nextSummary = body.summary ?? String(existingArtifactRow.summary ?? '')
        const nextIncludeInPack =
          body.includeInPack !== undefined
            ? body.includeInPack
            : body.kind && body.kind !== String(existingArtifactRow.kind)
              ? inferred.includeInPack
              : Boolean(existingArtifactRow.include_in_pack)
        const nextDisplayOrder = body.displayOrder ?? Number(existingArtifactRow.display_order ?? 0)

        const nextPinMode = (body.pinMode ?? String(existingArtifactRow.pin_mode)) as ArtifactPinMode
        let nextPinnedVersionNum: number | null =
          body.pinnedVersionNum !== undefined
            ? body.pinnedVersionNum
            : existingArtifactRow.pinned_version_num !== null &&
                existingArtifactRow.pinned_version_num !== undefined
              ? Number(existingArtifactRow.pinned_version_num)
              : null
        if (nextPinMode === 'live_head') {
          nextPinnedVersionNum = null
        } else {
          if (!nextPinnedVersionNum) nextPinnedVersionNum = currentVersionNum
          await this.assertPinnedVersionExistsTx(
            client,
            project.id,
            targetFileId,
            currentVersionNum,
            nextPinnedVersionNum,
          )
        }

        const nextMeta: Record<string, unknown> = {
          ...normalizeMetadata(existingArtifactRow.metadata_json),
          ...(body.metadata ?? {}),
        }
        if (body.title !== undefined) nextMeta.titleCustom = body.title !== filename

        await client.query(
          `UPDATE project_artifacts
           SET file_id = $3, kind = $4, title = $5, summary = $6,
               pin_mode = $7, pinned_version_num = $8, include_in_pack = $9,
               display_order = $10, metadata_json = $11::jsonb, updated_at = NOW()
           WHERE id = $1 AND project_id = $2`,
          [
            artifactId,
            project.id,
            targetFileId,
            nextKind,
            nextTitle,
            nextSummary,
            nextPinMode,
            nextPinnedVersionNum,
            nextIncludeInPack,
            nextDisplayOrder,
            JSON.stringify(nextMeta),
          ],
        )
      } else {
        created = true
        artifactId = `art_${randomUUID().slice(0, 12)}`
        const pinMode: ArtifactPinMode = body.pinMode ?? 'live_head'
        const pinnedVersionNum =
          pinMode === 'pinned_version' ? (body.pinnedVersionNum ?? currentVersionNum) : null
        if (pinMode === 'pinned_version' && pinnedVersionNum) {
          await this.assertPinnedVersionExistsTx(
            client,
            project.id,
            targetFileId,
            currentVersionNum,
            pinnedVersionNum,
          )
        }

        const title = body.title ?? filename
        const meta: Record<string, unknown> = {
          ...(body.metadata ?? {}),
          ...(body.title !== undefined && body.title !== filename ? { titleCustom: true } : {}),
        }

        await client.query(
          `INSERT INTO project_artifacts (
             id, project_id, subject, file_id, kind, title, summary, status,
             pin_mode, pinned_version_num, include_in_pack, display_order,
             created_by, metadata_json, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, 'active',
             $8, $9, $10, $11, $12, $13::jsonb, NOW(), NOW()
           )`,
          [
            artifactId,
            project.id,
            project.subject,
            targetFileId,
            inferred.kind,
            title,
            body.summary ?? '',
            pinMode,
            pinnedVersionNum,
            inferred.includeInPack,
            body.displayOrder ?? 0,
            createdBy,
            JSON.stringify(meta),
          ],
        )
      }

      const view = (await this.getArtifactViewById(project.id, artifactId, false, client))!
      const counts = await this.computeCounts(project.id, false, client)
      return { view, created, counts }
    })

    this.emitUpserted({
      projectId,
      reason: txRes.created ? 'created' : 'updated',
      artifact: txRes.view,
      counts: txRes.counts,
    })

    return { artifact: txRes.view, created: txRes.created }
  }

  async patchArtifact(
    projectId: string,
    artifactId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ artifact: ProjectArtifactView }> {
    const body = PatchProjectArtifactInputSchema.parse(rawBody ?? {})
    const config = this.getConfig()

    const txRes = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(project, expectedAccess)
      const hideWorking = shouldHideWorkingArea(project, expectedAccess)

      const artRes = await client.query(
        `SELECT pa.*, sf.filename AS file_filename, sf.area AS file_area,
                sf.version_num AS file_version_num
         FROM project_artifacts pa
         INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
         WHERE pa.id = $1 AND pa.project_id = $2
         FOR UPDATE OF pa`,
        [artifactId, project.id],
      )
      const row = artRes.rows[0]
      if (!row || (hideWorking && String(row.file_area) === 'working')) {
        throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${artifactId}`)
      }

      const fileId = String(row.file_id)
      const filename = String(row.file_filename)
      const currentVersionNum = Math.max(1, Number(row.file_version_num ?? 1))

      const nextKind = body.kind ?? String(row.kind)
      const nextTitle = body.title ?? String(row.title)
      const nextSummary = body.summary ?? String(row.summary ?? '')
      let nextIncludeInPack =
        body.includeInPack !== undefined ? body.includeInPack : Boolean(row.include_in_pack)
      if (body.includeInPack === undefined && body.kind && body.kind !== String(row.kind)) {
        const cat = config.categories.find((c) => c.id === body.kind)
        if (cat) nextIncludeInPack = cat.defaultIncludeInPack
      }
      const nextDisplayOrder = body.displayOrder ?? Number(row.display_order ?? 0)

      const nextPinMode: ArtifactPinMode =
        body.pinMode ??
        (body.pinnedVersionNum === null
          ? 'live_head'
          : typeof body.pinnedVersionNum === 'number'
            ? 'pinned_version'
            : (String(row.pin_mode) as ArtifactPinMode))

      const nextPinnedVersionNum: number | null =
        nextPinMode === 'live_head'
          ? null
          : (body.pinnedVersionNum ??
              (row.pinned_version_num !== null && row.pinned_version_num !== undefined
                ? Number(row.pinned_version_num)
                : currentVersionNum))

      if (nextPinMode === 'pinned_version' && nextPinnedVersionNum) {
        await this.assertPinnedVersionExistsTx(
          client,
          project.id,
          fileId,
          currentVersionNum,
          nextPinnedVersionNum,
        )
      }

      const nextMeta = normalizeMetadata(row.metadata_json)
      if (body.title !== undefined) nextMeta.titleCustom = body.title !== filename

      await client.query(
        `UPDATE project_artifacts
         SET kind = $3, title = $4, summary = $5, include_in_pack = $6,
             display_order = $7, pin_mode = $8, pinned_version_num = $9,
             metadata_json = $10::jsonb, updated_at = NOW()
         WHERE id = $1 AND project_id = $2`,
        [
          artifactId,
          project.id,
          nextKind,
          nextTitle,
          nextSummary,
          nextIncludeInPack,
          nextDisplayOrder,
          nextPinMode,
          nextPinnedVersionNum,
          JSON.stringify(nextMeta),
        ],
      )

      const view = (await this.getArtifactViewById(project.id, artifactId, hideWorking, client))!
      const counts = await this.computeCounts(project.id, hideWorking, client)
      return { view, counts }
    })

    this.emitUpserted({
      projectId,
      reason: 'updated',
      artifact: txRes.view,
      counts: txRes.counts,
    })

    return { artifact: txRes.view }
  }

  async archiveArtifact(
    projectId: string,
    artifactId: string,
    rawBody: unknown,
    options: { expectedAccess?: string | ProjectAccessContext } = {},
  ): Promise<{ artifact: ProjectArtifactView; archived: true }> {
    const body = ArchiveProjectArtifactInputSchema.parse(rawBody ?? {})

    const txRes = await withTransaction(this.ctx.pool, async (client) => {
      let hideWorking = false
      if (options.expectedAccess !== undefined) {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [projectId])
        if (!projRes.rows[0]) throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        const project = this.ctx.mapProjectRow(projRes.rows[0])
        this.ctx.requireProjectAccess(project, options.expectedAccess)
        hideWorking = shouldHideWorkingArea(project, options.expectedAccess)
      }
      const artRes = await client.query(
        `SELECT pa.*, sf.area AS file_area
         FROM project_artifacts pa
         INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
         WHERE pa.id = $1 AND pa.project_id = $2
         FOR UPDATE OF pa`,
        [artifactId, projectId],
      )
      const row = artRes.rows[0]
      if (!row || (hideWorking && String(row.file_area) === 'working')) {
        throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${artifactId}`)
      }

      const nextMeta = normalizeMetadata(row.metadata_json)
      if (body.reason) nextMeta.archiveReason = body.reason

      await client.query(
        `UPDATE project_artifacts
         SET status = $3, metadata_json = $4::jsonb, updated_at = NOW()
         WHERE id = $1 AND project_id = $2`,
        [artifactId, projectId, body.status, JSON.stringify(nextMeta)],
      )

      const view = (await this.getArtifactViewById(projectId, artifactId, false, client))!
      const counts = await this.computeCounts(projectId, false, client)
      return {
        view,
        counts,
        fileId: String(row.file_id),
        area: String(row.file_area) as SandboxArea,
      }
    })

    this.emitArchived({
      projectId,
      reason: body.status,
      artifactId: txRes.view.id,
      fileId: txRes.fileId,
      area: txRes.area,
      counts: txRes.counts,
    })

    return { artifact: txRes.view, archived: true }
  }

  /**
   * Atomically auto-upserts every published deliverable into `project_artifacts` inside
   * `EventsDomain.publishDeliverables` TX, preserving stable `art_...` IDs across v1->v2->v4.
   */
  async syncPublishedDeliverablesTx(
    client: PoolClient,
    input: {
      projectId: string
      subject: string
      files: ReadonlyArray<PublishedDeliverableArtifactInput>
    },
  ): Promise<{
    artifacts: ProjectArtifactView[]
    ssePayloads: ArtifactSseUpsertedPayload[]
  }> {
    const config = this.getConfig()
    const entries: Array<{ id: string; emitReason: 'created' | 'version_bumped' | null }> = []

    for (const ref of input.files) {
      const fileRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
        [ref.fileId, input.projectId],
      )
      const fileRow = fileRes.rows[0]
      if (!fileRow) continue

      const filename = String(fileRow.filename)
      const filePath = String(fileRow.path)
      const fileArea = String(fileRow.area) as SandboxArea
      const mimeType = String(fileRow.mime_type)
      const effBucket = resolveEffectiveBucket({
        area: fileArea,
        path: filePath,
        filename,
        mimeType,
        lifecycleBucket: fileRow.lifecycle_bucket ? String(fileRow.lifecycle_bucket) : null,
      })

      const inferred = inferArtifactKindForFile(
        {
          filename,
          path: filePath,
          mimeType,
          lifecycleBucket: effBucket,
          area: fileArea,
          role: ref.role ?? null,
          explicitKind: ref.artifactKind ?? null,
          explicitIncludeInPack: ref.includeInPack ?? null,
        },
        config,
      )

      const existingRes = await client.query(
        `SELECT * FROM project_artifacts
         WHERE project_id = $1 AND file_id = $2 AND status = 'active'
         FOR UPDATE`,
        [input.projectId, ref.fileId],
      )
      const existing = existingRes.rows[0]

      if (existing) {
        const existingId = String(existing.id)
        const nextKind = ref.artifactKind ?? String(existing.kind)
        const nextTitle = ref.artifactTitle ?? String(existing.title)
        const nextSummary = ref.artifactSummary ?? ref.description ?? String(existing.summary ?? '')
        const nextIncludeInPack =
          ref.includeInPack !== undefined
            ? ref.includeInPack
            : ref.artifactKind && ref.artifactKind !== String(existing.kind)
              ? inferred.includeInPack
              : Boolean(existing.include_in_pack)
        const prevMeta = normalizeMetadata(existing.metadata_json)
        const nextMeta: Record<string, unknown> = { ...prevMeta }
        if (ref.artifactTitle !== undefined) nextMeta.titleCustom = ref.artifactTitle !== filename

        if (
          shouldUpdateExistingPublishedArtifact({
            existing,
            fileRow,
            nextKind,
            nextTitle,
            nextSummary,
            nextIncludeInPack,
            nextTitleCustom: Boolean(nextMeta.titleCustom),
          })
        ) {
          await client.query(
            `UPDATE project_artifacts
             SET kind = $3, title = $4, summary = $5, include_in_pack = $6,
                 metadata_json = $7::jsonb,
                 updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
             WHERE id = $1 AND project_id = $2`,
            [existingId, input.projectId, nextKind, nextTitle, nextSummary, nextIncludeInPack, JSON.stringify(nextMeta)],
          )
          entries.push({ id: existingId, emitReason: 'version_bumped' })
        } else {
          entries.push({ id: existingId, emitReason: null })
        }
      } else {
        const artifactId = `art_${randomUUID().slice(0, 12)}`
        const title = ref.artifactTitle ?? filename
        const summary = ref.artifactSummary ?? ref.description ?? ''
        const meta: Record<string, unknown> =
          ref.artifactTitle !== undefined && ref.artifactTitle !== filename
            ? { titleCustom: true }
            : {}

        await client.query(
          `INSERT INTO project_artifacts (
             id, project_id, subject, file_id, kind, title, summary, status,
             pin_mode, pinned_version_num, include_in_pack, display_order,
             created_by, metadata_json, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, 'active',
             'live_head', NULL, $8, 0, 'agent', $9::jsonb, NOW(), NOW()
           )`,
          [
            artifactId,
            input.projectId,
            input.subject,
            ref.fileId,
            inferred.kind,
            title,
            summary,
            inferred.includeInPack,
            JSON.stringify(meta),
          ],
        )
        entries.push({ id: artifactId, emitReason: 'created' })
      }
    }

    if (entries.length === 0) return { artifacts: [], ssePayloads: [] }

    const counts = entries.some((item) => item.emitReason !== null)
      ? await this.computeCounts(input.projectId, false, client)
      : null
    const artifacts: ProjectArtifactView[] = []
    const ssePayloads: ArtifactSseUpsertedPayload[] = []
    for (const item of entries) {
      const view = await this.getArtifactViewById(input.projectId, item.id, false, client)
      if (!view) continue
      artifacts.push(view)
      if (item.emitReason && counts) {
        ssePayloads.push({ projectId: input.projectId, reason: item.emitReason, artifact: view, counts })
      }
    }
    artifacts.sort(compareArtifactViews)
    return { artifacts, ssePayloads }
  }

  emitUpsertedPayloads(payloads: ReadonlyArray<ArtifactSseUpsertedPayload>): void {
    for (const p of payloads) this.emitUpserted(p)
  }

  // ---- Lifecycle Sync Hooks (PR #96 Versioning & PR #91 Rename/Move/Rollback/Trash/Restore/Purge) --------

  async touchArtifactsForFileVersionTx(
    client: PoolClient,
    projectId: string,
    fileId: string,
  ): Promise<boolean> {
    return touchArtifactsForFileVersionQuery(client, projectId, fileId)
  }

  async syncArtifactsOnFilesRenamedOrMovedTx(
    client: PoolClient,
    projectId: string,
    changes: ReadonlyArray<{ fileId: string; newFilename?: string }>,
  ): Promise<string[]> {
    return syncArtifactsOnFilesRenamedOrMovedQuery(client, projectId, changes)
  }

  async notifyArtifactsForFiles(
    projectId: string,
    fileIds: ReadonlyArray<string>,
    reason: 'version_bumped' | 'updated' | 'restored',
  ): Promise<void> {
    return notifyArtifactsForFilesQuery(this.ctx, this.getConfig(), projectId, fileIds, reason)
  }

  async notifyArtifactsArchivedForFiles(
    projectId: string,
    fileIds: ReadonlyArray<string>,
    reason: 'trashed' | 'purged',
  ): Promise<void> {
    return notifyArtifactsArchivedForFilesQuery(
      this.ctx,
      this.getConfig(),
      projectId,
      fileIds,
      reason,
    )
  }

  // ---- Revision Bytes, HTML Preview & ZIP Pack Delegation ------------------------------------------------

  async resolveArtifactRevisionBytes(input: {
    projectId: string
    fileId: string
    requestedVersionNum: number | null
    expectedSha256?: string | null
    forPublicShare?: boolean
    hideWorking?: boolean
    manualReleaseActive?: boolean
  }): Promise<ResolvedArtifactRevision> {
    return resolveArtifactRevisionBytesQuery(this.ctx, input)
  }

  async resolveAuthenticatedHtmlPreview(
    projectId: string,
    artifactId: string,
    expectedAccess: string | ProjectAccessContext,
    options: { versionNum?: number | null } = {},
  ): Promise<{ revision: ResolvedArtifactRevision; config: ArtifactSubstrateConfig }> {
    return resolveAuthenticatedHtmlPreviewQuery(this.ctx, this.getConfig(), projectId, artifactId, expectedAccess, options)
  }

  async resolvePackEntriesForCustomer(
    projectId: string,
    rawKind: string | null | undefined,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ downloadFilename: string; entries: ZipPackSourceEntry[]; limits: ZipPackPolicyLimits }> {
    return resolvePackEntriesForCustomerQuery(this.ctx, this.getConfig(), projectId, rawKind, expectedAccess)
  }
}
