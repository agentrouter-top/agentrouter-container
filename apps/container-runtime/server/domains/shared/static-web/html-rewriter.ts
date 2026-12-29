// Content-hashed index.html asset rewriter & bounded LRU gzip responder.

import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError } from '../../../errors.ts'
import {
  getOrBuildStylesCssBundle,
  makeCompressedPayload,
  type CachedCompressedPayload,
} from '../css-bundler.ts'
import {
  BoundedLruCache,
  sendCompressedResponse,
  tryGetStaticDigest,
} from './http-negotiation.ts'
import { getOrBuildJsBundleSet } from './js-bundler.ts'

interface CachedIndexHtml extends CachedCompressedPayload {
  key: string
}

const indexHtmlCache = new BoundedLruCache<string, CachedIndexHtml>(32)

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export async function serveIndexHtml(
  realWebDir: string,
  realHtmlPath: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  isShareRoute = false,
  pageTitle?: string | null,
): Promise<void> {
  let htmlStat: Awaited<ReturnType<typeof stat>>
  let rawHtml: string
  try {
    htmlStat = await stat(realHtmlPath)
    if (!htmlStat.isFile()) {
      throw new HttpError(404, 'not_found', 'index.html not found')
    }
    rawHtml = await readFile(realHtmlPath, 'utf8')
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(404, 'not_found', 'index.html not found')
  }

  const hasStylesRef = /href=["']\/styles\.css["']/i.test(rawHtml)
  const hasSheetCssRef = /href=["']\/sheet-canvas\.css["']/i.test(rawHtml)
  const hasAppJsRef = /src=["']\/app\.js["']/i.test(rawHtml)

  let stylesToken = ''
  if (hasStylesRef) {
    try {
      const cssBundle = await getOrBuildStylesCssBundle(realWebDir)
      stylesToken = cssBundle.digest.slice(0, 16)
    } catch {
      stylesToken = ''
    }
  }

  let sheetCssToken = ''
  if (hasSheetCssRef) {
    const digest = await tryGetStaticDigest(realWebDir, 'sheet-canvas.css')
    sheetCssToken = digest ? digest.slice(0, 16) : ''
  }

  let appHref = ''
  let isBundledApp = false
  if (hasAppJsRef) {
    const bundleSet = await getOrBuildJsBundleSet(realWebDir).catch(() => null)
    const appBundle = bundleSet?.bundles.get('app.bundle.js') ?? null
    if (appBundle) {
      appHref = `/app.bundle.js?v=${appBundle.digest.slice(0, 16)}`
      isBundledApp = true
    } else {
      const appDigest = await tryGetStaticDigest(realWebDir, 'app.js')
      appHref = appDigest ? `/app.js?v=${appDigest.slice(0, 16)}` : '/app.js'
    }
  }

  const cleanTitle = pageTitle?.trim() || ''
  const cacheKey = `${realHtmlPath}|${htmlStat.mtimeMs}|${htmlStat.size}|${stylesToken}|${sheetCssToken}|${appHref}|${isBundledApp ? '1' : '0'}|${cleanTitle}`
  let cached = indexHtmlCache.get(realHtmlPath)
  if (!cached || cached.key !== cacheKey) {
    let rewritten = rawHtml
    if (cleanTitle) {
      const safeTitle = escapeHtmlText(cleanTitle)
      rewritten = rewritten.replace(/<title>[^<]*<\/title>/i, () => `<title>${safeTitle}</title>`)
    }
    if (stylesToken) {
      rewritten = rewritten.replace(
        /(<link\b[^>]*\bhref=)(["'])\/styles\.css\2([^>]*>)/i,
        (_, prefix: string, quote: string, suffix: string) => {
          const stylesTag = `${prefix}${quote}/styles.css?v=${stylesToken}${quote}${suffix}`
          if (isBundledApp && appHref) {
            return `${stylesTag}\n  <link rel="modulepreload" href="${appHref}" />`
          }
          return stylesTag
        },
      )
    }
    if (sheetCssToken) {
      rewritten = rewritten.replace(
        /(href=)(["'])\/sheet-canvas\.css\2/i,
        `$1$2/sheet-canvas.css?v=${sheetCssToken}$2`,
      )
    }
    if (appHref) {
      rewritten = rewritten.replace(/(src=)(["'])\/app\.js\2/i, `$1$2${appHref}$2`)
    }

    const payload = makeCompressedPayload(Buffer.from(rewritten, 'utf8'))
    cached = { ...payload, key: cacheKey }
    indexHtmlCache.set(realHtmlPath, cached)
  }

  // index.html MUST remain `no-cache` so new deployments activate immediately while versioned assets are immutable.
  // Public `/share/*` routes enforce `private, no-store` + `X-Robots-Tag: noindex, nofollow` + `Referrer-Policy: no-referrer`.
  if (isShareRoute) {
    sendCompressedResponse(cached, 'text/html; charset=utf-8', 'private, no-store', headOnly, req, res, {
      Pragma: 'no-cache',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    return
  }
  sendCompressedResponse(cached, 'text/html; charset=utf-8', 'no-cache', headOnly, req, res)
}
