// Hardened Static Web UI Serving, Pre-built / On-demand ES Module JS Bundler,
// Universal Gzip + Strong ETag + 304, O(1) LRU Caching, and Content-Hashed Immutable Caching.

import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import { staticMimeType } from '../../routes/helpers.ts'
import { getOrBuildStylesCssBundle, isWithinRoot } from './css-bundler.ts'
import { serveIndexHtml } from './static-web/html-rewriter.ts'
import {
  COMPRESSIBLE_EXTENSIONS,
  getOrLoadStaticAsset,
  IMMUTABLE_CACHE_CONTROL,
  matchesIfNoneMatch,
  matchesVersionToken,
  resolveCacheControl,
  sendCompressedResponse,
  tryGetStaticDigest,
} from './static-web/http-negotiation.ts'
import {
  getOrBuildJsBundleSet,
  resolveRuntimeBuildHash,
  VIRTUAL_JS_BUNDLES,
} from './static-web/js-bundler.ts'

export { resolveRuntimeBuildHash, sendCompressedResponse, tryGetStaticDigest }

export async function serveStaticWeb(
  webDir: string,
  pathname: string,
  rawReqPath: string,
  reqVersion: string | null,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  pageTitle?: string | null,
): Promise<void> {
  let decodedRaw: string
  let decodedPath: string
  try {
    decodedRaw = decodeURIComponent(rawReqPath)
    decodedPath = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, 'invalid_path', 'Malformed static asset path')
  }
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedRaw.includes('\0') ||
    decodedRaw.includes('\\') ||
    decodedRaw.split('/').some((seg) => seg === '..') ||
    decodedPath.split('/').some((seg) => seg === '..')
  ) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  const cleanRel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  if (/^[A-Za-z]:/.test(cleanRel)) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  // Never expose internal build artifacts directory (`/.dist/*`) directly
  if (cleanRel.split('/').some((seg) => seg === '.dist')) {
    throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
  }

  const resolvedWebDir = path.resolve(webDir)
  let targetPath = path.resolve(resolvedWebDir, cleanRel)

  if (!isWithinRoot(resolvedWebDir, targetPath)) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  if (targetPath === resolvedWebDir) {
    targetPath = path.join(resolvedWebDir, 'index.html')
  }

  const realWebDir = await realpath(resolvedWebDir).catch(() => resolvedWebDir)

  // 1. Virtual bundled `/styles.css`
  if (cleanRel === 'styles.css') {
    const bundle = await getOrBuildStylesCssBundle(realWebDir)
    const cacheControl = matchesVersionToken(reqVersion, bundle.digest)
      ? IMMUTABLE_CACHE_CONTROL
      : 'no-cache'
    sendCompressedResponse(bundle, 'text/css; charset=utf-8', cacheControl, headOnly, req, res)
    return
  }

  // 2. Virtual bundled JS entrypoints (`/app.bundle.js`, lazy feature & hero bundles)
  if (VIRTUAL_JS_BUNDLES.has(cleanRel)) {
    const bundleSet = await getOrBuildJsBundleSet(realWebDir)
    const jsBundle = bundleSet?.bundles.get(cleanRel) ?? null
    if (!jsBundle) {
      throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
    }
    const cacheControl = matchesVersionToken(reqVersion, jsBundle.digest)
      ? IMMUTABLE_CACHE_CONTROL
      : 'no-cache'
    sendCompressedResponse(
      jsBundle,
      'application/javascript; charset=utf-8',
      cacheControl,
      headOnly,
      req,
      res,
    )
    return
  }

  // 3. Regular static file resolution + SPA fallback to `index.html` (graceful 404 when absent)
  let fileStat: Awaited<ReturnType<typeof stat>>
  let resolvedFilePath: string
  let effectiveRel = cleanRel
  const isSpaShareRoute = cleanRel === 'share' || cleanRel.startsWith('share/')
  try {
    const info = await stat(targetPath)
    if (!info.isFile()) throw new Error('not_a_file')
    const realTarget = await realpath(targetPath)
    if (!isWithinRoot(realWebDir, realTarget)) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }
    fileStat = info
    resolvedFilePath = realTarget
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (!path.extname(cleanRel) || isSpaShareRoute) {
      targetPath = path.join(resolvedWebDir, 'index.html')
      try {
        const fallbackStat = await stat(targetPath)
        if (!fallbackStat.isFile()) {
          throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
        }
        const realFallback = await realpath(targetPath)
        if (!isWithinRoot(realWebDir, realFallback)) {
          throw new HttpError(403, 'forbidden', 'Invalid static asset path')
        }
        fileStat = fallbackStat
        resolvedFilePath = realFallback
        effectiveRel = 'index.html'
      } catch (fallbackErr) {
        if (fallbackErr instanceof HttpError) throw fallbackErr
        throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
      }
    } else {
      throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
    }
  }

  // 4. Rewritten + gzipped `index.html`
  if (effectiveRel === 'index.html') {
    await serveIndexHtml(realWebDir, resolvedFilePath, headOnly, req, res, isSpaShareRoute, pageTitle)
    return
  }

  // 5. Compressible static assets (.html, .js, .mjs, .css, .json, .svg, .map, .txt)
  const ext = path.extname(targetPath).toLowerCase()
  const contentType = staticMimeType(targetPath)
  if (COMPRESSIBLE_EXTENSIONS.has(ext)) {
    const asset = await getOrLoadStaticAsset(resolvedFilePath)
    const cacheControl = resolveCacheControl(effectiveRel, targetPath, asset.digest, reqVersion)
    sendCompressedResponse(asset, contentType, cacheControl, headOnly, req, res)
    return
  }

  // 6. Non-compressible binary/media assets (.webp, .png, .woff2, .wasm, etc.)
  const cacheControl = resolveCacheControl(effectiveRel, targetPath, null, reqVersion)
  const etag = `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`
  if (matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    })
    res.end()
    return
  }

  if (headOnly) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(fileStat.size),
      'Cache-Control': cacheControl,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
    })
    res.end()
    return
  }

  const content = await readFile(resolvedFilePath)
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(content.byteLength),
    'Cache-Control': cacheControl,
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(content)
}
