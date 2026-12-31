import { createHash, randomUUID } from 'node:crypto'
import {
  BridgeSpacePatchTextRequestSchema,
  BridgeSpaceWriteTextRequestSchema,
  SafeRelativePathSchema,
  type BridgeSpacePatchTextResponse,
  type BridgeSpaceReadTextResponse,
  type BridgeSpaceWriteTextResponse,
  type ProjectEvent,
  type SandboxArea,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { assertReserveBulkWriteAllowedTx } from '../billing/lane-quota-engine.ts'
import {
  createUserMemoryReadOnlyError,
  isSpaceFileUserMemory,
  isUserMemoryPath,
} from '../personal-space/preferences-service.ts'
import { mapSandboxFile } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import {
  applyCloudTextPatchEdits,
  applyDeliverableInPlaceVersionTx,
  assertProjectStorageDeltaTx,
  buildAgentFileEventActor,
  findActiveFileAtExactPathTx,
  inferCloudTextMimeType,
  isCloudTextReadableFile,
  isDraftVersionLabel,
  isSha256Equal,
  lockOpenProjectForWriteTx,
  resolveDraftVersionLabel,
  safelyDeleteUnreferencedBlob,
  shouldEmitFileUpdatedEvent,
} from './deliverable-versioning.ts'
import { createProjectStorageQuotaError } from './sandbox-files-repo.ts'
import { normalizeSafeUploadRelativePath, validateSafeNodeName } from './tree-crud-schemas.ts'
import { isPinnedReadmeFile } from './tree-taxonomy.ts'

export class CloudTextDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  isTextReadableFile(filename: string, mimeType: string): boolean {
    return isCloudTextReadableFile(filename, mimeType)
  }

  inferCloudTextMime(filename: string, explicitMime?: string): string {
    return inferCloudTextMimeType(filename, explicitMime)
  }

  async readCloudSpaceTextFile(
    projectId: string,
    fileId: string,
    options: { startLine?: number; endLine?: number } = {},
  ): Promise<BridgeSpaceReadTextResponse> {
    const project = await this.ctx.getProjectOrThrow(projectId)

    let scope: 'project' | 'shared_customer' | 'shared_studio' | 'external_ref' = 'project'
    let area: SandboxArea | null = null
    let relPath = ''
    let filename = ''
    let mimeType = ''
    let bytesCount = 0
    let sha256 = ''
    let version: string | null = null
    let storageRelPath = ''
    let readOnly = false

    const projFileRes = await this.ctx.pool.query(
      `SELECT * FROM sandbox_files
       WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
      [fileId, project.id],
    )
    if (projFileRes.rows[0]) {
      const row = projFileRes.rows[0]
      scope = 'project'
      area = String(row.area) as SandboxArea
      relPath = String(row.path)
      filename = String(row.filename)
      mimeType = String(row.mime_type)
      bytesCount = Number(row.bytes)
      sha256 = String(row.sha256)
      version = row.version ? String(row.version) : null
      storageRelPath = String(row.storage_rel_path)
    } else {
      const spaceFileRes = await this.ctx.pool.query(
        `SELECT * FROM space_files
         WHERE id = $1
           AND (scope = 'shared_studio' OR (scope = 'shared_customer' AND owner_subject = $2))`,
        [fileId, project.subject],
      )
      const sRow = spaceFileRes.rows[0]
      if (sRow) {
        scope = String(sRow.scope) as 'shared_customer' | 'shared_studio'
        area = null
        relPath = String(sRow.path)
        filename = String(sRow.filename)
        mimeType = String(sRow.mime_type)
        bytesCount = Number(sRow.size_bytes)
        sha256 = String(sRow.sha256)
        storageRelPath = String(sRow.storage_rel_path)
        if (scope === 'shared_customer' && (isUserMemoryPath(relPath) || isUserMemoryPath(filename))) {
          readOnly = true
        }
      } else {
        const mounted = await this.ctx.findMountedExternalRefFileById?.(project.id, fileId)
        if (!mounted) {
          throw new HttpError(404, 'file_not_found', `Cloud space file not found: ${fileId}`)
        }
        scope = 'external_ref'
        area = null
        relPath = `external/${mounted.mountName}/${mounted.file.relPathInMount}`
        filename = mounted.file.filename
        mimeType = mounted.file.mimeType
        bytesCount = mounted.file.bytes
        sha256 = mounted.file.sha256
        storageRelPath = mounted.file.storageRelPath
        readOnly = true
      }
    }

    if (!this.isTextReadableFile(filename, mimeType)) {
      throw new HttpError(
        400,
        'binary_file_use_fetch_local',
        `File "${filename}" (${mimeType}) is binary; use container_space_fetch_local for on-demand binary inspection.`,
      )
    }

    const rawBytes = await this.ctx.storage.readStoredFile(storageRelPath, sha256)
    const fullText = Buffer.from(rawBytes).toString('utf8')
    const allLines = fullText.length === 0 ? [] : fullText.split(/\r?\n/)
    const totalLines = allLines.length

    const startLine = Math.max(1, Math.floor(options.startLine ?? 1))
    const maxWindow = 800
    const requestedEnd =
      options.endLine !== undefined && Number.isFinite(options.endLine)
        ? Math.max(startLine, Math.floor(options.endLine))
        : startLine + maxWindow - 1
    const clampedEnd = totalLines === 0 ? 0 : Math.min(totalLines, requestedEnd, startLine + maxWindow - 1)
    const slice = totalLines === 0 || startLine > totalLines ? [] : allLines.slice(startLine - 1, clampedEnd)
    const truncated = clampedEnd < totalLines

    return {
      fileId,
      scope: scope as BridgeSpaceReadTextResponse['scope'],
      ...(readOnly ? { readOnly: true } : {}),
      area,
      path: relPath,
      filename,
      mimeType,
      bytes: bytesCount,
      sha256,
      version,
      totalLines,
      startLine,
      endLine: clampedEnd,
      truncated,
      content: slice.join('\n'),
    }
  }

  async writeCloudSpaceTextFile(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
    maxFileBytes: number = this.ctx.container.bridgePolicy.maxFileBytes,
    agentLane?: string,
    maxProjectStorageBytes?: number,
  ): Promise<BridgeSpaceWriteTextResponse> {
    const body = BridgeSpaceWriteTextRequestSchema.parse(rawBody)
    const safePath = normalizeSafeUploadRelativePath(body.path)
    const data = Buffer.from(body.content, 'utf8')
    if (data.byteLength > maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Content exceeds maximum allowed size (${maxFileBytes} bytes)`,
      )
    }

    const incomingSha256 = createHash('sha256').update(data).digest('hex')
    const filename = validateSafeNodeName(
      body.filename || safePath.split('/').pop() || 'document.md',
      256,
    )
    if (isUserMemoryPath(safePath) || isUserMemoryPath(filename)) {
      throw createUserMemoryReadOnlyError()
    }
    if (body.area === 'deliverables' && safePath.toLowerCase() === 'deliverables/readme.md') {
      throw new HttpError(
        400,
        'cannot_replace_readme',
        '工程主简报 README.md 受保护，请使用简报编辑入口更新',
      )
    }
    const mimeType = this.inferCloudTextMime(filename, body.mimeType)
    const writtenPaths: string[] = []

    let result: {
      file: SandboxFile
      created: boolean
      unchanged: boolean
      previousFileId: string | null
      oldStorageRelPath: string | null
      newStorageRelPath: string
      event: ProjectEvent | null
      artifactTouched?: boolean
    }

    try {
      result = await withTransaction(this.ctx.pool, async (client) => {
        const { project, row: projectRow } = await lockOpenProjectForWriteTx(this.ctx, client, projectId)
        await assertReserveBulkWriteAllowedTx(this.ctx, client, projectRow, safePath, data.byteLength, agentLane)
        const existingRow = await findActiveFileAtExactPathTx(client, project.id, body.area, safePath)

        if (body.expectedSha256) {
          const actualSha = existingRow ? String(existingRow.sha256) : null
          if (!actualSha || actualSha.toLowerCase() !== body.expectedSha256.toLowerCase()) {
            throw new HttpError(
              409,
              'conflict',
              'Cloud space file has been modified concurrently (SHA-256 mismatch)',
              { expectedSha256: body.expectedSha256, actualSha256: actualSha },
            )
          }
        }

        const actor = buildAgentFileEventActor(agentIdHeader, project.claimedBy, body)
        const previousFileId: string | null = existingRow ? String(existingRow.id) : null
        const isDeliverableTarget =
          body.area === 'deliverables' && !isPinnedReadmeFile({ filename, path: safePath })
        const effectiveVersionMode = body.versionMode ?? 'release'
        const existingIsDraft = Boolean(
          existingRow && isDraftVersionLabel(existingRow.version ? String(existingRow.version) : null),
        )
        const bytesAndNameIdentical = Boolean(
          existingRow &&
            isSha256Equal(incomingSha256, String(existingRow.sha256)) &&
            filename === String(existingRow.filename),
        )
        const isDraftPromotion = isDeliverableTarget && existingIsDraft && effectiveVersionMode === 'release'

        // Same-sha256 no-op guard: identical bytes & unchanged filename -> zero blob write,
        // zero version bump/snapshot, zero spurious file_updated event!
        // (Bypassed ONLY when promoting an existing draft deliverable to official release.)
        if (existingRow && bytesAndNameIdentical && !isDraftPromotion) {
          let finalRow = existingRow
          const requestedVer = body.version?.trim() || undefined
          const curVer = existingRow.version ? String(existingRow.version) : undefined
          if (effectiveVersionMode === 'release' && requestedVer && requestedVer !== curVer) {
            const lblRes = await client.query(
              `UPDATE sandbox_files SET version = $3 WHERE id = $1 AND project_id = $2 RETURNING *`,
              [String(existingRow.id), project.id, requestedVer],
            )
            if (lblRes.rows[0]) finalRow = lblRes.rows[0]
          }
          return {
            file: mapSandboxFile(finalRow),
            created: false,
            unchanged: true,
            previousFileId,
            oldStorageRelPath: null,
            newStorageRelPath: '',
            event: null,
          }
        }

        // Git-like in-place deliverable versioning (supports draft vs official release state machine).
        if (existingRow && isDeliverableTarget) {
          const existingId = String(existingRow.id)
          let stored: { bytes: number; sha256: string; storageRelPath: string }
          if (bytesAndNameIdentical) {
            // Identical-bytes draft -> release promotion: reuse existing blob without extra write.
            stored = {
              bytes: Number(existingRow.bytes ?? data.byteLength),
              sha256: String(existingRow.sha256),
              storageRelPath: String(existingRow.storage_rel_path),
            }
          } else {
            const nextVerHint = existingIsDraft
              ? Number(existingRow.version_num ?? 1)
              : Number(existingRow.version_num ?? 1) + 1
            stored = await this.ctx.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'deliverables',
              fileId: `${existingId}_v${nextVerHint}_${randomUUID().slice(0, 8)}`,
              relativePath: safePath,
              data,
            })
            writtenPaths.push(stored.storageRelPath)
          }
          const upgraded = await applyDeliverableInPlaceVersionTx(this.ctx, client, {
            projectId: project.id,
            existingRow,
            filename,
            mimeType,
            version: body.version,
            versionMode: effectiveVersionMode,
            stored,
            maxProjectStorageBytes,
            createQuotaError: createProjectStorageQuotaError,
            emitFileUpdatedEvent: body.emitFileUpdatedEvent,
            actor,
            eventMeta: {
              agentRole: body.agentRole,
              agentLabel: body.agentLabel,
              summary: body.summary,
              waveId: body.waveId,
            },
          })
          return {
            file: upgraded.file,
            created: false,
            unchanged: upgraded.unchanged,
            previousFileId,
            oldStorageRelPath: upgraded.cleanupOldBlobPath,
            newStorageRelPath: stored.storageRelPath,
            event: upgraded.event,
            artifactTouched: upgraded.artifactTouched,
          }
        }

        let file: SandboxFile
        let created = false
        let oldStorageRelPath: string | null = null
        let newStorageRelPath = ''

        if (
          existingRow &&
          (body.area === 'working' || isPinnedReadmeFile({ filename, path: safePath }))
        ) {
          await assertProjectStorageDeltaTx(
            client,
            project.id,
            data.byteLength,
            Number(existingRow.bytes ?? 0),
            maxProjectStorageBytes,
            createProjectStorageQuotaError,
          )
          const existingId = String(existingRow.id)
          oldStorageRelPath = String(existingRow.storage_rel_path)
          const stored = await this.ctx.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: body.area,
            fileId: `${existingId}_${randomUUID().slice(0, 8)}`,
            relativePath: safePath,
            data,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const updatedRes = await client.query(
            `UPDATE sandbox_files
             SET filename = $3,
                 mime_type = $4,
                 bytes = $5,
                 sha256 = $6,
                 version = COALESCE($7, version),
                 storage_rel_path = $8,
                 updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [
              existingId,
              project.id,
              filename,
              mimeType,
              stored.bytes,
              stored.sha256,
              body.version ?? null,
              stored.storageRelPath,
            ],
          )
          file = mapSandboxFile(updatedRes.rows[0]!)
          await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
          created = false
        } else {
          await assertProjectStorageDeltaTx(
            client,
            project.id,
            data.byteLength,
            0,
            maxProjectStorageBytes,
            createProjectStorageQuotaError,
          )
          const newId = `fil_${randomUUID().slice(0, 12)}`
          const stored = await this.ctx.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: body.area,
            fileId: newId,
            relativePath: safePath,
            data,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const isNewDeliverableDraft = isDeliverableTarget && body.versionMode === 'draft'
          const initialVersion = isNewDeliverableDraft
            ? resolveDraftVersionLabel(body.version, 1)
            : (body.version ?? null)
          const initialBucket = isNewDeliverableDraft ? 'process' : null

          const insertedRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, lifecycle_bucket, path, filename, mime_type,
               bytes, sha256, version, version_num, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, 'agent', $12, NOW(), NOW())
             RETURNING *`,
            [
              newId,
              project.id,
              project.subject,
              body.area,
              initialBucket,
              safePath,
              filename,
              mimeType,
              stored.bytes,
              stored.sha256,
              initialVersion,
              stored.storageRelPath,
            ],
          )
          file = mapSandboxFile(insertedRes.rows[0]!)
          created = true
        }

        let event: ProjectEvent | null = null
        if (shouldEmitFileUpdatedEvent(body.versionMode, body.emitFileUpdatedEvent)) {
          const appended = await this.ctx.appendEventTx(client, project.id, actor, {
            kind: 'file_updated',
            fileId: file.id,
            filename: file.filename,
            area: body.area,
            ...(file.version ? { version: file.version } : {}),
            ...(previousFileId && previousFileId !== file.id ? { previousFileId } : {}),
            ...(body.agentRole ? { agentRole: body.agentRole } : {}),
            ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
            ...(body.summary ? { summary: body.summary } : {}),
            ...(body.waveId ? { waveId: body.waveId } : {}),
          })
          event = appended.event
        }

        return {
          file,
          created,
          unchanged: false,
          previousFileId,
          oldStorageRelPath,
          newStorageRelPath,
          event,
        }
      })
    } catch (err) {
      for (const relPath of writtenPaths) {
        await this.ctx.storage.deleteStoredFile(relPath).catch(() => {})
      }
      throw err
    }

    if (result.oldStorageRelPath && result.oldStorageRelPath !== result.newStorageRelPath) {
      await safelyDeleteUnreferencedBlob(this.ctx, result.oldStorageRelPath, result.newStorageRelPath)
    }
    if (result.event) {
      this.ctx.notifyProject(projectId, result.event)
    }
    if (result.artifactTouched) {
      await this.ctx.notifyArtifactsForFiles?.(projectId, [result.file.id], 'version_bumped')
    }

    return {
      file: {
        ...result.file,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(result.file.id)}/content`,
      },
      created: result.created,
      previousFileId: result.previousFileId,
      event: result.event,
      ...(result.unchanged ? { unchanged: true } : {}),
    }
  }

  async patchCloudSpaceTextFile(
    projectId: string,
    fileId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
    maxFileBytes: number = this.ctx.container.bridgePolicy.maxFileBytes,
    agentLane?: string,
    maxProjectStorageBytes?: number,
  ): Promise<BridgeSpacePatchTextResponse> {
    const body = BridgeSpacePatchTextRequestSchema.parse(rawBody)
    if (body.targetPath && isUserMemoryPath(body.targetPath)) {
      throw createUserMemoryReadOnlyError()
    }
    const writtenPaths: string[] = []

    let result: {
      file: SandboxFile
      forkedFromArea: SandboxArea | null
      previousFileId: string | null
      appliedEdits: number
      unchanged: boolean
      oldStorageRelPath: string | null
      newStorageRelPath: string
      event: ProjectEvent | null
      artifactTouched?: boolean
    }

    try {
      result = await withTransaction(this.ctx.pool, async (client) => {
        const { project, row: projectRow } = await lockOpenProjectForWriteTx(this.ctx, client, projectId)

        const fileRes = await client.query(
          `SELECT * FROM sandbox_files
           WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL
           FOR UPDATE`,
          [fileId, project.id],
        )
        const sourceRow = fileRes.rows[0]
        if (!sourceRow) {
          throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
        }

        const sourceFilename = String(sourceRow.filename)
        if (isUserMemoryPath(String(sourceRow.path ?? '')) || isUserMemoryPath(sourceFilename)) {
          throw createUserMemoryReadOnlyError()
        }
        const sourceMime = String(sourceRow.mime_type)
        if (!this.isTextReadableFile(sourceFilename, sourceMime)) {
          throw new HttpError(
            400,
            'binary_file_use_fetch_local',
            `File "${sourceFilename}" is binary and cannot be text-patched.`,
          )
        }

        const currentSha = String(sourceRow.sha256)
        if (body.expectedSha256 && body.expectedSha256.toLowerCase() !== currentSha.toLowerCase()) {
          throw new HttpError(
            409,
            'conflict',
            'Cloud space file has been modified concurrently (SHA-256 mismatch)',
            { expectedSha256: body.expectedSha256, actualSha256: currentSha },
          )
        }

        const rawBytes = await this.ctx.storage.readStoredFile(
          String(sourceRow.storage_rel_path),
          currentSha,
        )
        const { content, appliedEdits } = applyCloudTextPatchEdits(
          Buffer.from(rawBytes).toString('utf8'),
          sourceFilename,
          body.edits,
        )

        const nextData = Buffer.from(content, 'utf8')
        if (nextData.byteLength > maxFileBytes) {
          throw new HttpError(
            413,
            'payload_too_large',
            `Patched content exceeds maximum allowed size (${maxFileBytes} bytes)`,
          )
        }
        const nextSha256 = createHash('sha256').update(nextData).digest('hex')

        const sourceArea = String(sourceRow.area) as SandboxArea
        const isDeliverableVersionedPatch =
          sourceArea === 'deliverables' &&
          body.versionMode !== undefined &&
          !isPinnedReadmeFile({ filename: sourceFilename, path: String(sourceRow.path) })
        const validatedTargetPath = body.targetPath
          ? normalizeSafeUploadRelativePath(body.targetPath)
          : undefined
        const effectiveTargetPath = isDeliverableVersionedPatch
          ? String(sourceRow.path)
          : sourceArea === 'deliverables' || sourceArea === 'inputs'
            ? (validatedTargetPath ?? `working-drafts/${sourceFilename}`)
            : String(sourceRow.path)
        await assertReserveBulkWriteAllowedTx(this.ctx, client, projectRow, effectiveTargetPath, nextData.byteLength, agentLane)

        if (isDeliverableVersionedPatch) {
          const existingIsDraft = isDraftVersionLabel(
            sourceRow.version ? String(sourceRow.version) : null,
          )
          const bytesIdentical = isSha256Equal(nextSha256, currentSha)
          const isDraftPromotion = existingIsDraft && body.versionMode === 'release'
          if (bytesIdentical && !isDraftPromotion) {
            return {
              file: mapSandboxFile(sourceRow),
              forkedFromArea: null,
              previousFileId: fileId,
              appliedEdits,
              unchanged: true,
              oldStorageRelPath: null,
              newStorageRelPath: '',
              event: null,
            }
          }
          const existingId = String(sourceRow.id)
          let stored: { bytes: number; sha256: string; storageRelPath: string }
          if (bytesIdentical) {
            stored = {
              bytes: Number(sourceRow.bytes ?? nextData.byteLength),
              sha256: currentSha,
              storageRelPath: String(sourceRow.storage_rel_path),
            }
          } else {
            const nextVerHint = existingIsDraft
              ? Number(sourceRow.version_num ?? 1)
              : Number(sourceRow.version_num ?? 1) + 1
            stored = await this.ctx.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'deliverables',
              fileId: `${existingId}_v${nextVerHint}_${randomUUID().slice(0, 8)}`,
              relativePath: String(sourceRow.path),
              data: nextData,
            })
            writtenPaths.push(stored.storageRelPath)
          }
          const upgraded = await applyDeliverableInPlaceVersionTx(this.ctx, client, {
            projectId: project.id,
            existingRow: sourceRow,
            filename: sourceFilename,
            mimeType: sourceMime,
            version: body.version,
            versionMode: body.versionMode,
            stored,
            maxProjectStorageBytes,
            createQuotaError: createProjectStorageQuotaError,
            emitFileUpdatedEvent: body.emitFileUpdatedEvent,
            actor: buildAgentFileEventActor(agentIdHeader, project.claimedBy, body),
            eventMeta: {
              agentRole: body.agentRole,
              agentLabel: body.agentLabel,
              summary: body.summary,
              waveId: body.waveId,
            },
          })
          return {
            file: upgraded.file,
            forkedFromArea: null,
            previousFileId: fileId,
            appliedEdits,
            unchanged: upgraded.unchanged,
            oldStorageRelPath: upgraded.cleanupOldBlobPath,
            newStorageRelPath: stored.storageRelPath,
            event: upgraded.event,
            artifactTouched: upgraded.artifactTouched,
          }
        }

        let file: SandboxFile
        let forkedFromArea: SandboxArea | null = null
        let oldStorageRelPath: string | null = null
        let newStorageRelPath = ''

        if (sourceArea === 'deliverables' || sourceArea === 'inputs') {
          if (!body.createWorkingCopy) {
            throw new HttpError(
              403,
              'immutable_area',
              `Files in "${sourceArea}" are immutable; set createWorkingCopy=true to fork a working copy`,
            )
          }
          forkedFromArea = sourceArea
          const draftPath =
            validatedTargetPath ?? SafeRelativePathSchema.parse(`working-drafts/${sourceFilename}`)
          const draftVersion = body.version ?? `draft:${String(sourceRow.id)}`

          const existingDraftRes = await client.query(
            `SELECT * FROM sandbox_files
             WHERE project_id = $1 AND area = 'working' AND path = $2 AND purged_at IS NULL AND deleted_at IS NULL
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [project.id, draftPath],
          )

          if (existingDraftRes.rows[0]) {
            const existingDraft = existingDraftRes.rows[0]
            if (isSha256Equal(nextSha256, String(existingDraft.sha256))) {
              return {
                file: mapSandboxFile(existingDraft),
                forkedFromArea,
                previousFileId: fileId,
                appliedEdits,
                unchanged: true,
                oldStorageRelPath: null,
                newStorageRelPath: '',
                event: null,
              }
            }
            await assertProjectStorageDeltaTx(
              client,
              project.id,
              nextData.byteLength,
              Number(existingDraft.bytes ?? 0),
              maxProjectStorageBytes,
              createProjectStorageQuotaError,
            )
            const draftId = String(existingDraft.id)
            oldStorageRelPath = String(existingDraft.storage_rel_path)
            const stored = await this.ctx.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'working',
              fileId: `${draftId}_${randomUUID().slice(0, 8)}`,
              relativePath: draftPath,
              data: nextData,
            })
            writtenPaths.push(stored.storageRelPath)
            newStorageRelPath = stored.storageRelPath

            const updatedRes = await client.query(
              `UPDATE sandbox_files
               SET bytes = $3, sha256 = $4, storage_rel_path = $5, version = $6,
                   updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
               WHERE id = $1 AND project_id = $2
               RETURNING *`,
              [draftId, project.id, stored.bytes, stored.sha256, stored.storageRelPath, draftVersion],
            )
            file = mapSandboxFile(updatedRes.rows[0]!)
            await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
          } else {
            if (isSha256Equal(nextSha256, currentSha)) {
              return {
                file: mapSandboxFile(sourceRow),
                forkedFromArea: null,
                previousFileId: fileId,
                appliedEdits,
                unchanged: true,
                oldStorageRelPath: null,
                newStorageRelPath: '',
                event: null,
              }
            }
            await assertProjectStorageDeltaTx(
              client,
              project.id,
              nextData.byteLength,
              0,
              maxProjectStorageBytes,
              createProjectStorageQuotaError,
            )
            const draftId = `fil_${randomUUID().slice(0, 12)}`
            const stored = await this.ctx.storage.writeProjectFile({
              subject: project.subject,
              projectId: project.id,
              area: 'working',
              fileId: draftId,
              relativePath: draftPath,
              data: nextData,
            })
            writtenPaths.push(stored.storageRelPath)
            newStorageRelPath = stored.storageRelPath

            const insertedRes = await client.query(
              `INSERT INTO sandbox_files (
                 id, project_id, subject, area, path, filename, mime_type,
                 bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
               ) VALUES ($1, $2, $3, 'working', $4, $5, $6, $7, $8, $9, 'agent', $10, NOW(), NOW())
               RETURNING *`,
              [
                draftId,
                project.id,
                project.subject,
                draftPath,
                sourceFilename,
                sourceMime,
                stored.bytes,
                stored.sha256,
                draftVersion,
                stored.storageRelPath,
              ],
            )
            file = mapSandboxFile(insertedRes.rows[0]!)
          }
        } else {
          // Byte-identical patch no-op on working file
          if (isSha256Equal(nextSha256, currentSha)) {
            return {
              file: mapSandboxFile(sourceRow),
              forkedFromArea: null,
              previousFileId: fileId,
              appliedEdits,
              unchanged: true,
              oldStorageRelPath: null,
              newStorageRelPath: '',
              event: null,
            }
          }
          await assertProjectStorageDeltaTx(
            client,
            project.id,
            nextData.byteLength,
            Number(sourceRow.bytes ?? 0),
            maxProjectStorageBytes,
            createProjectStorageQuotaError,
          )
          // In-place update on working file
          const workingId = String(sourceRow.id)
          oldStorageRelPath = String(sourceRow.storage_rel_path)
          const stored = await this.ctx.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: 'working',
            fileId: `${workingId}_${randomUUID().slice(0, 8)}`,
            relativePath: String(sourceRow.path),
            data: nextData,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const updatedRes = await client.query(
            `UPDATE sandbox_files
             SET bytes = $3, sha256 = $4, storage_rel_path = $5,
                 version = COALESCE($6, version),
                 updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
             WHERE id = $1 AND project_id = $2
             RETURNING *`,
            [
              workingId,
              project.id,
              stored.bytes,
              stored.sha256,
              stored.storageRelPath,
              body.version ?? null,
            ],
          )
          file = mapSandboxFile(updatedRes.rows[0]!)
          await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
        }

        let event: ProjectEvent | null = null
        if (shouldEmitFileUpdatedEvent(body.versionMode, body.emitFileUpdatedEvent)) {
          const appended = await this.ctx.appendEventTx(
            client,
            project.id,
            buildAgentFileEventActor(agentIdHeader, project.claimedBy, body),
            {
              kind: 'file_updated',
              fileId: file.id,
              filename: file.filename,
              area: 'working',
              ...(file.version ? { version: file.version } : {}),
              ...(file.id !== fileId ? { previousFileId: fileId } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.summary ? { summary: body.summary } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
          )
          event = appended.event
        }

        return {
          file,
          forkedFromArea,
          previousFileId: fileId,
          appliedEdits,
          unchanged: false,
          oldStorageRelPath,
          newStorageRelPath,
          event,
        }
      })
    } catch (err) {
      for (const relPath of writtenPaths) {
        await this.ctx.storage.deleteStoredFile(relPath).catch(() => {})
      }
      if (err instanceof HttpError && err.code === 'file_not_found') {
        if (await isSpaceFileUserMemory(this.ctx.pool, fileId)) {
          throw createUserMemoryReadOnlyError()
        }
        const mounted = await this.ctx.findMountedExternalRefFileById?.(projectId, fileId)
        if (mounted) {
          if (isUserMemoryPath(mounted.file.path) || isUserMemoryPath(mounted.file.filename)) {
            throw createUserMemoryReadOnlyError()
          }
          throw new HttpError(
            403,
            'readonly_external_ref',
            '外部引用文件为只读挂载，禁止修改源文件；如需改动请先复制到当前工程内',
          )
        }
      }
      throw err
    }

    if (result.oldStorageRelPath && result.oldStorageRelPath !== result.newStorageRelPath) {
      await safelyDeleteUnreferencedBlob(this.ctx, result.oldStorageRelPath, result.newStorageRelPath)
    }
    if (result.event) {
      this.ctx.notifyProject(projectId, result.event)
    }
    if (result.artifactTouched) {
      await this.ctx.notifyArtifactsForFiles?.(projectId, [result.file.id], 'version_bumped')
    }

    return {
      file: {
        ...result.file,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(result.file.id)}/content`,
      },
      forkedFromArea: result.forkedFromArea,
      previousFileId: result.previousFileId,
      appliedEdits: result.appliedEdits,
      event: result.event,
      ...(result.unchanged ? { unchanged: true } : {}),
    }
  }

}
