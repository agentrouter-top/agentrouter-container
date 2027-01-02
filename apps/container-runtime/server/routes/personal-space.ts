// HTTP route handlers for Personal Material Space (`/api/personal-space/*` & `/api/container/v1/personal-space/*`),
// Bridge-or-Customer `PUT /.../projects/:id/readme`, and top-level `/api/projects*` aliases.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAuthorizedOperator } from '../auth.ts'
import {
  MAX_PREFERENCES_BYTES,
  deletePersonalSpaceFile,
  enrichProjectsForList,
  getOwnerPreferences,
  getPersonalSpaceFileContent,
  getPersonalizationView,
  listPersonalSpaceFiles,
  putGlobalPersonalization,
  putOwnerPreferences,
  uploadPersonalSpaceItems,
  writeProjectReadme,
  createUserMemoryReadOnlyError,
  type PersonalSpaceUploadItemInput,
} from '../domains/personal-space/index.ts'
import { HttpError } from '../errors.ts'
import {
  computeIsGuest,
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  parseTagsValue,
  readJsonBody,
  readRawBody,
  sendJson,
  serveByteStreamWithRange,
  serveOfficePreviewPdfResponse,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'
import { tryRouteCustomerProjects } from './projects.ts'
import { tryRoutePublicShares } from './shares.ts'

async function resolveCustomerIdentityForRoute(
  ctx: RouteContext,
  req: IncomingMessage,
): Promise<CustomerRouteIdentity> {
  const { auth, config, store } = ctx
  const identity = await auth.requireCustomerIdentity(req)
  const subject = identity.subject
  const isGuest = await computeIsGuest(ctx, identity)
  const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects, {
    workspaceAccess: store.getWorkspaceAccess(),
    authMode: auth.authMode,
  })
  const isExplicitOperator = Boolean(
    !isGuest && !subject.startsWith('gst_') && config.operatorSubjects.includes(subject),
  )
  return {
    identity,
    subject,
    isGuest,
    isOperator,
    isExplicitOperator,
    access: { subject, isOperator, isGuest, isExplicitOperator },
  }
}

function extractRelativePathList(form: FormData, fileCount: number): string[] {
  const candidateKeys = ['relativePaths', 'paths', 'relativePath', 'path'] as const
  for (const key of candidateKeys) {
    const rawEntries = form
      .getAll(key)
      .filter((v): v is string => typeof v === 'string')
      .map((s) => s.trim())
    if (rawEntries.length === 0) continue

    if (rawEntries.length === 1 && rawEntries[0]!.startsWith('[')) {
      try {
        const parsed = JSON.parse(rawEntries[0]!)
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v ?? '').trim())
        }
      } catch {
        // treat as literal path string
      }
    }
    if (rawEntries.length === fileCount || fileCount === 1) {
      return rawEntries
    }
    return rawEntries
  }
  return []
}

async function parsePersonalSpaceUploadRequest(
  req: IncomingMessage,
  maxFileBytes: number,
): Promise<PersonalSpaceUploadItemInput[]> {
  const contentType = headerStr(req, 'content-type') ?? ''
  const isMultipart = contentType.toLowerCase().startsWith('multipart/form-data')

  if (isMultipart) {
    // Allow multi-file batches while enforcing `maxFileBytes` strictly per individual file
    const aggregateLimit = Math.min(
      Math.max(maxFileBytes * 20 + 512 * 1024, 64 * 1024 * 1024),
      512 * 1024 * 1024,
    )
    const rawBody = await readRawBody(req, aggregateLimit)
    let form: FormData
    try {
      form = await new Response(Buffer.from(rawBody), {
        headers: { 'content-type': contentType },
      }).formData()
    } catch {
      throw new HttpError(400, 'invalid_multipart', 'Failed to parse multipart/form-data upload')
    }

    const fileEntries: File[] = []
    for (const key of ['files', 'file'] as const) {
      for (const entry of form.getAll(key)) {
        if (entry && typeof entry !== 'string') {
          fileEntries.push(entry)
        }
      }
    }
    if (fileEntries.length === 0) {
      throw new HttpError(
        400,
        'missing_file',
        'Multipart upload requires at least one "file" or "files" part',
      )
    }

    const relPaths = extractRelativePathList(form, fileEntries.length)
    const explicitFilename =
      fileEntries.length === 1 && typeof form.get('filename') === 'string'
        ? String(form.get('filename')).trim()
        : ''
    const descField =
      typeof form.get('description') === 'string' ? String(form.get('description')).trim() : ''
    const tagsField =
      typeof form.get('tags') === 'string' ? String(form.get('tags')).trim() : ''
    const shaFields = form
      .getAll('sha256')
      .filter((v): v is string => typeof v === 'string')
      .map((s) => s.trim())
    const mimeField =
      fileEntries.length === 1 && typeof form.get('mimeType') === 'string'
        ? String(form.get('mimeType')).trim()
        : ''

    const items: PersonalSpaceUploadItemInput[] = []
    for (let i = 0; i < fileEntries.length; i += 1) {
      const entry = fileEntries[i]!
      const arrayBuf = await entry.arrayBuffer()
      const data = new Uint8Array(arrayBuf)
      const entryName = typeof entry.name === 'string' ? entry.name.trim() : ''
      const relPath = relPaths[i] || explicitFilename || entryName || `file-${i + 1}.bin`
      const mimeType = mimeField || entry.type || 'application/octet-stream'
      const expectedSha256 =
        shaFields[i] ||
        (fileEntries.length === 1
          ? headerStr(req, 'x-space-sha256') || headerStr(req, 'x-sandbox-sha256')
          : undefined)

      items.push({
        relativePath: relPath,
        ...(explicitFilename ? { filename: explicitFilename } : {}),
        mimeType,
        description: descField || undefined,
        tags: parseTagsValue(tagsField),
        expectedSha256: expectedSha256 || undefined,
        data,
      })
    }

    return items
  }

  // Raw binary single-file upload
  const data = await readRawBody(req, maxFileBytes)
  const rawPath = decodeHeaderValue(
    headerStr(req, 'x-space-path') ?? headerStr(req, 'x-sandbox-path') ?? '',
  ).trim()
  const rawFilename = decodeHeaderValue(
    headerStr(req, 'x-space-filename') ?? headerStr(req, 'x-sandbox-filename') ?? '',
  ).trim()
  const filename =
    rawFilename || (rawPath ? rawPath.split('/').pop() ?? '' : '') || 'personal-file.bin'
  const relativePath = rawPath || filename
  const mimeType =
    headerStr(req, 'x-space-mime-type') ??
    headerStr(req, 'x-sandbox-mime-type') ??
    (contentType && !contentType.toLowerCase().startsWith('application/octet-stream')
      ? contentType
      : 'application/octet-stream')
  const description =
    decodeHeaderValue(headerStr(req, 'x-space-description') ?? '').trim() || undefined
  const tags = parseTagsValue(decodeHeaderValue(headerStr(req, 'x-space-tags') ?? ''))
  const expectedSha256 =
    headerStr(req, 'x-space-sha256') ?? headerStr(req, 'x-sandbox-sha256')

  return [
    {
      relativePath,
      filename,
      mimeType,
      description,
      tags,
      expectedSha256,
      data,
    },
  ]
}

function matchPersonalSpaceSubpath(pathname: string): string | null {
  if (pathname === '/api/personal-space' || pathname.startsWith('/api/personal-space/')) {
    return pathname.slice('/api/personal-space'.length)
  }
  if (
    pathname === '/api/container/v1/personal-space' ||
    pathname.startsWith('/api/container/v1/personal-space/')
  ) {
    return pathname.slice('/api/container/v1/personal-space'.length)
  }
  return null
}

/**
 * Handles:
 * 1. `/api/personal-space/*` and `/api/container/v1/personal-space/*`
 * 2. Bridge-authenticated `PUT /api/projects/:id/readme` and `PUT /api/container/v1/projects/:id/readme`
 * 3. Top-level `/api/projects` and `/api/projects/*` aliases delegating to `tryRouteCustomerProjects`
 */
export async function tryRoutePersonalSpaceAndAliases(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, auth } = ctx

  // 0. Public read-only share routes (`/api/shares/:token*` & `/api/container/v1/shares/:token*`, NO customer auth required)
  if (await tryRoutePublicShares(ctx, method, pathname, url, req, res)) {
    return true
  }

  // 1. Personal Material Space (both top-level `/api/personal-space/*` & canonical `/api/container/v1/personal-space/*`)
  const psSubpath = matchPersonalSpaceSubpath(pathname)
  if (psSubpath !== null) {
    // Hard write-gate: Bridge / Agent tokens have ZERO write/overwrite/delete permission on Personal Space / USER_MEMORY.
    if (
      auth.isBridgeRequest(req) &&
      ((method === 'PUT' && (psSubpath === '/preferences' || psSubpath === '/personalization')) ||
        (method === 'POST' && psSubpath === '/upload') ||
        (method === 'DELETE' && /^\/files\/[^/]+$/.test(psSubpath)))
    ) {
      throw createUserMemoryReadOnlyError()
    }

    const customer = await resolveCustomerIdentityForRoute(ctx, req)

    if (method === 'GET' && psSubpath === '/personalization') {
      const projectIdParam = url.searchParams.get('projectId')?.trim() || undefined
      const view = await getPersonalizationView(
        store,
        customer.subject,
        projectIdParam ? { projectId: projectIdParam, expectedAccess: customer.access } : undefined,
      )
      sendJson(res, 200, view)
      return true
    }

    if (method === 'PUT' && psSubpath === '/personalization') {
      const rawBody = await readJsonBody(req, MAX_PREFERENCES_BYTES + 64 * 1024)
      const view = await putGlobalPersonalization(store, customer.subject, rawBody, {
        actorRole: 'customer',
      })
      sendJson(res, 200, view)
      return true
    }

    if (method === 'GET' && psSubpath === '/preferences') {
      const prefs = await getOwnerPreferences(store, customer.subject)
      sendJson(res, 200, prefs)
      return true
    }

    if (method === 'PUT' && psSubpath === '/preferences') {
      const rawBody = await readJsonBody(req, MAX_PREFERENCES_BYTES + 64 * 1024)
      const prefs = await putOwnerPreferences(store, customer.subject, rawBody, {
        actorRole: 'customer',
      })
      sendJson(res, 200, prefs)
      return true
    }

    if (method === 'GET' && psSubpath === '/files') {
      const listing = await listPersonalSpaceFiles(store, customer.subject)
      sendJson(res, 200, listing)
      return true
    }

    if (method === 'POST' && psSubpath === '/upload') {
      const items = await parsePersonalSpaceUploadRequest(req, config.maxUploadBytes)
      const result = await uploadPersonalSpaceItems(store, customer.subject, items, {
        maxFileBytes: config.maxUploadBytes,
        uploadedBy: 'customer',
      })
      sendJson(res, 201, result)
      return true
    }

    const contentMatch = psSubpath.match(/^\/files\/([^/]+)\/content$/)
    if ((method === 'GET' || method === 'HEAD') && contentMatch) {
      const fileId = decodePathParam(contentMatch[1]!)
      const { meta, bytes } = await getPersonalSpaceFileContent(store, customer.subject, fileId)

      // Default to inline preview unless `?download=1` is explicitly requested
      const effectiveUrl = new URL(url.toString())
      if (effectiveUrl.searchParams.get('download') !== '1') {
        effectiveUrl.searchParams.set('inline', '1')
      }
      await serveByteStreamWithRange(
        req,
        res,
        method,
        effectiveUrl,
        {
          filename: meta.filename,
          mimeType: meta.mimeType,
          sha256: meta.sha256,
        },
        bytes,
      )
      return true
    }

    const previewPdfMatch = psSubpath.match(/^\/files\/([^/]+)\/preview-pdf$/)
    if ((method === 'GET' || method === 'HEAD') && previewPdfMatch) {
      const fileId = decodePathParam(previewPdfMatch[1]!)
      const { meta, bytes } = await getPersonalSpaceFileContent(store, customer.subject, fileId)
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

    const deleteMatch = psSubpath.match(/^\/files\/([^/]+)$/)
    if (method === 'DELETE' && deleteMatch) {
      const fileId = decodePathParam(deleteMatch[1]!)
      const result = await deletePersonalSpaceFile(store, customer.subject, fileId)
      sendJson(res, 200, result)
      return true
    }

    throw new HttpError(404, 'not_found', `Route not found: ${method} ${pathname}`)
  }

  // 2. Bridge-authenticated `PUT` for Engineering Repo `README.md` (both `/api/projects/:id/readme` & `/api/container/v1/projects/:id/readme`)
  const readmePutMatch =
    method === 'PUT'
      ? (pathname.match(/^\/api\/projects\/([^/]+)\/readme$/) ??
        pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/readme$/))
      : null
  const bridgeAuthForReadme = readmePutMatch ? auth.resolveBridgeAuth(req) : null
  if (readmePutMatch && bridgeAuthForReadme) {
    const projectId = decodePathParam(readmePutMatch[1]!)
    const scopedProjectId = auth.resolveScopedProjectId(bridgeAuthForReadme, req, 'project README')
    auth.assertBridgeProjectScope(bridgeAuthForReadme, projectId, 'project README')
    if (!scopedProjectId || scopedProjectId !== projectId) {
      throw new HttpError(
        403,
        'bridge_project_scope_mismatch',
        scopedProjectId
          ? `Bridge caller scoped to ${scopedProjectId} cannot update README for project ${projectId}`
          : `Bridge caller must provide X-Bridge-Project-Id matching ${projectId} to update README`,
      )
    }
    if (
      bridgeAuthForReadme.kind === 'project_lease' &&
      typeof store?.assertLeaseEpochForMutation === 'function'
    ) {
      await store.assertLeaseEpochForMutation(projectId, bridgeAuthForReadme.leaseEpoch)
    }
    const rawBody = await readJsonBody(req, Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 4 * 1024 * 1024)))
    const result = await writeProjectReadme(store, {
      projectId,
      rawBody,
      createdBy: 'agent',
    })
    sendJson(res, 200, result)
    return true
  }

  // 2b. Top-level `/api/spaces/main` alias -> canonical idempotent Main Assistant ensure
  if ((method === 'POST' || method === 'GET') && pathname === '/api/spaces/main') {
    const customer = await resolveCustomerIdentityForRoute(ctx, req)
    const result = await store.ensureMainAssistant(customer.access, customer.identity.name)
    const enriched =
      (await enrichProjectsForList(store, [result.project], customer.access))[0] ?? result.project
    sendJson(res, 200, { project: enriched, created: result.created })
    return true
  }

  // 3. Top-level `/api/projects` & `/api/projects/*` aliases -> canonical `tryRouteCustomerProjects`
  if (pathname === '/api/projects' || pathname.startsWith('/api/projects/')) {
    const customer = await resolveCustomerIdentityForRoute(ctx, req)
    const projectPreviewAliasMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/files\/([^/]+)\/preview-pdf$/,
    )
    if ((method === 'GET' || method === 'HEAD') && projectPreviewAliasMatch) {
      const projectId = decodePathParam(projectPreviewAliasMatch[1]!)
      const fileId = decodePathParam(projectPreviewAliasMatch[2]!)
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
    const canonicalPath = `/api/container/v1${pathname.slice('/api'.length)}`
    const handled = await tryRouteCustomerProjects(
      ctx,
      customer,
      method,
      canonicalPath,
      url,
      req,
      res,
      { isV5AliasRoute: true },
    )
    if (handled) return true
    throw new HttpError(404, 'not_found', `Route not found: ${method} ${pathname}`)
  }

  return false
}
