// Project file listing, upload/presign/instant-check/import, intake-notify,
// voice upload (with `validateSafeNodeName` hardening), promote, export, download, draft-save, and soft-delete routes.

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { SandboxAreaSchema } from '@agentrouter-top/container-protocol'
import { isActiveOrScriptableDownload } from '../../domains/artifacts/html-sandbox.ts'
import { withPreviewKind } from '../../domains/personal-space/index.ts'
import { shouldHideWorkingArea } from '../../domains/shared/types.ts'
import { resolveTrashRetentionDays } from '../../domains/spaces/trash-reaper.ts'
import {
  LifecycleBucketSchema,
  bucketToDefaultArea,
  normalizeSafeUploadRelativePath,
  validateSafeNodeName,
} from '../../domains/spaces/tree-crud-schemas.ts'
import { isPinnedReadmeFile } from '../../domains/spaces/tree-taxonomy.ts'
import { HttpError } from '../../errors.ts'
import { emitIntakeSubmittedTelemetry } from '../../telemetry.ts'
import {
  MAX_VOICE_BYTES,
  VOICE_MIME_EXT,
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  readJsonBody,
  readJsonBodyWithBytes,
  readRawBody,
  resolveClientIp,
  sendJson,
  serveByteStreamWithRange,
  serveDocxExportResponse,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'
import {
  IntakeLandedBodySchema,
  IntakeNotifyBodySchema,
  buildMaterialsLandedMessage,
  consumeIntakeNotifyRateLimit,
} from './slash-and-intake.ts'

/**
 * Validate `X-Sandbox-Filename` for `POST /voice` via `validateSafeNodeName`
 * (blocking traversal segments, control chars, invalid names, and oversized strings)
 * with a clean `voice-${nowMs}${ext}` fallback.
 */
export function sanitizeVoiceUploadFilename(
  rawFilename: string,
  ext: string,
  nowMs = Date.now(),
): string {
  const trimmed = String(rawFilename || '').trim()
  if (trimmed) {
    const segments = trimmed.split(/[/\\]/)
    if (!segments.some((seg) => seg === '..')) {
      const base = path.posix.basename(trimmed.replace(/\\/g, '/'))
      try {
        return validateSafeNodeName(base, 260)
      } catch {
        // Fall through to safe generated voice filename
      }
    }
  }
  return `voice-${nowMs}${ext}`
}

export async function tryRouteProjectFilesAndVoice(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, accessGate } = ctx
  const { identity, subject, isGuest, isExplicitOperator, access } = customer

  if (method === 'GET' && rest === '/files') {
    const project = await store.getProjectOrThrow(projectId, access)
    const hideWorking = shouldHideWorkingArea(project, access)
    const files = (await store.treeCrud.listProjectFilesWithTreeMeta(projectId, access)).map(withPreviewKind)
    const folders = await store.treeCrud.listProjectFolders(projectId, access)
    const externalRefs = await store.externalRefs.listExternalRefs(projectId, access)
    const { trashCount } = await store.treeTrash.getTrashSummaryCounts(
      projectId, hideWorking, resolveTrashRetentionDays(process.env),
    )
    sendJson(res, 200, { files, folders, externalRefs, trashCount })
    return true
  }

  if (method === 'POST' && rest === '/files') {
    const relPath = normalizeSafeUploadRelativePath(
      decodeHeaderValue(headerStr(req, 'x-sandbox-path') ?? '') || 'input.bin',
    )
    const rawFilename =
      decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '') ||
      relPath.split('/').pop() ||
      'input.bin'
    const filename = validateSafeNodeName(rawFilename, 260)
    if (isPinnedReadmeFile({ filename, path: relPath })) {
      throw new HttpError(400, 'cannot_replace_readme', '工程主简报 README.md 受保护，请使用简报编辑入口更新')
    }
    const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
    const expectedSha256 = headerStr(req, 'x-sandbox-sha256')
    const requestedArea = headerStr(req, 'x-sandbox-area')?.trim()
    const rawBucket = headerStr(req, 'x-sandbox-bucket')?.trim()
    const explicitBucket = rawBucket ? LifecycleBucketSchema.parse(rawBucket) : undefined
    const rawCollision = headerStr(req, 'x-sandbox-collision')?.trim().toLowerCase()
    const collisionMode =
      rawCollision === 'ask' || rawCollision === 'replace' || rawCollision === 'copy'
        ? rawCollision
        : undefined
    const area = explicitBucket
      ? bucketToDefaultArea(explicitBucket)
      : isExplicitOperator && requestedArea === 'working'
        ? SandboxAreaSchema.parse('working')
        : 'inputs'
    const rawContentLength = headerStr(req, 'content-length')?.trim()
    const parsedLength =
      rawContentLength !== undefined && rawContentLength !== '' ? Number(rawContentLength) : NaN
    const declaredBytes =
      Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : undefined

    let finalRelPath = relPath
    let finalFilename = filename
    if (explicitBucket || collisionMode) {
      const decision = await store.treeCrud.resolveUploadCollision({
        projectId, expectedAccess: access, relativePath: relPath, filename, mimeType, area,
        explicitBucket, collisionMode: collisionMode ?? 'copy',
      })
      if (decision.action === 'replace') {
        const replaced = await store.treeCrud.replaceFileStream({
          projectId, fileId: decision.existingFileId, expectedAccess: access,
          filename, mimeType, expectedSha256, stream: req,
          maxFileBytes: config.maxUploadBytes, maxProjectStorageBytes: config.maxProjectStorageBytes,
          declaredBytes,
        })
        await store.recordProjectTrafficAsync(projectId, { fileBytesIn: replaced.file.bytes })
        sendJson(res, 200, { ...replaced, replaced: true })
        return true
      }
      finalRelPath = decision.relativePath
      finalFilename = decision.filename
    }

    const file = await store.uploadFileStream({
      projectId, expectedSubject: access, area, relativePath: finalRelPath, filename: finalFilename,
      mimeType, lifecycleBucket: explicitBucket ?? null,
      uploadedBy: isExplicitOperator && area === 'working' ? 'agent' : 'customer',
      stream: req, maxFileBytes: config.maxUploadBytes,
      maxProjectStorageBytes: config.maxProjectStorageBytes, declaredBytes, expectedSha256,
    })
    await store.recordProjectTrafficAsync(projectId, { fileBytesIn: file.bytes })
    sendJson(res, 201, { file })
    return true
  }

  if (method === 'POST' && rest === '/files/instant-check') {
    const rawBody = await readJsonBody(req)
    sendJson(res, 200, await store.instantCheckProjectFiles({
      projectId, expectedSubject: access, rawBody,
      maxProjectStorageBytes: config.maxProjectStorageBytes, maxFileBytes: config.maxUploadBytes,
    }))
    return true
  }

  if (method === 'POST' && rest === '/files/presign') {
    const rawBody = await readJsonBody(req)
    sendJson(res, 200, await store.createPresignedProjectUpload({
      projectId, expectedSubject: access, rawBody,
      sessionSecret: config.sessionSecret, isExplicitOperator,
      maxFileBytes: config.maxUploadBytes, maxProjectStorageBytes: config.maxProjectStorageBytes,
      presignExpiresSeconds: config.storage.s3?.presignExpiresSeconds,
    }))
    return true
  }

  if (method === 'POST' && rest === '/files/presign/complete') {
    const rawBody = await readJsonBody(req)
    const result = await store.completePresignedProjectUpload({
      projectId, expectedSubject: access, rawBody,
      sessionSecret: config.sessionSecret,
      maxFileBytes: config.maxUploadBytes, maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    if (!result.deduplicated) {
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: result.file.bytes })
    }
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  if (method === 'POST' && rest === '/intake-notify') {
    const existingProj = await store.getProjectOrThrow(projectId, access)
    const parsed = IntakeNotifyBodySchema.parse(await readJsonBody(req))
    const releaseMode = existingProj.deliveryReleaseMode ?? 'auto'
    if (releaseMode !== 'manual_release' && parsed.entry !== 'concierge_drop') {
      sendJson(res, 200, {
        accepted: false, skipped: true, reason: 'not_intake_release_mode', batchId: parsed.batchId,
      })
      return true
    }
    if (!consumeIntakeNotifyRateLimit(`${projectId}:${subject}`)) {
      throw new HttpError(429, 'rate_limited', 'Too many intake notifications for this project; please wait a moment')
    }
    let inserted = false
    try {
      const resEmit = await emitIntakeSubmittedTelemetry(store.pool, config, {
        projectId, title: existingProj.title, customerSubject: existingProj.subject,
        batchId: parsed.batchId, fileCount: parsed.fileCount, totalBytes: parsed.totalBytes,
        releaseMode, entry: parsed.entry,
      })
      inserted = resEmit.inserted
    } catch {
      // Never fail or block customer intake if telemetry outbox encounters a transient error
    }
    sendJson(res, 202, { accepted: true, deduplicated: !inserted, batchId: parsed.batchId })
    return true
  }

  if (method === 'POST' && rest === '/intake-landed') {
    const existingProj = await store.getProjectOrThrow(projectId, access)
    const parsed = IntakeLandedBodySchema.parse(await readJsonBody(req, 256 * 1024))
    const isManualRelease = existingProj.deliveryReleaseMode === 'manual_release'
    await accessGate.assertAiTurnAllowed({
      projectId,
      subject,
      clientIp: resolveClientIp(req),
      isGuest,
      isOperator: isExplicitOperator,
      skipConcurrentTurnLock: isManualRelease,
      studioStatus: existingProj.studioStatus,
    })

    const destinationLabel =
      parsed.destinationLabel ||
      (parsed.destination === 'personal_space' ? '我的资料' : existingProj.title || '当前空间')
    const attachments =
      parsed.destination === 'project'
        ? parsed.files
            .filter((f) => Boolean(f.fileId))
            .slice(0, 12)
            .map((f) => ({
              fileId: f.fileId!,
              filename: f.filename,
              mimeType: f.mimeType || 'application/octet-stream',
              bytes: f.bytes ?? 0,
              kind: 'file' as const,
            }))
        : []
    const bodyText = buildMaterialsLandedMessage({ ...parsed, destinationLabel })
    const posted = await store.postCustomerMessage(projectId, access, identity.name, {
      body: bodyText,
      format: 'plain',
      attachments,
      meta: {
        eventKind: 'materials_landed',
        batchId: parsed.batchId,
        destination: parsed.destination,
        destinationLabel,
        fileCount: parsed.files.length,
        folderNames: parsed.folderNames,
        files: parsed.files.slice(0, 50),
      },
      idempotencyKey: `intake:${parsed.batchId}`,
    })
    if (!isManualRelease && !posted.deduplicated) {
      accessGate.markTurnInFlight(projectId)
    }
    if (isManualRelease) {
      const totalBytes = parsed.files.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0)
      await emitIntakeSubmittedTelemetry(store.pool, config, {
        projectId,
        title: existingProj.title,
        customerSubject: existingProj.subject,
        batchId: parsed.batchId,
        fileCount: parsed.files.length,
        totalBytes,
        releaseMode: 'manual_release',
        entry: 'drop',
      }).catch(() => {})
    }
    sendJson(res, posted.deduplicated ? 200 : 201, {
      event: posted.event,
      deduplicated: posted.deduplicated,
      batchId: parsed.batchId,
    })
    return true
  }

  if (method === 'POST' && rest === '/files/import-shared') {
    const rawBody = await readJsonBody(req)
    const result = await store.importSharedFileToProject(access, projectId, rawBody, {
      maxFileBytes: config.maxUploadBytes, maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    if (!result.deduplicated) {
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: result.file.bytes })
    }
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  if (method === 'POST' && rest === '/voice') {
    const rawMime = headerStr(req, 'x-sandbox-mime-type') ?? headerStr(req, 'content-type') ?? ''
    const baseMime = rawMime.split(';')[0]?.trim().toLowerCase() ?? ''
    const ext = VOICE_MIME_EXT[baseMime]
    if (!ext) {
      throw new HttpError(400, 'invalid_audio_type', `Unsupported audio MIME type: ${baseMime || 'unknown'}`)
    }
    const bytes = await readRawBody(req, Math.min(config.maxUploadBytes, MAX_VOICE_BYTES))
    if (bytes.byteLength === 0) {
      throw new HttpError(400, 'empty_audio', 'Audio payload cannot be empty')
    }
    // Intentionally ignore X-Sandbox-Path so locked consult projects cannot write arbitrary paths
    const relPath = `voice/${randomUUID()}${ext}`
    const rawFilename = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '')
    const safeFilename = sanitizeVoiceUploadFilename(rawFilename, ext)
    const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

    const file = await store.uploadFile({
      projectId, expectedSubject: access, area: 'inputs', relativePath: relPath,
      filename: safeFilename, mimeType: baseMime, uploadedBy: 'customer', data: bytes,
      expectedSha256, allowLockedConsultUpload: true, maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
    sendJson(res, 201, { file })
    return true
  }

  const filePromoteMatch = rest.match(/^\/files\/([^/]+)\/promote$/)
  if (method === 'POST' && filePromoteMatch) {
    const fileId = decodePathParam(filePromoteMatch[1]!)
    const result = await store.promoteProjectFileToSharedSpace(
      access, projectId, fileId, await readJsonBody(req),
      { uploadedBy: 'customer', targetScope: 'shared_customer', maxFileBytes: config.maxUploadBytes },
    )
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  const fileExportMatch = rest.match(/^\/files\/([^/]+)\/export$/)
  if ((method === 'GET' || method === 'HEAD') && fileExportMatch) {
    const fileId = decodePathParam(fileExportMatch[1]!)
    const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
    if (format !== 'docx') {
      throw new HttpError(400, 'invalid_export_format', `Unsupported export format: ${format}`)
    }
    const { meta, bytes } = await store.getFileForDownload(projectId, fileId, access)
    await serveDocxExportResponse(
      res, method,
      { filename: meta.filename, mimeType: meta.mimeType, sha256: meta.sha256, version: meta.version },
      bytes,
      (outBytes) =>
        outBytes > 0 ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }) : Promise.resolve(),
    )
    return true
  }

  const fileDownloadMatch = rest.match(/^\/files\/([^/]+)\/download$/)
  if ((method === 'GET' || method === 'HEAD') && fileDownloadMatch) {
    const fileId = decodePathParam(fileDownloadMatch[1]!)
    const { meta, bytes } = await store.getFileForDownload(projectId, fileId, access)
    const isScriptable = isActiveOrScriptableDownload(meta.filename, meta.mimeType)
    let effectiveUrl = url
    if (isScriptable) {
      effectiveUrl = new URL(url.toString())
      effectiveUrl.searchParams.delete('inline')
      effectiveUrl.searchParams.set('download', '1')
      res.setHeader('Content-Security-Policy', 'sandbox')
    }
    await serveByteStreamWithRange(
      req, res, method, effectiveUrl,
      { filename: meta.filename, mimeType: isScriptable ? 'application/octet-stream' : meta.mimeType, sha256: meta.sha256 },
      bytes,
      (outBytes) =>
        outBytes > 0 ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }) : Promise.resolve(),
    )
    return true
  }

  const fileIdMatch = rest.match(/^\/files\/([^/]+)$/)
  if (method === 'PUT' && fileIdMatch) {
    const fileId = decodePathParam(fileIdMatch[1]!)
    const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
    const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
    const result = await store.saveWorkingDraftFile(projectId, fileId, access, rawBody, config.maxUploadBytes)
    await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
    sendJson(res, 200, result)
    return true
  }

  if (method === 'DELETE' && fileIdMatch) {
    const fileId = decodePathParam(fileIdMatch[1]!)
    sendJson(res, 200, await store.treeTrash.softDeleteSingleFile(projectId, fileId, access, {
      maxProjectStorageBytes: config.maxProjectStorageBytes,
      retentionDays: resolveTrashRetentionDays(process.env),
    }))
    return true
  }

  return false
}
