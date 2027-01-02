import type { IncomingMessage, ServerResponse } from 'node:http'
import { enrichProjectsForList } from '../domains/personal-space/index.ts'
import { getProjectSpaceHygiene } from '../domains/spaces/space-hygiene-service.ts'
import { HttpError } from '../errors.ts'
import {
  createUserMemoryReadOnlyError,
  isSpaceFileUserMemory,
  isUserMemoryPath,
} from '../domains/personal-space/preferences-service.ts'
import {
  decodePathParam,
  readJsonBody,
  readSpaceUploadPayload,
  sendJson,
  serveByteStreamWithRange,
  serveDocxExportResponse,
  serveOfficePreviewPdfResponse,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

export async function tryRouteAdminSpaces(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, auth } = ctx
    if (method === 'POST' && pathname === '/api/container/v1/spaces/studio/files') {
      if (!auth.isAdminOrBridgeRequest(req)) {
        if (auth.resolveBridgeAuth(req)?.kind === 'project_lease') {
          throw new HttpError(
            403,
            'bridge_daemon_token_required',
            'Project-scoped lease token cannot modify studio shared space',
          )
        }
        const customer = await auth.resolveCustomerIdentity(req)
        if (customer) {
          throw new HttpError(403, 'forbidden', 'Studio shared space is read-only for customers')
        }
        throw new HttpError(401, 'unauthorized', 'Admin or Bridge token required')
      }
      const uploaded = await readSpaceUploadPayload(req, config.maxUploadBytes)
      const file = await store.uploadSpaceFile({
        scope: 'shared_studio',
        ownerSubject: null,
        relativePath: uploaded.relativePath,
        filename: uploaded.filename,
        mimeType: uploaded.mimeType,
        uploadedBy: auth.isBridgeRequest(req) ? 'agent' : 'admin',
        description: uploaded.description,
        tags: uploaded.tags,
        data: uploaded.data,
        expectedSha256: uploaded.expectedSha256,
        maxFileBytes: config.maxUploadBytes,
      })
      sendJson(res, 201, { file })
      return true
    }

    const studioSpaceDeleteMatch = pathname.match(/^\/api\/container\/v1\/spaces\/studio\/files\/([^/]+)$/)
    if (method === 'DELETE' && studioSpaceDeleteMatch) {
      if (!auth.isAdminOrBridgeRequest(req)) {
        if (auth.resolveBridgeAuth(req)?.kind === 'project_lease') {
          throw new HttpError(
            403,
            'bridge_daemon_token_required',
            'Project-scoped lease token cannot delete studio shared space files',
          )
        }
        const customer = await auth.resolveCustomerIdentity(req)
        if (customer) {
          throw new HttpError(403, 'forbidden', 'Studio shared space is read-only for customers')
        }
        throw new HttpError(401, 'unauthorized', 'Admin or Bridge token required')
      }
      const fileId = decodePathParam(studioSpaceDeleteMatch[1]!)
      const result = await store.deleteStudioSpaceFile(fileId)
      sendJson(res, 200, result)
      return true
    }

    // Credit top-up: gated behind admin/bridge auth by default; customer self-topup only when
  return false
}

export async function tryRouteCustomerSpacesAndVault(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store } = ctx
  const { subject } = customer
    if (method === 'GET' && pathname === '/api/container/v1/vault/profiles') {
      sendJson(res, 200, { profiles: await store.listVaultProfiles(subject) })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/vault/profiles') {
      const profile = await store.createVaultProfile(subject, await readJsonBody(req))
      sendJson(res, 201, { profile })
      return true
    }

    if (method === 'GET' && pathname === '/api/container/v1/vault/items') {
      const profileId = url.searchParams.get('profileId') ?? undefined
      sendJson(res, 200, { items: await store.listVaultItems(subject, profileId) })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/vault/items') {
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const profileId =
        typeof rawBody.profileId === 'string' && rawBody.profileId.trim()
          ? rawBody.profileId.trim()
          : undefined
      const item = await store.createVaultItem(subject, profileId, rawBody)
      sendJson(res, 201, { item })
      return true
    }

    const vaultProfileMatch = pathname.match(/^\/api\/container\/v1\/vault\/profiles\/([^/]+)(\/items)?$/)
    if (vaultProfileMatch) {
      const profileId = decodePathParam(vaultProfileMatch[1]!)
      const isItems = vaultProfileMatch[2] === '/items'
      if (method === 'GET' && !isItems) {
        sendJson(res, 200, await store.getVaultProfileWithItems(subject, profileId))
        return true
      }
      if (method === 'POST' && isItems) {
        const item = await store.createVaultItem(subject, profileId, await readJsonBody(req))
        sendJson(res, 201, { item })
        return true
      }
    }

    // ---- Unified AgentTeam-Style Workspace File Space Tree ------------------------------------------------

    if (method === 'GET' && pathname === '/api/container/v1/workspace/tree') {
      const includeArchived =
        url.searchParams.get('includeArchived') === '1' ||
        url.searchParams.get('includeArchived') === 'true'
      const tree = await store.getUnifiedWorkspaceTree(customer.access, { includeArchived })
      sendJson(res, 200, tree)
      return true
    }

    // ---- Pinned Main Assistant (`kind='main'`) Idempotent Ensure -----------------------------------------

    if ((method === 'POST' || method === 'GET') && pathname === '/api/container/v1/spaces/main') {
      const result = await store.ensureMainAssistant(customer.access, customer.identity.name)
      const enriched = (await enrichProjectsForList(store, [result.project], customer.access))[0] ?? result.project
      sendJson(res, 200, {
        project: enriched,
        created: result.created,
      })
      return true
    }

    // ---- Customer Dual-Layer Shared Spaces Routes ---------------------------------------------------------

    if (method === 'GET' && pathname === '/api/container/v1/spaces/shared') {
      const snapshot = await store.listSharedSpaces(subject)
      sendJson(res, 200, snapshot)
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/spaces/shared/files') {
      const uploaded = await readSpaceUploadPayload(req, config.maxUploadBytes)
      if (
        ctx.auth.isBridgeRequest(req) &&
        (isUserMemoryPath(uploaded.relativePath) || isUserMemoryPath(uploaded.filename))
      ) {
        throw createUserMemoryReadOnlyError()
      }
      const file = await store.uploadSpaceFile({
        scope: 'shared_customer',
        ownerSubject: subject,
        relativePath: uploaded.relativePath,
        filename: uploaded.filename,
        mimeType: uploaded.mimeType,
        uploadedBy: ctx.auth.isBridgeRequest(req) ? 'agent' : 'customer',
        description: uploaded.description,
        tags: uploaded.tags,
        data: uploaded.data,
        expectedSha256: uploaded.expectedSha256,
        maxFileBytes: config.maxUploadBytes,
      })
      sendJson(res, 201, { file })
      return true
    }

    const projectHygieneMatch = pathname.match(
      /^\/api\/(?:container\/v1\/)?projects\/([^/]+)\/space\/hygiene$/,
    )
    if (method === 'GET' && projectHygieneMatch) {
      const projectId = decodePathParam(projectHygieneMatch[1]!)
      const hygiene = await getProjectSpaceHygiene(store, projectId, customer.access)
      sendJson(res, 200, hygiene)
      return true
    }

    const projectPreviewPdfMatch = pathname.match(
      /^\/api\/container\/v1\/projects\/([^/]+)\/files\/([^/]+)\/preview-pdf$/,
    )
    if ((method === 'GET' || method === 'HEAD') && projectPreviewPdfMatch) {
      const projectId = decodePathParam(projectPreviewPdfMatch[1]!)
      const fileId = decodePathParam(projectPreviewPdfMatch[2]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId, customer.access)
      await serveOfficePreviewPdfResponse(
        res,
        method,
        config,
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

    const sharedContentMatch = pathname.match(/^\/api\/container\/v1\/spaces\/shared\/files\/([^/]+)\/content$/)
    if ((method === 'GET' || method === 'HEAD') && sharedContentMatch) {
      const fileId = decodePathParam(sharedContentMatch[1]!)
      const { meta, bytes } = await store.getSpaceFileForCustomer(subject, fileId)
      serveByteStreamWithRange(req, res, method, url, {
        filename: meta.filename,
        mimeType: meta.mimeType,
        sha256: meta.sha256,
      }, bytes)
      return true
    }

    const sharedPreviewPdfMatch = pathname.match(
      /^\/api\/container\/v1\/spaces\/shared\/files\/([^/]+)\/preview-pdf$/,
    )
    if ((method === 'GET' || method === 'HEAD') && sharedPreviewPdfMatch) {
      const fileId = decodePathParam(sharedPreviewPdfMatch[1]!)
      const { meta, bytes } = await store.getSpaceFileForCustomer(subject, fileId)
      await serveOfficePreviewPdfResponse(
        res,
        method,
        config,
        {
          filename: meta.filename,
          mimeType: meta.mimeType,
          sha256: meta.sha256,
        },
        bytes,
      )
      return true
    }

    const sharedExportMatch = pathname.match(/^\/api\/container\/v1\/spaces\/shared\/files\/([^/]+)\/export$/)
    if ((method === 'GET' || method === 'HEAD') && sharedExportMatch) {
      const fileId = decodePathParam(sharedExportMatch[1]!)
      const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
      if (format !== 'docx') {
        throw new HttpError(400, 'invalid_export_format', `Unsupported export format: ${format}`)
      }
      const { meta, bytes } = await store.getSpaceFileForCustomer(subject, fileId)
      await serveDocxExportResponse(res, method, {
        filename: meta.filename,
        mimeType: meta.mimeType,
        sha256: meta.sha256,
      }, bytes)
      return true
    }

    const sharedDeleteMatch = pathname.match(/^\/api\/container\/v1\/spaces\/shared\/files\/([^/]+)$/)
    if (method === 'DELETE' && sharedDeleteMatch) {
      const fileId = decodePathParam(sharedDeleteMatch[1]!)
      if (ctx.auth.isBridgeRequest(req) && (await isSpaceFileUserMemory(store.pool, fileId))) {
        throw createUserMemoryReadOnlyError()
      }
      const result = await store.deleteSpaceFileAsCustomer(subject, fileId)
      sendJson(res, 200, result)
      return true
    }
  return false
}
