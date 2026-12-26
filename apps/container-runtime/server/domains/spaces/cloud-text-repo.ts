import { randomUUID } from 'node:crypto'
import path from 'node:path'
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
import {
  classifyLane,
  resolveLaneQuotaMessages,
} from '../billing/lane-quota-engine.ts'
import { mapSandboxFile, mapSpaceFile } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'

export class CloudTextDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  isTextReadableFile(filename: string, mimeType: string): boolean {
    const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
    if (
      baseMime.startsWith('text/') ||
      baseMime === 'application/json' ||
      baseMime === 'application/ld+json' ||
      baseMime === 'application/xml' ||
      baseMime === 'application/yaml' ||
      baseMime === 'application/x-yaml' ||
      baseMime === 'application/javascript' ||
      baseMime === 'application/typescript'
    ) {
      return true
    }
    const ext = path.posix.extname(filename.toLowerCase())
    return [
      '.md',
      '.markdown',
      '.txt',
      '.json',
      '.jsonl',
      '.csv',
      '.tsv',
      '.yaml',
      '.yml',
      '.xml',
      '.html',
      '.htm',
      '.css',
      '.js',
      '.mjs',
      '.ts',
      '.sql',
      '.toml',
      '.ini',
      '.log',
    ].includes(ext)
  }

  inferCloudTextMime(filename: string, explicitMime?: string): string {
    if (explicitMime && explicitMime.trim()) return explicitMime.trim()
    const ext = path.posix.extname(filename.toLowerCase())
    switch (ext) {
      case '.md':
      case '.markdown':
        return 'text/markdown; charset=utf-8'
      case '.json':
      case '.jsonl':
        return 'application/json; charset=utf-8'
      case '.csv':
        return 'text/csv; charset=utf-8'
      case '.yaml':
      case '.yml':
        return 'text/yaml; charset=utf-8'
      case '.xml':
        return 'application/xml; charset=utf-8'
      case '.html':
      case '.htm':
        return 'text/html; charset=utf-8'
      default:
        return 'text/plain; charset=utf-8'
    }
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
  ): Promise<BridgeSpaceWriteTextResponse> {
    const body = BridgeSpaceWriteTextRequestSchema.parse(rawBody)
    const data = Buffer.from(body.content, 'utf8')
    if (data.byteLength > maxFileBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Content exceeds maximum allowed size (${maxFileBytes} bytes)`,
      )
    }

    const filename = body.filename || body.path.split('/').pop() || 'document.md'
    const mimeType = this.inferCloudTextMime(filename, body.mimeType)
    const writtenPaths: string[] = []

    let result: {
      file: SandboxFile
      created: boolean
      previousFileId: string | null
      oldStorageRelPath: string | null
      newStorageRelPath: string
      event: ProjectEvent | null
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
        if (projRes.rows[0].purged_at) {
          throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
        }

        // Server-side anti-bypass write-size backstop for protected lanes while gated lanes are paused
        const cleanLane = agentLane?.trim()
        if (cleanLane && path.posix.basename(body.path).toLowerCase() !== 'readme.md') {
          const billingCtx = await this.ctx.resolveProjectBillingContextTx(
            client,
            projRes.rows[0],
            { lockSubscription: false },
          )
          const { policy: lanePolicy, source: laneSource } = this.ctx.resolveLaneQuotaPolicy(
            billingCtx.account.laneQuotaOverride,
          )
          if (
            lanePolicy.enabled &&
            classifyLane(cleanLane, lanePolicy) === 'protected' &&
            lanePolicy.protectedLaneMaxWriteBytesWhenGated > 0 &&
            data.byteLength > lanePolicy.protectedLaneMaxWriteBytesWhenGated
          ) {
            const balRes = await client.query(
              `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
              [billingCtx.walletSubject],
            )
            const availBal = balRes.rows[0] ? Number(balRes.rows[0].balance_credits ?? 0) : 0
            const leasesMap = await this.ctx.getActiveLeaseTotalsByWalletTx(client, [
              billingCtx.walletSubject,
            ])
            const overlay = this.ctx.buildBillingOverlayFromContext(billingCtx, {
              availableBalanceCredits: availBal,
            })
            const liveProject = this.ctx.mapProjectRow(projRes.rows[0], availBal, {
              ...overlay,
              laneQuotaPolicy: lanePolicy,
              laneQuotaSource: laneSource,
              activeLeases: leasesMap.get(billingCtx.walletSubject),
            })
            if (liveProject.usageSummary?.laneQuota?.workerQuotaState === 'reserve_only') {
              const msgs = resolveLaneQuotaMessages(lanePolicy)
              throw new HttpError(
                402,
                'frontdesk_reserve_bulk_write_guard',
                msgs.workerReserveProtected,
                {
                  maxBytes: lanePolicy.protectedLaneMaxWriteBytesWhenGated,
                  actualBytes: data.byteLength,
                  workerQuotaState: 'reserve_only',
                  recommendedCustomerMessage: msgs.workerReserveProtected,
                },
              )
            }
          }
        }

        const existingRes = await client.query(
          `SELECT * FROM sandbox_files
           WHERE project_id = $1 AND area = $2 AND path = $3 AND purged_at IS NULL AND deleted_at IS NULL
           ORDER BY created_at DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, body.area, body.path],
        )
        const existingRow = existingRes.rows[0] ?? null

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

        let file: SandboxFile
        let created = false
        let previousFileId: string | null = existingRow ? String(existingRow.id) : null
        let oldStorageRelPath: string | null = null
        let newStorageRelPath = ''

        if (existingRow && body.area === 'working') {
          const existingId = String(existingRow.id)
          oldStorageRelPath = String(existingRow.storage_rel_path)
          const stored = await this.ctx.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: 'working',
            fileId: `${existingId}_${randomUUID().slice(0, 8)}`,
            relativePath: body.path,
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
                 updated_at = NOW()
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
          created = false
        } else {
          const newId = `fil_${randomUUID().slice(0, 12)}`
          const stored = await this.ctx.storage.writeProjectFile({
            subject: project.subject,
            projectId: project.id,
            area: body.area,
            fileId: newId,
            relativePath: body.path,
            data,
          })
          writtenPaths.push(stored.storageRelPath)
          newStorageRelPath = stored.storageRelPath

          const insertedRes = await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'agent', $11, NOW(), NOW())
             RETURNING *`,
            [
              newId,
              project.id,
              project.subject,
              body.area,
              body.path,
              filename,
              mimeType,
              stored.bytes,
              stored.sha256,
              body.version ?? null,
              stored.storageRelPath,
            ],
          )
          file = mapSandboxFile(insertedRes.rows[0]!)
          created = true
        }

        let event: ProjectEvent | null = null
        if (body.emitFileUpdatedEvent !== false) {
          const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
          const appended = await this.ctx.appendEventTx(
            client,
            project.id,
            {
              role: 'agent',
              id: agentId,
              ...(body.agentLabel ? { name: body.agentLabel } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
            {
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
            },
          )
          event = appended.event
        }

        return {
          file,
          created,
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
      await this.ctx.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
    }
    if (result.event) {
      this.ctx.notifyProject(projectId, result.event)
    }

    return {
      file: {
        ...result.file,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(result.file.id)}/content`,
      },
      created: result.created,
      previousFileId: result.previousFileId,
      event: result.event,
    }
  }

  async patchCloudSpaceTextFile(
    projectId: string,
    fileId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
    maxFileBytes: number = this.ctx.container.bridgePolicy.maxFileBytes,
  ): Promise<BridgeSpacePatchTextResponse> {
    const body = BridgeSpacePatchTextRequestSchema.parse(rawBody)
    const writtenPaths: string[] = []

    let result: {
      file: SandboxFile
      forkedFromArea: SandboxArea | null
      previousFileId: string | null
      appliedEdits: number
      oldStorageRelPath: string | null
      newStorageRelPath: string
      event: ProjectEvent | null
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
        if (projRes.rows[0].purged_at) {
          throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(409, 'project_closed', `Project ${project.id} is ${project.status}`)
        }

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
        let content = Buffer.from(rawBytes).toString('utf8')

        let appliedEdits = 0
        for (let i = 0; i < body.edits.length; i += 1) {
          const edit = body.edits[i]!
          if (!content.includes(edit.target)) {
            throw new HttpError(
              400,
              'patch_target_not_found',
              `Patch edit #${i} target text was not found in "${sourceFilename}"`,
              { editIndex: i },
            )
          }
          if (edit.replaceAll) {
            content = content.split(edit.target).join(edit.replacement)
          } else {
            const idx = content.indexOf(edit.target)
            content =
              content.slice(0, idx) + edit.replacement + content.slice(idx + edit.target.length)
          }
          appliedEdits += 1
        }

        const nextData = Buffer.from(content, 'utf8')
        if (nextData.byteLength > maxFileBytes) {
          throw new HttpError(
            413,
            'payload_too_large',
            `Patched content exceeds maximum allowed size (${maxFileBytes} bytes)`,
          )
        }

        const sourceArea = String(sourceRow.area) as SandboxArea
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
          const draftPath = SafeRelativePathSchema.parse(
            body.targetPath ?? `working-drafts/${sourceFilename}`,
          )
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
               SET bytes = $3, sha256 = $4, storage_rel_path = $5, version = $6, updated_at = NOW()
               WHERE id = $1 AND project_id = $2
               RETURNING *`,
              [draftId, project.id, stored.bytes, stored.sha256, stored.storageRelPath, draftVersion],
            )
            file = mapSandboxFile(updatedRes.rows[0]!)
          } else {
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
                 version = COALESCE($6, version), updated_at = NOW()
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
        }

        let event: ProjectEvent | null = null
        if (body.emitFileUpdatedEvent !== false) {
          const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
          const appended = await this.ctx.appendEventTx(
            client,
            project.id,
            {
              role: 'agent',
              id: agentId,
              ...(body.agentLabel ? { name: body.agentLabel } : {}),
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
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
        const mounted = await this.ctx.findMountedExternalRefFileById?.(projectId, fileId)
        if (mounted) {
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
      await this.ctx.storage.deleteStoredFile(result.oldStorageRelPath).catch(() => {})
    }
    if (result.event) {
      this.ctx.notifyProject(projectId, result.event)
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
    }
  }

}
