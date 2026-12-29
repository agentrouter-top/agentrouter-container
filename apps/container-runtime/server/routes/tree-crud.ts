// Customer REST Routes for Left-Sidebar File-Tree CRUD, 7-Day Trash, External Read-Only Mounts
// & Software-Engineering Folder Reuse (CONTRACT.md §1.5 C–J).
// Delegated from `routes/projects.ts` via `tryRouteProjectTreeCrud` (works on both `/api/container/v1/...` and `/api/...`).
import type { IncomingMessage, ServerResponse } from 'node:http'
import { diffProjectFileVersions } from '../domains/spaces/file-version-diff.ts'
import { extractFolderToProject, promoteFolderToPersonal } from '../domains/spaces/folder-reuse-repo.ts'
import { resolveTrashRetentionDays } from '../domains/spaces/trash-reaper.ts'
import { HttpError } from '../errors.ts'
import {
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  readJsonBody,
  sendJson,
  serveByteStreamWithRange,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

function sendQuotaLimitError(res: ServerResponse, err: HttpError): void {
  sendJson(res, 403, {
    error: 'active_project_limit_reached',
    code: 'active_project_limit_reached',
    message: err.message,
    activeCount: Number(err.details?.activeCount ?? 0),
    archivedCount: Number(err.details?.archivedCount ?? 0),
    maxActiveProjects: Number(err.details?.maxActiveProjects ?? 0),
    ...(err.details?.featureKey ? { featureKey: String(err.details.featureKey) } : {}),
    ...(err.details?.currentPlanId !== undefined ? { currentPlanId: err.details.currentPlanId } : {}),
    ...(err.details?.currentPlanName !== undefined ? { currentPlanName: err.details.currentPlanName } : {}),
    ...(err.details?.requiredPlanId !== undefined ? { requiredPlanId: err.details.requiredPlanId } : {}),
    ...(err.details?.requiredPlanName !== undefined ? { requiredPlanName: err.details.requiredPlanName } : {}),
    ...(err.details?.upgradeSuggested !== undefined
      ? { upgradeSuggested: Boolean(err.details.upgradeSuggested) }
      : {}),
  })
}

async function assertNotMountedExternalRef(
  ctx: RouteContext,
  projectId: string,
  fileId: string,
): Promise<void> {
  const mounted = await ctx.store.externalRefs.findMountedExternalRefFileById(projectId, fileId)
  if (mounted) {
    throw new HttpError(
      403,
      'readonly_external_ref',
      '外部引用文件为只读挂载，禁止修改源文件；如需改动请先复制到当前工程内',
    )
  }
}

export async function tryRouteProjectTreeCrud(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store } = ctx
  const { identity, access } = customer
  const retentionDays = resolveTrashRetentionDays(process.env)

  // ---- C. Folder Creation --------------------------------------------------------------------------------
  if (method === 'POST' && rest === '/folders') {
    const rawBody = await readJsonBody(req)
    const result = await store.treeCrud.createFolder(projectId, access, rawBody)
    sendJson(res, 201, result)
    return true
  }

  // ---- J. Folder Reuse: Extract to New Project & Promote to Personal Space -------------------------------
  if (method === 'POST' && rest === '/folders/extract-to-project') {
    try {
      const rawBody = await readJsonBody(req)
      const result = await extractFolderToProject(
        store,
        projectId,
        access,
        identity.name ?? undefined,
        rawBody,
        {
          maxProjectStorageBytes: config.maxProjectStorageBytes,
        },
      )
      sendJson(res, 201, result)
    } catch (err) {
      if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
        sendQuotaLimitError(res, err)
        return true
      }
      throw err
    }
    return true
  }

  if (method === 'POST' && rest === '/folders/promote-to-personal') {
    const rawBody = await readJsonBody(req)
    const result = await promoteFolderToPersonal(store, projectId, access, rawBody, {
      maxFileBytes: config.maxUploadBytes,
      maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    sendJson(res, 201, result)
    return true
  }

  // ---- D. Unified Inline Rename (File or Folder) ---------------------------------------------------------
  if (method === 'PATCH' && rest === '/nodes/rename') {
    const rawBody = (await readJsonBody(req)) as Record<string, unknown>
    try {
      const result = await store.treeCrud.renameNode(projectId, access, rawBody)
      sendJson(res, 200, result)
    } catch (err) {
      if (
        err instanceof HttpError &&
        err.code === 'file_not_found' &&
        rawBody?.kind === 'file' &&
        typeof rawBody.fileId === 'string'
      ) {
        await assertNotMountedExternalRef(ctx, projectId, rawBody.fileId)
      }
      throw err
    }
    return true
  }

  // ---- E. Batch Intra-Project Move & Undo ----------------------------------------------------------------
  if (method === 'POST' && rest === '/nodes/move') {
    const rawBody = (await readJsonBody(req)) as Record<string, unknown>
    try {
      const result = await store.treeCrud.moveNodes(projectId, access, rawBody)
      sendJson(res, 200, result)
    } catch (err) {
      if (err instanceof HttpError && err.code === 'file_not_found' && Array.isArray(rawBody?.items)) {
        for (const item of rawBody.items) {
          if (item && typeof item === 'object' && (item as Record<string, unknown>).kind === 'file') {
            const fid = (item as Record<string, unknown>).fileId
            if (typeof fid === 'string') {
              await assertNotMountedExternalRef(ctx, projectId, fid)
            }
          }
        }
      }
      throw err
    }
    return true
  }

  if (method === 'POST' && rest === '/nodes/move/undo') {
    const rawBody = await readJsonBody(req)
    const result = await store.treeCrud.undoMoveNodes(projectId, access, rawBody)
    sendJson(res, 200, result)
    return true
  }

  // ---- G. In-Place Replace, Version History & Non-Destructive Forward Rollback ---------------------------
  const fileReplaceMatch = rest.match(/^\/files\/([^/]+)\/replace$/)
  if (method === 'POST' && fileReplaceMatch) {
    const fileId = decodePathParam(fileReplaceMatch[1]!)
    const filename = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim() || undefined
    const mimeType = headerStr(req, 'x-sandbox-mime-type')?.trim() || undefined
    const expectedSha256 = headerStr(req, 'x-sandbox-sha256')?.trim() || undefined
    const versionNote =
      decodeHeaderValue(headerStr(req, 'x-sandbox-version-note') ?? '').trim() || undefined
    const rawContentLength = headerStr(req, 'content-length')?.trim()
    const parsedLength =
      rawContentLength !== undefined && rawContentLength !== '' ? Number(rawContentLength) : NaN
    const declaredBytes =
      Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : undefined

    try {
      const result = await store.treeCrud.replaceFileStream({
        projectId,
        fileId,
        expectedAccess: access,
        filename,
        mimeType,
        expectedSha256,
        versionNote,
        stream: req,
        maxFileBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        declaredBytes,
      })
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: result.file.bytes })
      sendJson(res, 200, result)
    } catch (err) {
      if (err instanceof HttpError && err.code === 'file_not_found') {
        await assertNotMountedExternalRef(ctx, projectId, fileId)
      }
      throw err
    }
    return true
  }

  const fileVersionDiffMatch = rest.match(/^\/files\/([^/]+)\/versions\/diff$/)
  if (method === 'GET' && fileVersionDiffMatch) {
    const fileId = decodePathParam(fileVersionDiffMatch[1]!)
    const from = url.searchParams.get('from') || undefined
    const to = url.searchParams.get('to') || undefined
    const result = await diffProjectFileVersions(store, projectId, fileId, access, { from, to })
    sendJson(res, 200, result)
    return true
  }

  const fileVersionsMatch = rest.match(/^\/files\/([^/]+)\/versions$/)
  if (method === 'GET' && fileVersionsMatch) {
    const fileId = decodePathParam(fileVersionsMatch[1]!)
    const result = await store.treeCrud.listFileVersions(projectId, fileId, access)
    sendJson(res, 200, result)
    return true
  }

  const fileRollbackMatch = rest.match(/^\/files\/([^/]+)\/versions\/([^/]+)\/rollback$/)
  if (method === 'POST' && fileRollbackMatch) {
    const fileId = decodePathParam(fileRollbackMatch[1]!)
    const versionId = decodePathParam(fileRollbackMatch[2]!)
    const result = await store.treeCrud.rollbackFileVersion(projectId, fileId, versionId, access, {
      maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    sendJson(res, result.unchanged ? 200 : 201, result)
    return true
  }

  // ---- H. 7-Day Soft-Delete Trash, Restore & 2-Step Permanent Purge --------------------------------------
  if (method === 'POST' && rest === '/trash') {
    const rawBody = (await readJsonBody(req)) as Record<string, unknown>
    try {
      const result = await store.treeTrash.softDeleteNodes(projectId, access, rawBody, {
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        retentionDays,
      })
      sendJson(res, 200, result)
    } catch (err) {
      if (err instanceof HttpError && err.code === 'file_not_found' && Array.isArray(rawBody?.items)) {
        for (const item of rawBody.items) {
          if (item && typeof item === 'object' && (item as Record<string, unknown>).kind === 'file') {
            const fid = (item as Record<string, unknown>).fileId
            if (typeof fid === 'string') {
              await assertNotMountedExternalRef(ctx, projectId, fid)
            }
          }
        }
      }
      throw err
    }
    return true
  }

  if (method === 'GET' && rest === '/trash') {
    const result = await store.treeTrash.listTrash(projectId, access, retentionDays)
    sendJson(res, 200, result)
    return true
  }

  if (method === 'POST' && rest === '/trash/restore') {
    const rawBody = await readJsonBody(req)
    const result = await store.treeTrash.restoreTrash(projectId, access, rawBody, {
      maxProjectStorageBytes: config.maxProjectStorageBytes,
      retentionDays,
    })
    sendJson(res, 200, result)
    return true
  }

  if (method === 'DELETE' && rest === '/trash') {
    const rawBody = await readJsonBody(req)
    const result = await store.treeTrash.purgeTrash(projectId, access, rawBody, retentionDays)
    sendJson(res, 200, result)
    return true
  }

  // ---- I. Read-Only External Mounts (`外部引用`) ---------------------------------------------------------
  if (method === 'GET' && rest === '/external-refs') {
    const externalRefs = await store.externalRefs.listExternalRefs(projectId, access)
    sendJson(res, 200, { externalRefs })
    return true
  }

  if (method === 'GET' && rest === '/external-refs/catalog') {
    const catalog = await store.externalRefs.getExternalRefCatalog(projectId, access)
    sendJson(res, 200, catalog)
    return true
  }

  if (method === 'POST' && rest === '/external-refs') {
    const rawBody = await readJsonBody(req)
    const result = await store.externalRefs.createExternalRef(projectId, access, rawBody)
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  if (method === 'POST' && rest === '/external-refs/attach') {
    const rawBody = await readJsonBody(req)
    const result = await store.externalRefs.attachSourceProjectFiles(projectId, access, rawBody)
    sendJson(res, result.attachedCount > 0 ? 201 : 200, result)
    return true
  }

  const extRefMatch = rest.match(/^\/external-refs\/([^/]+)$/)
  if (method === 'DELETE' && extRefMatch) {
    const refId = decodePathParam(extRefMatch[1]!)
    const result = await store.externalRefs.removeExternalRef(projectId, refId, access)
    sendJson(res, 200, result)
    return true
  }

  const extRefFilesMatch = rest.match(/^\/external-refs\/([^/]+)\/files$/)
  if (method === 'GET' && extRefFilesMatch) {
    const refId = decodePathParam(extRefFilesMatch[1]!)
    const result = await store.externalRefs.listExternalRefFiles(projectId, refId, access)
    sendJson(res, 200, result)
    return true
  }

  const extRefDownloadMatch = rest.match(/^\/external-refs\/([^/]+)\/download$/)
  if ((method === 'GET' || method === 'HEAD') && extRefDownloadMatch) {
    const refId = decodePathParam(extRefDownloadMatch[1]!)
    const fileIdParam = url.searchParams.get('fileId')?.trim() || null
    const { meta, bytes } = await store.externalRefs.getExternalRefDownload(
      projectId,
      refId,
      fileIdParam,
      access,
    )
    res.setHeader('X-External-Ref-ReadOnly', '1')
    await serveByteStreamWithRange(
      req,
      res,
      method,
      url,
      {
        filename: meta.filename,
        mimeType: meta.mimeType,
        sha256: meta.sha256,
      },
      bytes,
      (outBytes) =>
        outBytes > 0
          ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes })
          : Promise.resolve(),
    )
    return true
  }

  return false
}
