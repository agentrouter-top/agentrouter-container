// HTTP routes for Read-Only Deliverable Share Links:
// - Owner management (Customer Auth): POST/GET/DELETE /api(/container/v1)/projects/:id/shares(/:shareId)
// - Public read-only access (NO customer auth required): GET /api(/container/v1)/shares/:token,
//   POST /api(/container/v1)/shares/:token/unlock, GET|HEAD /api(/container/v1)/shares/:token/content,
//   GET|HEAD /api(/container/v1)/shares/:token/preview-pdf,
//   GET|HEAD /api(/container/v1)/shares/:token/export?format=docx
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { parseCookies } from '../auth.ts'
import {
  createProjectShareLink,
  getPublicShareContent,
  getPublicShareView,
  listProjectShareLinks,
  lookupShareIdByRawTokenForCookie,
  revokeProjectShareLink,
  shareAccessCookieName,
  unlockPublicShare,
} from '../domains/personal-space/share-links-repo.ts'
import { convertOfficeFileToPdf } from '../domains/preview/office-preview-service.ts'
import { DANGEROUS_SPACE_EXTENSIONS, DANGEROUS_SPACE_MIMES } from '../domains/shared/types.ts'
import { HttpError } from '../errors.ts'
import {
  contentDispositionInline,
  decodePathParam,
  headerStr,
  readJsonBody,
  resolveClientIp,
  sendJson,
  serveByteStreamWithRange,
  serveDocxExportResponse,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const EXTRA_SCRIPTABLE_EXTENSIONS = new Set(['.xml', '.xsl', '.xslt', '.mhtml', '.mht', '.swf'])
const EXTRA_SCRIPTABLE_MIMES = new Set([
  'text/xml',
  'application/xml',
  'application/xslt+xml',
  'text/xsl',
  'application/x-shockwave-flash',
])

function isActiveOrScriptableContent(filename: string, mimeType: string): boolean {
  const ext = path.posix.extname(String(filename || '').trim().toLowerCase())
  if (ext && (DANGEROUS_SPACE_EXTENSIONS.has(ext) || EXTRA_SCRIPTABLE_EXTENSIONS.has(ext))) {
    return true
  }
  const baseMime = String(mimeType || '')
    .split(';')[0]
    ?.trim()
    .toLowerCase() ?? ''
  if (baseMime && (DANGEROUS_SPACE_MIMES.has(baseMime) || EXTRA_SCRIPTABLE_MIMES.has(baseMime))) {
    return true
  }
  return false
}

async function extractShareAccessToken(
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
  const shareId = await lookupShareIdByRawTokenForCookie(ctx.store, rawToken)
  if (shareId) {
    const cookieVal = cookies[shareAccessCookieName(shareId)]
    if (cookieVal) return cookieVal
  }
  return null
}

/**
 * Owner share-link management routes mounted under `/api/projects/:id/shares*`
 * and `/api/container/v1/projects/:id/shares*` (Customer Auth already enforced by caller).
 */
export async function tryRouteProjectShares(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { store } = ctx
  const { access } = customer

  if (method === 'POST' && rest === '/shares') {
    const rawBody = await readJsonBody(req)
    const created = await createProjectShareLink(store, projectId, access, rawBody)
    sendJson(res, 201, created)
    return true
  }

  if (method === 'GET' && rest === '/shares') {
    const list = await listProjectShareLinks(store, projectId, access)
    sendJson(res, 200, list)
    return true
  }

  const deleteMatch = rest.match(/^\/shares\/([^/]+)$/)
  if (method === 'DELETE' && deleteMatch) {
    const shareId = decodePathParam(deleteMatch[1]!)
    const result = await revokeProjectShareLink(store, projectId, shareId, access)
    sendJson(res, 200, result)
    return true
  }

  return false
}

function matchPublicShareSubpath(pathname: string): string | null {
  if (pathname.startsWith('/api/shares/')) {
    return pathname.slice('/api/shares'.length)
  }
  if (pathname.startsWith('/api/container/v1/shares/')) {
    return pathname.slice('/api/container/v1/shares'.length)
  }
  return null
}

/**
 * Public read-only share routes (NO customer session required).
 * Handles `/api/shares/:token*` and `/api/container/v1/shares/:token*`.
 */
export async function tryRoutePublicShares(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const subpath = matchPublicShareSubpath(pathname)
  if (subpath === null) return false

  const { config, store } = ctx

  const unlockMatch = subpath.match(/^\/([^/]+)\/unlock$/)
  if (method === 'POST' && unlockMatch) {
    const rawToken = decodePathParam(unlockMatch[1]!)
    const rawBody = await readJsonBody(req, 16 * 1024)
    const unlocked = await unlockPublicShare(store, rawToken, rawBody, {
      clientIp: resolveClientIp(req),
      sessionSecret: config.sessionSecret,
      cookieSecure: config.cookieSecure,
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
        'Set-Cookie': unlocked.cookieHeader,
        'Cache-Control': 'no-store',
      },
    )
    return true
  }

  const contentMatch = subpath.match(/^\/([^/]+)\/content$/)
  if ((method === 'GET' || method === 'HEAD') && contentMatch) {
    const rawToken = decodePathParam(contentMatch[1]!)
    const accessToken = await extractShareAccessToken(ctx, req, url, rawToken)
    const content = await getPublicShareContent(store, rawToken, {
      accessToken,
      sessionSecret: config.sessionSecret,
    })

    const isActiveContent = isActiveOrScriptableContent(content.filename, content.mimeType)
    const effectiveUrl = new URL(url.toString())
    if (isActiveContent) {
      effectiveUrl.searchParams.delete('inline')
      effectiveUrl.searchParams.set('download', '1')
    } else if (effectiveUrl.searchParams.get('download') !== '1') {
      effectiveUrl.searchParams.set('inline', '1')
    }

    res.setHeader('Content-Security-Policy', 'sandbox')
    res.setHeader('Cache-Control', 'private, no-store')
    await serveByteStreamWithRange(
      req,
      res,
      method,
      effectiveUrl,
      {
        filename: content.filename,
        mimeType: isActiveContent ? 'application/octet-stream' : content.mimeType,
        sha256: content.sha256,
      },
      content.bytes,
    )
    return true
  }

  const previewPdfMatch = subpath.match(/^\/([^/]+)\/preview-pdf$/)
  if ((method === 'GET' || method === 'HEAD') && previewPdfMatch) {
    const rawToken = decodePathParam(previewPdfMatch[1]!)
    const accessToken = await extractShareAccessToken(ctx, req, url, rawToken)
    const content = await getPublicShareContent(store, rawToken, {
      accessToken,
      sessionSecret: config.sessionSecret,
    })
    const { pdfBytes, cacheStatus, pdfFilename } = await convertOfficeFileToPdf({
      fileBytes: content.bytes,
      filename: content.filename,
      mimeType: content.mimeType,
      sha256: content.sha256,
      cacheDir: config.storageDir,
      gotenbergUrl: config.officePreviewGotenbergUrl,
      timeoutMs: config.officePreviewTimeoutMs,
      maxBytes: config.officePreviewMaxBytes,
    })
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': String(pdfBytes.byteLength),
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': 'sandbox',
      'Content-Disposition': contentDispositionInline(pdfFilename),
      'X-Content-Type-Options': 'nosniff',
      'X-Preview-Cache': cacheStatus,
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(pdfBytes))
    return true
  }

  const exportMatch = subpath.match(/^\/([^/]+)\/export$/)
  if ((method === 'GET' || method === 'HEAD') && exportMatch) {
    const rawToken = decodePathParam(exportMatch[1]!)
    const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
    if (format !== 'docx') {
      throw new HttpError(400, 'invalid_export_format', `Unsupported export format: ${format}`)
    }
    const accessToken = await extractShareAccessToken(ctx, req, url, rawToken)
    const content = await getPublicShareContent(store, rawToken, {
      accessToken,
      sessionSecret: config.sessionSecret,
    })
    res.setHeader('Cache-Control', 'private, no-store')
    await serveDocxExportResponse(
      res,
      method,
      {
        filename: content.filename,
        mimeType: content.mimeType,
        sha256: content.sha256,
        version: content.version,
      },
      content.bytes,
    )
    return true
  }

  const viewMatch = subpath.match(/^\/([^/]+)$/)
  if (method === 'GET' && viewMatch) {
    const rawToken = decodePathParam(viewMatch[1]!)
    const accessToken = await extractShareAccessToken(ctx, req, url, rawToken)
    const view = await getPublicShareView(store, rawToken, {
      accessToken,
      sessionSecret: config.sessionSecret,
    })
    sendJson(res, 200, view, { 'Cache-Control': 'private, no-store' })
    return true
  }

  throw new HttpError(404, 'not_found', `Route not found: ${method} ${pathname}`)
}
