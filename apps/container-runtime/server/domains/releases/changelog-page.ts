// Public standalone `/changelog` HTML page server with gzip, strong ETag/304,
// `Cache-Control: no-cache`, content-hash versioning for `/styles/changelog.css` and
// `/features/v5-changelog/index.js`, and a safe minimal fallback HTML when `changelog.html`
// is absent (e.g. isolated server unit tests).
import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import {
  isWithinRoot,
  makeCompressedPayload,
  type CachedCompressedPayload,
} from '../shared/css-bundler.ts'
import { sendCompressedResponse, tryGetStaticDigest } from '../shared/static-web.ts'

interface CachedChangelogHtml extends CachedCompressedPayload {
  key: string
}

const changelogHtmlCache = new Map<string, CachedChangelogHtml>()

const FALLBACK_CHANGELOG_HTML_PAYLOAD = makeCompressedPayload(
  Buffer.from(
    `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>序章 · 更新日志</title>
  <link rel="stylesheet" href="/styles/base/scrollbars.css" />
  <link rel="stylesheet" href="/styles/changelog.css" />
</head>
<body>
  <main id="changelog-root" data-source="/api/changelog">
    <h1>序章 · 更新日志</h1>
    <p>正在加载最新产品更新记录…</p>
  </main>
  <script type="module" src="/features/v5-changelog/index.js"></script>
</body>
</html>
`,
    'utf8',
  ),
)

export async function serveChangelogPage(
  webDir: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const rawWebDir = typeof webDir === 'string' ? webDir.trim() : ''
  if (!rawWebDir) {
    sendCompressedResponse(
      FALLBACK_CHANGELOG_HTML_PAYLOAD,
      'text/html; charset=utf-8',
      'no-cache',
      headOnly,
      req,
      res,
    )
    return
  }

  const resolvedWebDir = path.resolve(rawWebDir)
  const realWebDir = await realpath(resolvedWebDir).catch(() => resolvedWebDir)
  const candidate = path.join(realWebDir, 'changelog.html')
  if (!isWithinRoot(realWebDir, candidate)) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }

  let realHtmlPath: string
  let htmlStat: Awaited<ReturnType<typeof stat>>
  try {
    htmlStat = await stat(candidate)
    if (!htmlStat.isFile()) throw new Error('not_a_file')
    realHtmlPath = await realpath(candidate)
    if (!isWithinRoot(realWebDir, realHtmlPath)) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    sendCompressedResponse(
      FALLBACK_CHANGELOG_HTML_PAYLOAD,
      'text/html; charset=utf-8',
      'no-cache',
      headOnly,
      req,
      res,
    )
    return
  }

  const rawHtml = await readFile(realHtmlPath, 'utf8')
  const scrollbarsDigest = /href=["']\/styles\/base\/scrollbars\.css["']/i.test(rawHtml)
    ? await tryGetStaticDigest(realWebDir, path.join('styles', 'base', 'scrollbars.css'))
    : null
  const cssDigest = /href=["']\/styles\/changelog\.css["']/i.test(rawHtml)
    ? await tryGetStaticDigest(realWebDir, path.join('styles', 'changelog.css'))
    : null
  const jsDigest = /src=["']\/features\/v5-changelog\/index\.js["']/i.test(rawHtml)
    ? await tryGetStaticDigest(realWebDir, path.join('features', 'v5-changelog', 'index.js'))
    : null
  const scrollbarsToken = scrollbarsDigest ? scrollbarsDigest.slice(0, 16) : ''
  const cssToken = cssDigest ? cssDigest.slice(0, 16) : ''
  const jsToken = jsDigest ? jsDigest.slice(0, 16) : ''

  const cacheKey = `${realHtmlPath}|${htmlStat.mtimeMs}|${htmlStat.size}|${scrollbarsToken}|${cssToken}|${jsToken}`
  let cached = changelogHtmlCache.get(realHtmlPath)
  if (!cached || cached.key !== cacheKey) {
    let rewritten = rawHtml
    if (scrollbarsToken) {
      rewritten = rewritten.replace(
        /(href=)(["'])\/styles\/base\/scrollbars\.css\2/i,
        `$1$2/styles/base/scrollbars.css?v=${scrollbarsToken}$2`,
      )
    }
    if (cssToken) {
      rewritten = rewritten.replace(
        /(href=)(["'])\/styles\/changelog\.css\2/i,
        `$1$2/styles/changelog.css?v=${cssToken}$2`,
      )
    }
    if (jsToken) {
      rewritten = rewritten.replace(
        /(src=)(["'])\/features\/v5-changelog\/index\.js\2/i,
        `$1$2/features/v5-changelog/index.js?v=${jsToken}$2`,
      )
    }
    const payload = makeCompressedPayload(Buffer.from(rewritten, 'utf8'))
    cached = { ...payload, key: cacheKey }
    if (changelogHtmlCache.size > 32) {
      changelogHtmlCache.clear()
    }
    changelogHtmlCache.set(realHtmlPath, cached)
  }

  sendCompressedResponse(cached, 'text/html; charset=utf-8', 'no-cache', headOnly, req, res)
}
