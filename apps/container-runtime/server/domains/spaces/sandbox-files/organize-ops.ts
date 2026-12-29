import {
  BridgeSpaceOrganizeRequestSchema,
  SafeRelativePathSchema,
  type BridgeSpaceOrganizeResponse,
  type BridgeSpaceOrganizeResultItem,
  type ProjectEvent,
  type SandboxArea,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import { HttpError } from '../../../errors.ts'
import {
  createUserMemoryReadOnlyError,
  isSpaceFileUserMemory,
  isUserMemoryPath,
} from '../../personal-space/preferences-service.ts'
import { mapSandboxFile } from '../../shared/mappers.ts'
import type { StoreDomainContext } from '../../shared/types.ts'

function isControlOrUnsafeName(value: string): boolean {
  return /[\u0000-\u001f\u007f\\]/.test(value)
}

function normalizeOrganizeTargetPath(input: {
  targetFolder: string
  targetFilename?: string
  currentFilename: string
}): { cleanFolder: string; finalFilename: string; newPath: string } {
  const rawFolder = String(input.targetFolder ?? '').trim()
  if (
    isControlOrUnsafeName(rawFolder) ||
    rawFolder.startsWith('/') ||
    /^[A-Za-z]:/.test(rawFolder) ||
    rawFolder.includes('//')
  ) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Invalid targetFolder "${rawFolder}": must be a clean relative POSIX path without traversal or leading slashes`,
    )
  }

  const cleanFolder = rawFolder.replace(/\/+$/, '')
  if (cleanFolder.length > 0) {
    const segments = cleanFolder.split('/')
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.ar-')) {
        throw new HttpError(
          400,
          'invalid_target_path',
          `Invalid folder segment "${seg}" in targetFolder "${rawFolder}"`,
        )
      }
    }
  }

  const finalFilename =
    input.targetFilename !== undefined
      ? String(input.targetFilename).trim()
      : String(input.currentFilename || '').trim()
  if (
    !finalFilename ||
    finalFilename.length > 200 ||
    finalFilename === '.' ||
    finalFilename === '..' ||
    finalFilename.includes('/') ||
    isControlOrUnsafeName(finalFilename) ||
    finalFilename.startsWith('.ar-')
  ) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Invalid targetFilename "${finalFilename}": must be a plain filename without path separators`,
    )
  }

  const newPath = cleanFolder ? `${cleanFolder}/${finalFilename}` : finalFilename
  if (
    newPath.startsWith('working/specialists/') ||
    newPath.startsWith('specialists/') ||
    newPath.startsWith('.ar-') ||
    newPath.includes('/.ar-')
  ) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Target path "${newPath}" uses a reserved internal directory prefix`,
    )
  }

  const parsed = SafeRelativePathSchema.safeParse(newPath)
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_target_path',
      `Target path "${newPath}" failed relative path validation: ${parsed.error.issues[0]?.message ?? 'invalid path'}`,
    )
  }

  return { cleanFolder, finalFilename, newPath: parsed.data }
}

export async function organizeProjectFiles(
  ctx: StoreDomainContext,
  projectId: string,
  agentIdHeader: string | undefined,
  rawBody: unknown,
): Promise<BridgeSpaceOrganizeResponse> {
  const body = BridgeSpaceOrganizeRequestSchema.parse(rawBody)

  const seenOpIds = new Set<string>()
  for (const op of body.operations) {
    if (seenOpIds.has(op.fileId)) {
      throw new HttpError(
        400,
        'duplicate_file_id',
        `Duplicate fileId "${op.fileId}" in organize batch`,
      )
    }
    seenOpIds.add(op.fileId)
  }

  const txResult = await withTransaction(ctx.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = ctx.mapProjectRow(projRes.rows[0])
    if (projRes.rows[0].purged_at) {
      throw new HttpError(
        409,
        'project_purged',
        `Project ${project.id} has been purged and files can no longer be organized`,
      )
    }
    if (project.status === 'cancelled' || project.status === 'completed') {
      throw new HttpError(
        409,
        'project_closed',
        `Project ${project.id} is ${project.status} and files can no longer be organized`,
      )
    }

    const activeRes = await client.query(
      `SELECT * FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
       FOR UPDATE`,
      [project.id],
    )
    const activeById = new Map<string, Record<string, unknown>>()
    for (const row of activeRes.rows) {
      activeById.set(String(row.id), row)
    }

    interface PlannedMove {
      row: Record<string, unknown>
      fileId: string
      area: SandboxArea
      previousPath: string
      previousFilename: string
      newPath: string
      newFilename: string
      changed: boolean
      preservedOriginalPath: string | null
    }

    const plannedMoves: PlannedMove[] = []
    const movingIds = new Set<string>()

    for (const op of body.operations) {
      const row = activeById.get(op.fileId)
      if (!row) {
        throw new HttpError(
          404,
          'file_not_found',
          `Sandbox file not found in project ${project.id}: ${op.fileId}`,
          { missingFileId: op.fileId },
        )
      }
      const area = String(row.area) as SandboxArea
      const previousPath = String(row.path)
      const previousFilename = String(row.filename)
      const normalized = normalizeOrganizeTargetPath({
        targetFolder: op.targetFolder,
        targetFilename: op.targetFilename,
        currentFilename: previousFilename,
      })
      if (
        isUserMemoryPath(previousPath) ||
        isUserMemoryPath(previousFilename) ||
        isUserMemoryPath(normalized.newPath) ||
        isUserMemoryPath(normalized.finalFilename)
      ) {
        throw createUserMemoryReadOnlyError()
      }
      const changed =
        normalized.newPath !== previousPath || normalized.finalFilename !== previousFilename
      const existingOriginal = row.original_relative_path
        ? String(row.original_relative_path)
        : null
      const preservedOriginalPath = changed
        ? (existingOriginal ?? previousPath)
        : existingOriginal

      movingIds.add(op.fileId)
      plannedMoves.push({
        row,
        fileId: op.fileId,
        area,
        previousPath,
        previousFilename,
        newPath: normalized.newPath,
        newFilename: normalized.finalFilename,
        changed,
        preservedOriginalPath,
      })
    }

    const occupiedPaths = new Map<string, string>()
    for (const row of activeRes.rows) {
      const id = String(row.id)
      if (movingIds.has(id)) continue
      const key = `${String(row.area)}:${String(row.path).toLowerCase()}`
      occupiedPaths.set(key, id)
    }
    for (const move of plannedMoves) {
      const key = `${move.area}:${move.newPath.toLowerCase()}`
      const conflictingId = occupiedPaths.get(key)
      if (conflictingId && conflictingId !== move.fileId) {
        throw new HttpError(
          409,
          'path_collision',
          `Target path "${move.newPath}" in area "${move.area}" collides with existing file ${conflictingId}`,
          {
            fileId: move.fileId,
            conflictingFileId: conflictingId,
            area: move.area,
            targetPath: move.newPath,
          },
        )
      }
      occupiedPaths.set(key, move.fileId)
    }

    const results: BridgeSpaceOrganizeResultItem[] = []
    let movedCount = 0
    let unchangedCount = 0

    for (const move of plannedMoves) {
      if (!move.changed) {
        unchangedCount += 1
        results.push({
          fileId: move.fileId,
          area: move.area,
          previousPath: move.previousPath,
          newPath: move.newPath,
          originalRelativePath: move.preservedOriginalPath,
          previousFilename: move.previousFilename,
          newFilename: move.newFilename,
          changed: false,
          file: mapSandboxFile(move.row),
        })
        continue
      }

      const updatedRes = await client.query(
        `UPDATE sandbox_files
         SET path = $3,
             filename = $4,
             original_relative_path = $5,
             updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [move.fileId, project.id, move.newPath, move.newFilename, move.preservedOriginalPath],
      )
      const updatedFile = mapSandboxFile(updatedRes.rows[0]!)
      movedCount += 1
      results.push({
        fileId: move.fileId,
        area: move.area,
        previousPath: move.previousPath,
        newPath: move.newPath,
        originalRelativePath: updatedFile.originalRelativePath ?? move.preservedOriginalPath,
        previousFilename: move.previousFilename,
        newFilename: move.newFilename,
        changed: true,
        file: updatedFile,
      })
    }

    let emittedEvent: ProjectEvent | null = null
    const summaryText =
      body.summary?.trim() ||
      (movedCount > 0 ? `已整理 ${movedCount} 份项目文件至结构化目录` : null)

    let touchedArtifactFileIds: string[] = []
    if (movedCount > 0) {
      const changedChanges = results
        .filter((r) => r.changed)
        .map((r) => ({
          fileId: r.fileId,
          ...(r.newFilename !== r.previousFilename ? { newFilename: r.newFilename } : {}),
        }))
      touchedArtifactFileIds =
        (await ctx.syncArtifactsOnFilesRenamedOrMovedTx?.(client, project.id, changedChanges)) ?? []
      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
      if (body.emitEvent !== false) {
        const firstMoved = results.find((r) => r.changed)
        if (firstMoved) {
          const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
          const appended = await ctx.appendEventTx(
            client,
            project.id,
            {
              role: 'agent',
              id: agentId,
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
            {
              kind: 'file_updated',
              fileId: firstMoved.fileId,
              filename: firstMoved.newFilename,
              area: firstMoved.area,
              ...(body.agentRole ? { agentRole: body.agentRole } : {}),
              ...(body.agentLabel ? { agentLabel: body.agentLabel } : {}),
              ...(summaryText ? { summary: summaryText } : {}),
              ...(body.waveId ? { waveId: body.waveId } : {}),
            },
          )
          emittedEvent = appended.event
        }
      }
    }

    return {
      projectId: project.id,
      movedCount,
      unchangedCount,
      results,
      summary: summaryText,
      event: emittedEvent,
      touchedArtifactFileIds,
    }
  }).catch(async (err: unknown) => {
    if (
      err instanceof HttpError &&
      err.code === 'file_not_found' &&
      typeof err.details?.missingFileId === 'string'
    ) {
      if (await isSpaceFileUserMemory(ctx.pool, err.details.missingFileId)) {
        throw createUserMemoryReadOnlyError()
      }
      const mounted = await ctx.findMountedExternalRefFileById?.(
        projectId,
        err.details.missingFileId,
      )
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
  })

  if (txResult.event) {
    ctx.notifyProject(projectId, txResult.event)
  }
  if (txResult.touchedArtifactFileIds.length > 0) {
    await ctx.notifyArtifactsForFiles?.(projectId, txResult.touchedArtifactFileIds, 'updated')
  }

  const { touchedArtifactFileIds: _touched, ...responsePayload } = txResult
  return responsePayload
}
