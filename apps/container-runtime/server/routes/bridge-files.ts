import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  DeliverableVersionModeSchema,
  SandboxAreaSchema,
} from '@agentrouter-top/container-protocol'
import type { BridgeAuthContext } from '../auth.ts'
import { refreshAdvisoryDocCiOnDeliverableWrite } from '../domains/projects/doc-governance-publish-hook.ts'
import { resolveVerifiedMeshAttachmentForProject } from '../domains/signals/mesh-attachment-resolver.ts'
import { buildSpacesIndexForProject } from '../domains/spaces/spaces-index.ts'
import {
  normalizeSafeUploadRelativePath,
  validateSafeNodeName,
} from '../domains/spaces/tree-crud-schemas.ts'
import { HttpError } from '../errors.ts'
import {
  contentDisposition,
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  readJsonBody,
  readJsonBodyWithBytes,
  readRawBody,
  sendJson,
  sendJsonAndMeter,
  type RouteContext,
} from './helpers.ts'

export async function tryRouteBridgeSpaceFileDownload(
  ctx: RouteContext,
  method: string,
  pathname: string,
  res: ServerResponse,
  bridgeAuth?: BridgeAuthContext,
): Promise<boolean> {
  const bridgeSpaceFileMatch = pathname.match(
    /^\/api\/bridge\/v1\/spaces\/files\/([^/]+)\/content$/,
  )
  if (method !== 'GET' || !bridgeSpaceFileMatch) return false
  const fileId = decodePathParam(bridgeSpaceFileMatch[1]!)
  const { meta, bytes } = await ctx.store.getSpaceFileForBridge(
    fileId,
    bridgeAuth?.kind === 'project_lease'
      ? { ownerSubject: bridgeAuth.ownerSubject }
      : undefined,
  )
  res.writeHead(200, {
    'Content-Type': meta.mimeType,
    'Content-Length': String(bytes.byteLength),
    'X-Content-Sha256': meta.sha256,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': contentDisposition(meta.filename),
  })
  res.end(Buffer.from(bytes))
  return true
}

export async function tryRouteBridgeProjectFiles(
  ctx: RouteContext,
  projectId: string,
  method: string,
  rest: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store } = ctx

  if (method === 'GET' && rest === '/sandbox') {
    const manifest = await store.getSandboxManifest(projectId)
    await sendJsonAndMeter(res, 200, manifest, (outBytes) =>
      store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
    )
    return true
  }

  if (method === 'GET' && rest === '/spaces') {
    const spaces = await store.getProjectSpacesForBridge(projectId)
    await sendJsonAndMeter(res, 200, spaces, (outBytes) =>
      store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
    )
    return true
  }

  if (rest === '/spaces-index') {
    if (method !== 'GET') {
      throw new HttpError(
        403,
        'spaces_index_read_only',
        'spaces-index.json is a runtime-derived read-only projection and cannot be modified',
      )
    }
    const rawLimit = url.searchParams.get('limit')
    const parsedLimit = rawLimit ? Number(rawLimit) : undefined
    const indexProjection = await buildSpacesIndexForProject(store, projectId, {
      ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
    })
    res.setHeader('X-Spaces-Index-ReadOnly', '1')
    res.setHeader('Cache-Control', 'no-store')
    await sendJsonAndMeter(res, 200, indexProjection, (outBytes) =>
      store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesOut: outBytes }),
    )
    return true
  }

  if (method === 'POST' && rest === '/spaces/promote') {
    const result = await store.promoteProjectFileFromBridge(
      projectId,
      await readJsonBody(req),
      config.maxUploadBytes,
    )
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  const spaceTextReadMatch = rest.match(/^\/space\/files\/([^/]+)\/text$/)
  if (method === 'GET' && spaceTextReadMatch) {
    const fileId = decodePathParam(spaceTextReadMatch[1]!)
    const startLineRaw = url.searchParams.get('startLine')
    const endLineRaw = url.searchParams.get('endLine')
    const startLine = startLineRaw ? Number(startLineRaw) : undefined
    const endLine = endLineRaw ? Number(endLineRaw) : undefined
    const result = await store.readCloudSpaceTextFile(projectId, fileId, {
      ...(startLine !== undefined && Number.isFinite(startLine) ? { startLine } : {}),
      ...(endLine !== undefined && Number.isFinite(endLine) ? { endLine } : {}),
    })
    await sendJsonAndMeter(res, 200, result, (outBytes) =>
      store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
    )
    return true
  }

  if (method === 'PUT' && rest === '/space/files') {
    const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const agentLane = headerStr(req, 'x-agent-lane')?.trim() || undefined
    const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
    const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
    const result = await store.writeCloudSpaceTextFile(
      projectId,
      agentId,
      rawBody,
      config.maxUploadBytes,
      agentLane,
      config.maxProjectStorageBytes,
    )
    await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
    await refreshAdvisoryDocCiOnDeliverableWrite(store, {
      projectId,
      area: result.file.area,
      filename: result.file.filename,
      unchanged: result.unchanged,
    })
    sendJson(res, result.created ? 201 : 200, result)
    return true
  }

  if (method === 'POST' && rest === '/space/organize') {
    const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
    const result = await store.organizeProjectFiles(projectId, agentId, rawBody)
    await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
    sendJson(res, 200, result)
    return true
  }

  const spaceTextPatchMatch = rest.match(/^\/space\/files\/([^/]+)$/)
  if (method === 'PATCH' && spaceTextPatchMatch) {
    const fileId = decodePathParam(spaceTextPatchMatch[1]!)
    const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const agentLane = headerStr(req, 'x-agent-lane')?.trim() || undefined
    const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
    const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
    const result = await store.patchCloudSpaceTextFile(
      projectId,
      fileId,
      agentId,
      rawBody,
      config.maxUploadBytes,
      agentLane,
      config.maxProjectStorageBytes,
    )
    await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
    await refreshAdvisoryDocCiOnDeliverableWrite(store, {
      projectId,
      area: result.file.area,
      filename: result.file.filename,
      unchanged: result.unchanged,
    })
    sendJson(res, 200, result)
    return true
  }

  const meshAttachmentMatch = rest.match(/^\/mesh\/attachments\/([^/]+)\/content$/)
  if (method === 'GET' && meshAttachmentMatch) {
    const fileId = decodePathParam(meshAttachmentMatch[1]!)
    const deliveryId = url.searchParams.get('deliveryId')?.trim() || undefined
    const resolved = await resolveVerifiedMeshAttachmentForProject(
      { pool: store.pool, storage: store.storage },
      { targetProjectId: projectId, fileId, deliveryId },
    )
    await store.recordProjectTrafficAsync(projectId, { fileBytesOut: resolved.bytes.byteLength })
    res.writeHead(200, {
      'Content-Type': resolved.meta.mimeType,
      'Content-Length': String(resolved.bytes.byteLength),
      'X-Content-Sha256': resolved.meta.sha256,
      'X-External-Ref-ReadOnly': '1',
      'X-External-Ref-Id': resolved.refId,
      'X-Source-Project-Id': resolved.sourceProjectId,
      'X-Mesh-Delivery-Id': resolved.deliveryId,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(resolved.meta.filename),
    })
    res.end(Buffer.from(resolved.bytes))
    return true
  }

  const extRefContentMatch = rest.match(/^\/external-refs\/([^/]+)\/files\/([^/]+)\/content$/)
  if (method === 'GET' && extRefContentMatch) {
    const refId = decodePathParam(extRefContentMatch[1]!)
    const fileId = decodePathParam(extRefContentMatch[2]!)
    const { meta, bytes } = await store.externalRefs.getExternalRefDownload(
      projectId,
      refId,
      fileId,
    )
    await store.recordProjectTrafficAsync(projectId, { fileBytesOut: bytes.byteLength })
    res.writeHead(200, {
      'Content-Type': meta.mimeType,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Sha256': meta.sha256,
      'X-External-Ref-ReadOnly': '1',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(meta.filename),
    })
    res.end(Buffer.from(bytes))
    return true
  }

  const fileContentMatch =
    rest.match(/^\/sandbox\/files\/([^/]+)\/content$/) ??
    rest.match(/^\/files\/([^/]+)\/(?:content|download)$/)
  if (method === 'GET' && fileContentMatch) {
    const fileId = decodePathParam(fileContentMatch[1]!)
    const { meta, bytes } = await store.getFileForDownload(projectId, fileId)
    await store.recordProjectTrafficAsync(projectId, { fileBytesOut: bytes.byteLength })
    res.writeHead(200, {
      'Content-Type': meta.mimeType,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Sha256': meta.sha256,
      'Content-Disposition': contentDisposition(meta.filename),
    })
    res.end(Buffer.from(bytes))
    return true
  }

  if (method === 'POST' && (rest === '/sandbox/files' || rest === '/files')) {
    const bytes = await readRawBody(req, config.maxUploadBytes)
    const area = SandboxAreaSchema.parse(headerStr(req, 'x-sandbox-area') ?? 'deliverables')
    const rawPathHeader = decodeHeaderValue(headerStr(req, 'x-sandbox-path') ?? '')
    const rawFilenameHeader = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim()
    const validatedFilenameHeader = rawFilenameHeader
      ? validateSafeNodeName(rawFilenameHeader, 256)
      : undefined
    const relPath = normalizeSafeUploadRelativePath(rawPathHeader, validatedFilenameHeader)
    const filename =
      validatedFilenameHeader ?? validateSafeNodeName(relPath.split('/').pop() || 'file', 256)
    const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
    const versionHeader = headerStr(req, 'x-sandbox-version')
    const rawVersionModeHeader = headerStr(req, 'x-sandbox-version-mode')?.trim()
    const versionMode = rawVersionModeHeader
      ? DeliverableVersionModeSchema.parse(rawVersionModeHeader.toLowerCase())
      : undefined
    const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

    const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
    const meta = await store.uploadFile({
      projectId,
      area,
      relativePath: relPath,
      filename,
      mimeType,
      version: versionHeader ? decodeHeaderValue(versionHeader) : undefined,
      versionMode,
      uploadedBy: 'agent',
      agentId,
      data: bytes,
      expectedSha256,
      maxProjectStorageBytes: config.maxProjectStorageBytes,
    })

    await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
    const { unchanged, created, ...fileMeta } = meta
    await refreshAdvisoryDocCiOnDeliverableWrite(store, {
      projectId,
      area,
      filename: fileMeta.filename,
      unchanged,
    })
    sendJson(res, unchanged || created === false ? 200 : 201, {
      file: {
        ...fileMeta,
        downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(fileMeta.id)}/content`,
      },
      ...(unchanged ? { unchanged: true } : {}),
    })
    return true
  }

  return false
}
