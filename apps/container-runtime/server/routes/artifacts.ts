// HTTP Routes for the Multi-App Artifact Substrate (`制品底座`):
// 1. Authenticated Customer Routes (`tryRouteProjectArtifacts`):
//    GET/PATCH /api(/container/v1)/projects/:id/artifacts*, /pack.zip, /html-preview, /shares*
// 2. Agent Bridge Routes (`tryRouteBridgeArtifacts`):
//    POST /api/bridge/v1/projects/:id/artifacts/upsert, GET /artifacts, POST /artifacts/:aid/archive
// 3. Public Read-Only Share Routes (`tryRoutePublicArtifactShares`, NO customer auth):
//    GET /api/public/v1/shares/:token, POST /unlock, GET /pack.zip, /content, /preview-pdf, /html-preview
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseCookies } from '../auth.ts'
import { artifactShareAccessCookieName } from '../domains/artifacts/artifact-shares-repo.ts'
import {
  isActiveOrScriptableDownload,
  prepareHtmlSandboxDocument,
} from '../domains/artifacts/html-sandbox.ts'
import { streamZipPackToHttpResponse } from '../domains/artifacts/zip-pack.ts'
import { convertOfficeFileToPdf } from '../domains/preview/office-preview-service.ts'
import { HttpError } from '../errors.ts'
import {
  contentDispositionInline,
  decodePathParam,
  headerStr,
  readJsonBody,
  readJsonBodyWithBytes,
  resolveClientIp,
  sendJson,
  serveByteStreamWithRange,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const PUBLIC_SHARE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
})

function applyPublicShareSecurityHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(PUBLIC_SHARE_SECURITY_HEADERS)) {
    res.setHeader(k, v)
  }
}

function parseBooleanQuery(raw: string | null): boolean | undefined {
  if (raw === null || raw === '') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === '1' || lower === 'true' || lower === 'yes') return true
  if (lower === '0' || lower === 'false' || lower === 'no') return false
  return undefined
}

function parseArtifactListQuery(url: URL): Record<string, unknown> {
  const query: Record<string, unknown> = {}
  const kind = url.searchParams.get('kind')?.trim()
  const status = url.searchParams.get('status')?.trim()
  const includeStale = parseBooleanQuery(url.searchParams.get('includeStale'))
  if (kind) query.kind = kind
  if (status) query.status = status
  if (includeStale !== undefined) query.includeStale = includeStale
  return query
}

function parsePositiveIntParam(raw: string | null): number | null {
  if (!raw || !raw.trim()) return null
  const n = Number(raw.trim())
  if (!Number.isInteger(n) || n <= 0) {
    throw new HttpError(400, 'invalid_query', `Invalid versionNum: "${raw}"`)
  }
  return n
}

async function extractArtifactShareAccessToken(
  ctx: RouteContext,
  req: IncomingMessage,
  url: URL,
  rawToken: string,
): Promise<string | null> {
  const headerToken = headerStr(req, 'x-share-access-token')?.trim()
  if (headerToken) return headerToken

  const authHeader = headerStr(req, 'authorization')?.trim()
  if (authHeader) {
    const m = authHeader.match(/^Bearer\s+(.+)$/i)
    if (m?.[1]?.trim()) return m[1].trim()
  }

  const queryToken = url.searchParams.get('accessToken')?.trim()
  if (queryToken) return queryToken

  const cookies = parseCookies(req.headers.cookie)
  const shareId = await ctx.store.artifactShares.lookupShareIdByRawTokenForCookie(rawToken)
  if (shareId) {
    const cookieVal = cookies[artifactShareAccessCookieName(shareId)]
    if (cookieVal) return cookieVal
  }
  return null
}

// ---- 1. Authenticated Customer Routes (`/api(/container/v1)/projects/:id/artifacts*`) --------------------

export async function tryRouteProjectArtifacts(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const isArtifactsRoute = rest === '/artifacts' || rest.startsWith('/artifacts/')
  const isShareCommentsRoute = rest === '/share-comments' || rest.startsWith('/share-comments/')
  if (!isArtifactsRoute && !isShareCommentsRoute) {
    return false
  }
  const { store } = ctx
  const { access } = customer

  if (isShareCommentsRoute) {
    if (method === 'GET' && rest === '/share-comments') {
      const result = await store.artifactShares.listProjectShareComments(projectId, access, {
        status: url.searchParams.get('status'),
        shareId: url.searchParams.get('shareId'),
      })
      sendJson(res, 200, result)
      return true
    }
    if (method === 'PATCH' && rest === '/share-comments/settings') {
      const rawBody = await readJsonBody(req, 16 * 1024)
      const result = await store.artifactShares.updateProjectShareCommentSettings(
        projectId,
        access,
        rawBody,
      )
      sendJson(res, 200, result)
      return true
    }
    const commentIdMatch = rest.match(/^\/share-comments\/([^/]+)$/)
    if (method === 'PATCH' && commentIdMatch) {
      const commentId = decodePathParam(commentIdMatch[1]!)
      const rawBody = await readJsonBody(req, 16 * 1024)
      const result = await store.artifactShares.updateProjectShareCommentStatus(
        projectId,
        commentId,
        access,
        rawBody,
      )
      sendJson(res, 200, result)
      return true
    }
    return false
  }

  if (method === 'GET' && rest === '/artifacts') {
    const result = await store.artifacts.listArtifacts(
      projectId,
      parseArtifactListQuery(url),
      access,
    )
    sendJson(res, 200, result)
    return true
  }

  if (method === 'POST' && rest === '/artifacts') {
    const rawBody = await readJsonBody(req)
    const result = await store.artifacts.upsertArtifact(projectId, rawBody, {
      createdBy: 'customer',
      expectedAccess: access,
    })
    sendJson(res, result.created ? 201 : 200, result)
    return true
  }

  if ((method === 'GET' || method === 'HEAD') && rest === '/artifacts/pack.zip') {
    const kind = url.searchParams.get('kind')
    const pack = await store.artifacts.resolvePackEntriesForCustomer(projectId, kind, access)
    await streamZipPackToHttpResponse({
      res,
      method,
      downloadFilename: pack.downloadFilename,
      entries: pack.entries,
      limits: pack.limits,
      onBeforeEnd: (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
    })
    return true
  }

  if (method === 'POST' && rest === '/artifacts/shares') {
    const rawBody = await readJsonBody(req)
    const created = await store.artifactShares.createShare(projectId, access, rawBody)
    sendJson(res, 201, created)
    return true
  }

  if (method === 'GET' && rest === '/artifacts/shares') {
    const query: Record<string, unknown> = {}
    const artifactId = url.searchParams.get('artifactId')?.trim()
    const scope = url.searchParams.get('scope')?.trim()
    const includeRevoked = parseBooleanQuery(url.searchParams.get('includeRevoked'))
    if (artifactId) query.artifactId = artifactId
    if (scope) query.scope = scope
    if (includeRevoked !== undefined) query.includeRevoked = includeRevoked
    const result = await store.artifactShares.listShares(projectId, access, query)
    sendJson(res, 200, result)
    return true
  }

  const shareIdMatch = rest.match(/^\/artifacts\/shares\/([^/]+)$/)
  if (shareIdMatch) {
    const shareId = decodePathParam(shareIdMatch[1]!)
    if (method === 'PATCH') {
      const rawBody = await readJsonBody(req)
      const updated = await store.artifactShares.updateShare(projectId, shareId, access, rawBody)
      sendJson(res, 200, updated)
      return true
    }
    if (method === 'DELETE') {
      const revoked = await store.artifactShares.revokeShare(projectId, shareId, access)
      sendJson(res, 200, revoked)
      return true
    }
  }

  const htmlPreviewMatch = rest.match(/^\/artifacts\/([^/]+)\/html-preview$/)
  if ((method === 'GET' || method === 'HEAD') && htmlPreviewMatch) {
    const artifactId = decodePathParam(htmlPreviewMatch[1]!)
    const versionNum = parsePositiveIntParam(url.searchParams.get('versionNum'))
    const wantBridge = url.searchParams.get('bridge') === '1'
    const { revision, config } = await store.artifacts.resolveAuthenticatedHtmlPreview(
      projectId,
      artifactId,
      access,
      { versionNum },
    )
    const prepared = prepareHtmlSandboxDocument({
      filename: revision.filename,
      bytes: revision.bytes,
      maxHtmlBytes: config.htmlSandboxPolicy.maxHtmlBytes,
      injectBridgeShim: wantBridge && config.htmlSandboxPolicy.allowSelectionBridge,
    })
    if (method !== 'HEAD' && prepared.body.byteLength > 0) {
      await store.recordProjectTrafficAsync(projectId, { fileBytesOut: prepared.body.byteLength })
    }
    res.writeHead(200, prepared.headers)
    res.end(method === 'HEAD' ? undefined : prepared.body)
    return true
  }

  const artifactIdMatch = rest.match(/^\/artifacts\/([^/]+)$/)
  if (artifactIdMatch) {
    const artifactId = decodePathParam(artifactIdMatch[1]!)
    if (method === 'PATCH') {
      const rawBody = await readJsonBody(req)
      const updated = await store.artifacts.patchArtifact(projectId, artifactId, access, rawBody)
      sendJson(res, 200, updated)
      return true
    }
    if (method === 'DELETE') {
      const rawBody = await readJsonBody(req).catch(() => ({}))
      const archived = await store.artifacts.archiveArtifact(projectId, artifactId, rawBody, {
        expectedAccess: access,
      })
      sendJson(res, 200, archived)
      return true
    }
  }

  return false
}

// ---- 2. Agent Bridge Routes (`/api/bridge/v1/projects/:id/artifacts*`) -----------------------------------

export async function tryRouteBridgeArtifacts(
  ctx: RouteContext,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (rest !== '/artifacts' && !rest.startsWith('/artifacts/')) {
    return false
  }
  const { store } = ctx

  if (method === 'POST' && rest === '/artifacts/upsert') {
    const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
    const result = await store.artifacts.upsertArtifact(projectId, rawBody, { createdBy: 'agent' })
    await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
    sendJson(res, result.created ? 201 : 200, result)
    return true
  }

  if (method === 'GET' && rest === '/artifacts') {
    const result = await store.artifacts.listArtifacts(projectId, parseArtifactListQuery(url))
    sendJson(res, 200, {
      projectId: result.projectId,
      artifacts: result.artifacts,
      counts: result.counts,
    })
    return true
  }

  const archiveMatch = rest.match(/^\/artifacts\/([^/]+)\/archive$/)
  if (method === 'POST' && archiveMatch) {
    const artifactId = decodePathParam(archiveMatch[1]!)
    const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
    const result = await store.artifacts.archiveArtifact(projectId, artifactId, rawBody)
    await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
    sendJson(res, 200, result)
    return true
  }

  return false
}

// ---- 3. Public Read-Only Artifact Share Routes (`/api/public/v1/shares/:token*`) -------------------------

async function servePublicArtifactContent(
  ctx: RouteContext,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  rawToken: string,
  artifactId: string | null,
): Promise<void> {
  const accessToken = await extractArtifactShareAccessToken(ctx, req, url, rawToken)
  const wantDownload = url.searchParams.get('download') === '1'
  const { share, revision } = await ctx.store.artifactShares.resolvePublicShareArtifactBytes(
    rawToken,
    artifactId,
    {
      accessToken,
      sessionSecret: ctx.config.sessionSecret,
      forDownload: wantDownload,
    },
  )

  const isScriptable = isActiveOrScriptableDownload(revision.filename, revision.mimeType)
  if (isScriptable && !share.allowDownload) {
    throw new HttpError(403, 'download_disabled', '该只读分享已关闭原文件下载权限')
  }

  const effectiveUrl = new URL(url.toString())
  if (isScriptable) {
    effectiveUrl.searchParams.delete('inline')
    effectiveUrl.searchParams.set('download', '1')
  } else if (effectiveUrl.searchParams.get('download') !== '1') {
    effectiveUrl.searchParams.set('inline', '1')
  }

  applyPublicShareSecurityHeaders(res)
  res.setHeader('Content-Security-Policy', 'sandbox')
  await serveByteStreamWithRange(
    req,
    res,
    method,
    effectiveUrl,
    {
      filename: revision.filename,
      mimeType: isScriptable ? 'application/octet-stream' : revision.mimeType,
      sha256: revision.sha256,
    },
    revision.bytes,
    (outBytes) =>
      outBytes > 0
        ? ctx.store.recordProjectTrafficAsync(share.projectId, { fileBytesOut: outBytes })
        : Promise.resolve(),
  )
}

async function servePublicArtifactPreviewPdf(
  ctx: RouteContext,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  rawToken: string,
  artifactId: string | null,
): Promise<void> {
  const accessToken = await extractArtifactShareAccessToken(ctx, req, url, rawToken)
  const { share, revision } = await ctx.store.artifactShares.resolvePublicShareArtifactBytes(
    rawToken,
    artifactId,
    {
      accessToken,
      sessionSecret: ctx.config.sessionSecret,
      forDownload: false,
    },
  )

  const { pdfBytes, cacheStatus, pdfFilename } = await convertOfficeFileToPdf({
    fileBytes: revision.bytes,
    filename: revision.filename,
    mimeType: revision.mimeType,
    sha256: revision.sha256,
    cacheDir: ctx.config.storageDir,
    gotenbergUrl: ctx.config.officePreviewGotenbergUrl,
    timeoutMs: ctx.config.officePreviewTimeoutMs,
    maxBytes: ctx.config.officePreviewMaxBytes,
  })
  if (method !== 'HEAD' && pdfBytes.byteLength > 0) {
    await ctx.store.recordProjectTrafficAsync(share.projectId, { fileBytesOut: pdfBytes.byteLength })
  }

  res.writeHead(200, {
    ...PUBLIC_SHARE_SECURITY_HEADERS,
    'Content-Type': 'application/pdf',
    'Content-Length': String(pdfBytes.byteLength),
    'Content-Security-Policy': 'sandbox',
    'Content-Disposition': contentDispositionInline(pdfFilename),
    'X-Preview-Cache': cacheStatus,
  })
  res.end(method === 'HEAD' ? undefined : Buffer.from(pdfBytes))
}

async function servePublicArtifactHtmlPreview(
  ctx: RouteContext,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  rawToken: string,
  artifactId: string | null,
): Promise<void> {
  const accessToken = await extractArtifactShareAccessToken(ctx, req, url, rawToken)
  const { share, revision, config } = await ctx.store.artifactShares.resolvePublicShareArtifactBytes(
    rawToken,
    artifactId,
    {
      accessToken,
      sessionSecret: ctx.config.sessionSecret,
      forDownload: false,
    },
  )
  if (!config.htmlSandboxPolicy.enabled) {
    throw new HttpError(403, 'html_sandbox_disabled', '当前应用未启用 HTML 交互稿预览')
  }

  // Public share HTML preview ALWAYS enforces `injectBridgeShim: false` (read-only!)
  const prepared = prepareHtmlSandboxDocument({
    filename: revision.filename,
    bytes: revision.bytes,
    maxHtmlBytes: config.htmlSandboxPolicy.maxHtmlBytes,
    injectBridgeShim: false,
  })
  if (method !== 'HEAD' && prepared.body.byteLength > 0) {
    await ctx.store.recordProjectTrafficAsync(share.projectId, {
      fileBytesOut: prepared.body.byteLength,
    })
  }
  res.writeHead(200, prepared.headers)
  res.end(method === 'HEAD' ? undefined : prepared.body)
}

export async function tryRoutePublicArtifactShares(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (!pathname.startsWith('/api/public/v1/shares/')) {
    return false
  }
  const subpath = pathname.slice('/api/public/v1/shares'.length)
  // Always apply mandatory anti-index, no-store, no-referrer headers (even on error responses!)
  applyPublicShareSecurityHeaders(res)

  const unlockMatch = subpath.match(/^\/([^/]+)\/unlock$/)
  if (method === 'POST' && unlockMatch) {
    const rawToken = decodePathParam(unlockMatch[1]!)
    const rawBody = await readJsonBody(req, 16 * 1024)
    const unlocked = await ctx.store.artifactShares.unlockPublicShare(rawToken, rawBody, {
      clientIp: resolveClientIp(req),
      sessionSecret: ctx.config.sessionSecret,
      cookieSecure: ctx.config.cookieSecure,
    })
    sendJson(
      res,
      200,
      {
        ok: unlocked.ok,
        unlocked: unlocked.unlocked,
        shareAccessToken: unlocked.shareAccessToken,
        expiresAt: unlocked.expiresAt,
      },
      {
        ...PUBLIC_SHARE_SECURITY_HEADERS,
        'Set-Cookie': unlocked.cookieHeader,
      },
    )
    return true
  }

  const packZipMatch = subpath.match(/^\/([^/]+)\/pack\.zip$/)
  if ((method === 'GET' || method === 'HEAD') && packZipMatch) {
    const rawToken = decodePathParam(packZipMatch[1]!)
    const accessToken = await extractArtifactShareAccessToken(ctx, req, url, rawToken)
    const pack = await ctx.store.artifactShares.resolvePublicSharePackEntries(rawToken, {
      accessToken,
      sessionSecret: ctx.config.sessionSecret,
    })
    await streamZipPackToHttpResponse({
      res,
      method,
      downloadFilename: pack.downloadFilename,
      entries: pack.entries,
      limits: pack.limits,
      extraHeaders: {
        'X-Robots-Tag': 'noindex, nofollow',
        'Referrer-Policy': 'no-referrer',
      },
      onBeforeEnd: (outBytes) =>
        ctx.store.recordProjectTrafficAsync(pack.projectId, { fileBytesOut: outBytes }),
    })
    return true
  }

  const scopedContentMatch = subpath.match(/^\/([^/]+)\/artifacts\/([^/]+)\/content$/)
  if ((method === 'GET' || method === 'HEAD') && scopedContentMatch) {
    await servePublicArtifactContent(
      ctx,
      method,
      url,
      req,
      res,
      decodePathParam(scopedContentMatch[1]!),
      decodePathParam(scopedContentMatch[2]!),
    )
    return true
  }

  const shortContentMatch = subpath.match(/^\/([^/]+)\/content$/)
  if ((method === 'GET' || method === 'HEAD') && shortContentMatch) {
    await servePublicArtifactContent(
      ctx,
      method,
      url,
      req,
      res,
      decodePathParam(shortContentMatch[1]!),
      null,
    )
    return true
  }

  const scopedPdfMatch = subpath.match(/^\/([^/]+)\/artifacts\/([^/]+)\/preview-pdf$/)
  if ((method === 'GET' || method === 'HEAD') && scopedPdfMatch) {
    await servePublicArtifactPreviewPdf(
      ctx,
      method,
      url,
      req,
      res,
      decodePathParam(scopedPdfMatch[1]!),
      decodePathParam(scopedPdfMatch[2]!),
    )
    return true
  }

  const shortPdfMatch = subpath.match(/^\/([^/]+)\/preview-pdf$/)
  if ((method === 'GET' || method === 'HEAD') && shortPdfMatch) {
    await servePublicArtifactPreviewPdf(
      ctx,
      method,
      url,
      req,
      res,
      decodePathParam(shortPdfMatch[1]!),
      null,
    )
    return true
  }

  const scopedHtmlMatch = subpath.match(/^\/([^/]+)\/artifacts\/([^/]+)\/html-preview$/)
  if ((method === 'GET' || method === 'HEAD') && scopedHtmlMatch) {
    await servePublicArtifactHtmlPreview(
      ctx,
      method,
      url,
      req,
      res,
      decodePathParam(scopedHtmlMatch[1]!),
      decodePathParam(scopedHtmlMatch[2]!),
    )
    return true
  }

  const shortHtmlMatch = subpath.match(/^\/([^/]+)\/html-preview$/)
  if ((method === 'GET' || method === 'HEAD') && shortHtmlMatch) {
    await servePublicArtifactHtmlPreview(
      ctx,
      method,
      url,
      req,
      res,
      decodePathParam(shortHtmlMatch[1]!),
      null,
    )
    return true
  }

  const commentsMatch = subpath.match(/^\/([^/]+)\/comments$/)
  if (commentsMatch) {
    const rawToken = decodePathParam(commentsMatch[1]!)
    const accessToken = await extractArtifactShareAccessToken(ctx, req, url, rawToken)
    if (method === 'GET') {
      const list = await ctx.store.artifactShares.listPublicShareComments(rawToken, {
        accessToken,
        sessionSecret: ctx.config.sessionSecret,
      })
      sendJson(res, 200, list, { ...PUBLIC_SHARE_SECURITY_HEADERS })
      return true
    }
    if (method === 'POST') {
      const rawBody = await readJsonBody(req, 16 * 1024)
      const created = await ctx.store.artifactShares.createPublicShareComment(rawToken, rawBody, {
        clientIp: resolveClientIp(req),
        accessToken,
        sessionSecret: ctx.config.sessionSecret,
      })
      sendJson(res, 201, created, { ...PUBLIC_SHARE_SECURITY_HEADERS })
      return true
    }
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
  }

  const viewMatch = subpath.match(/^\/([^/]+)$/)
  if (method === 'GET' && viewMatch) {
    const rawToken = decodePathParam(viewMatch[1]!)
    const accessToken = await extractArtifactShareAccessToken(ctx, req, url, rawToken)
    const view = await ctx.store.artifactShares.getPublicShareView(rawToken, {
      accessToken,
      sessionSecret: ctx.config.sessionSecret,
      gotenbergEnabled: Boolean(ctx.config.officePreviewGotenbergUrl),
    })
    sendJson(res, 200, view, { ...PUBLIC_SHARE_SECURITY_HEADERS })
    return true
  }

  throw new HttpError(404, 'not_found', `Route not found: ${method} ${pathname}`)
}
