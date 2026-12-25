// Thin HTTP server entrypoint composing domain route modules under `./routes/*`
// and hardened static Web UI serving (supporting 63-to-1 cached gzipped `/styles.css`
// bundling plus nested `web/styles/**/*.css` with strict path-traversal defense).
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { ZodError } from 'zod'
import { AiAccessGateService } from './access-gate.ts'
import { isAuthorizedOperator, type AuthService } from './auth.ts'
import { StoreBusinessSyncReporter } from './business-sync.ts'
import type { RuntimeConfig } from './config.ts'
import { HttpError } from './errors.ts'
import { handleRedeemInvite, tryRoutePublicAuth } from './routes/auth.ts'
import { tryRouteCustomerBilling, tryRoutePreAuthBilling } from './routes/billing.ts'
import { routeBridge } from './routes/bridge.ts'
import {
  computeIsGuest,
  sendJson,
  staticMimeType,
  type CustomerRouteIdentity,
  type RouteContext,
} from './routes/helpers.ts'
import { tryRouteOperator } from './routes/operator.ts'
import { tryRouteCustomerProjects } from './routes/projects.ts'
import { tryRouteAdminTelemetry, tryRoutePublicSignals } from './routes/signals.ts'
import { tryRouteAdminSpaces, tryRouteCustomerSpacesAndVault } from './routes/spaces.ts'
import type { ContainerStore } from './store.ts'

export interface ContainerRuntimeServer {
  readonly server: Server
  readonly baseUrl: () => string
  start: () => Promise<string>
  stop: () => Promise<void>
}

export function createContainerRuntimeServer(options: {
  config: RuntimeConfig
  store: ContainerStore
  auth: AuthService
  accessGate?: AiAccessGateService
  businessSyncReporter?: StoreBusinessSyncReporter
}): ContainerRuntimeServer {
  const { config, store, auth } = options
  const accessGate =
    options.accessGate ??
    new AiAccessGateService(store.pool, config.aiAccessGate, {
      container: config.container,
      executionMode: config.executionMode,
      containerAppId: config.containerAppId,
    })
  const businessSyncReporter =
    options.businessSyncReporter ?? new StoreBusinessSyncReporter(store.pool, config)
  const activeSseCleanups = new Set<(immediate?: boolean) => void>()
  let boundUrl: string | null = null

  const ctx: RouteContext = {
    config,
    store,
    auth,
    accessGate,
    businessSyncReporter,
    activeSseCleanups,
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res)
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = url.pathname

      if (method === 'GET' && pathname === '/api/health') {
        try {
          await store.checkHealth()
          sendJson(res, 200, {
            ok: true,
            recipe: config.container.id,
            version: config.container.version,
            authMode: config.authMode,
            timestamp: new Date().toISOString(),
          })
        } catch (err) {
          sendJson(res, 503, {
            ok: false,
            recipe: config.container.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/auth/redeem-invite') {
        await handleRedeemInvite(ctx, req, res)
        return
      }

      if (pathname.startsWith('/api/bridge/v1')) {
        auth.requireBridgeAuth(req)
        await routeBridge(ctx, method, pathname, url, req, res)
        return
      }

      if (pathname.startsWith('/api/container/v1')) {
        await routeCustomer(method, pathname, url, req, res)
        return
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, {
          error: { code: 'not_found', message: `Route not found: ${method} ${pathname}` },
        })
        return
      }

      if (method === 'GET' || method === 'HEAD') {
        const rawReqPath = (req.url ?? '/').split('?')[0] ?? '/'
        await serveStaticWeb(config.webDir, pathname, rawReqPath, method === 'HEAD', req, res)
        return
      }

      sendJson(res, 405, {
        error: { code: 'method_not_allowed', message: `Method not allowed: ${method} ${pathname}` },
      })
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          // ignore
        }
        return
      }
      if (err instanceof HttpError) {
        const extraHeaders: Record<string, string> = {}
        const retryAfter = err.details?.retryAfterSeconds
        if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
          extraHeaders['Retry-After'] = String(Math.ceil(retryAfter))
        }
        sendJson(
          res,
          err.status,
          {
            error: { code: err.code, message: err.message, details: err.details },
          },
          Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
        )
        return
      }
      if (err instanceof ZodError) {
        sendJson(res, 400, {
          error: {
            code: 'validation_error',
            message: err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
          },
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res, 500, {
        error: { code: 'internal_error', message },
      })
    }
  }

  async function routeCustomer(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (await tryRoutePublicSignals(ctx, method, pathname, req, res)) return
    if (await tryRoutePublicAuth(ctx, method, pathname, url, req, res)) return
    if (await tryRoutePreAuthBilling(ctx, method, pathname, url, req, res)) return
    if (await tryRouteAdminSpaces(ctx, method, pathname, req, res)) return
    if (await tryRouteAdminTelemetry(ctx, method, pathname, url, req, res)) return

    // All remaining customer endpoints require an authenticated subject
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
    const customer: CustomerRouteIdentity = {
      identity,
      subject,
      isGuest,
      isOperator,
      isExplicitOperator,
      access: { subject, isOperator, isGuest, isExplicitOperator },
    }

    if (await tryRouteOperator(ctx, customer, method, pathname, url, req, res)) return
    if (await tryRouteCustomerBilling(ctx, customer, method, pathname, url, req, res)) return
    if (await tryRouteCustomerSpacesAndVault(ctx, customer, method, pathname, url, req, res)) return
    if (await tryRouteCustomerProjects(ctx, customer, method, pathname, url, req, res)) return

    throw new HttpError(404, 'not_found', `Route not found: ${method} ${pathname}`)
  }

  return {
    server,
    baseUrl: () => {
      if (!boundUrl) throw new Error('Server is not started yet')
      return boundUrl
    },
    start: async () => {
      if (boundUrl) return boundUrl
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => resolve())
      })
      const addr = server.address() as AddressInfo
      const displayHost =
        addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address
      boundUrl = `http://${displayHost}:${addr.port}`
      return boundUrl
    },
    stop: async () => {
      for (const cleanup of [...activeSseCleanups]) {
        cleanup(true)
      }
      activeSseCleanups.clear()
      if (!boundUrl) return
      boundUrl = null
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ---- Hardened Static Web UI Serving & 63-to-1 Cached `/styles.css` Bundler ------------------------------

interface CssBundleTrackedFile {
  filePath: string
  mtimeMs: number
  size: number
}

interface CachedCssBundle {
  files: CssBundleTrackedFile[]
  rawBuffer: Buffer
  gzipBuffer: Buffer
  etagRaw: string
  etagGzip: string
}

const cssBundleCache = new Map<string, CachedCssBundle>()
const cssBundleInflight = new Map<string, Promise<CachedCssBundle>>()

function isWithinRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function acceptsGzipEncoding(req: IncomingMessage): boolean {
  const raw = req.headers['accept-encoding']
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '')
  if (!header) return false
  for (const part of header.split(',')) {
    const segments = part.trim().toLowerCase().split(';')
    const coding = segments[0]?.trim()
    if (coding !== 'gzip') continue
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      const m = segments[i]?.trim().match(/^q\s*=\s*([0-9.]+)$/)
      if (m) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    return q > 0
  }
  return false
}

function matchesIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const ifNoneMatch = req.headers['if-none-match']
  const inm = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch
  if (typeof inm !== 'string' || !inm.trim()) return false
  if (inm.trim() === '*') return true
  return inm
    .split(',')
    .map((t) => t.trim())
    .some((token) => token === etag || token === `W/${etag}`)
}

function parseCssImportDirective(
  statement: string,
): { rawTarget: string; mediaQuery: string } | null {
  const urlMatch = statement.match(
    /^@import\s+url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"\s]+))\s*\)([^;]*);$/i,
  )
  if (urlMatch) {
    const rawTarget = (urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? '').trim()
    const mediaQuery = (urlMatch[4] ?? '').trim()
    return rawTarget ? { rawTarget, mediaQuery } : null
  }
  const strMatch = statement.match(/^@import\s+(?:'([^']*)'|"([^"]*)")([^;]*);$/i)
  if (strMatch) {
    const rawTarget = (strMatch[1] ?? strMatch[2] ?? '').trim()
    const mediaQuery = (strMatch[3] ?? '').trim()
    return rawTarget ? { rawTarget, mediaQuery } : null
  }
  return null
}

function isExternalCssRef(ref: string): boolean {
  return /^(?:https?:|data:|blob:|about:|\/\/)/i.test(ref)
}

/**
 * Rewrite relative `url(...)` references inside an inlined stylesheet so paths remain valid
 * when served from `/styles.css`. Skips comments, non-url strings, absolute/external/data/hash URLs.
 */
function rewriteRelativeCssUrls(css: string, cssRelDirPosix: string): string {
  if (!css || !/url\s*\(/i.test(css)) return css
  let out = ''
  let i = 0
  const len = css.length

  while (i < len) {
    const ch = css[i]!
    // Skip block comments verbatim
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      if (end === -1) {
        out += css.slice(i)
        break
      }
      out += css.slice(i, end + 2)
      i = end + 2
      continue
    }
    // Skip quoted strings verbatim
    if (ch === "'" || ch === '"') {
      const quote = ch
      let j = i + 1
      while (j < len) {
        if (css[j] === '\\') {
          j += 2
          continue
        }
        if (css[j] === quote) {
          j += 1
          break
        }
        j += 1
      }
      out += css.slice(i, j)
      i = j
      continue
    }
    // Match `url(` not preceded by identifier character
    if (
      (ch === 'u' || ch === 'U') &&
      (css[i + 1] === 'r' || css[i + 1] === 'R') &&
      (css[i + 2] === 'l' || css[i + 2] === 'L') &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1]!))
    ) {
      let openIdx = i + 3
      while (openIdx < len && /\s/.test(css[openIdx]!)) openIdx += 1
      if (css[openIdx] === '(') {
        let j = openIdx + 1
        let innerQuote: string | null = null
        while (j < len) {
          const c = css[j]!
          if (innerQuote) {
            if (c === '\\') {
              j += 2
              continue
            }
            if (c === innerQuote) innerQuote = null
            j += 1
            continue
          }
          if (c === "'" || c === '"') {
            innerQuote = c
            j += 1
            continue
          }
          if (c === ')') break
          j += 1
        }
        if (j < len && css[j] === ')') {
          const rawInside = css.slice(openIdx + 1, j).trim()
          let quote = ''
          let target = rawInside
          if (
            (rawInside.startsWith("'") && rawInside.endsWith("'") && rawInside.length >= 2) ||
            (rawInside.startsWith('"') && rawInside.endsWith('"') && rawInside.length >= 2)
          ) {
            quote = rawInside[0]!
            target = rawInside.slice(1, -1).trim()
          }
          if (
            target &&
            !isExternalCssRef(target) &&
            !target.startsWith('/') &&
            !target.startsWith('#') &&
            !target.includes('\\') &&
            !target.includes('\0')
          ) {
            const m = target.match(/^([^?#]+)([?#].*)?$/)
            const pathPart = m?.[1] ?? ''
            const suffix = m?.[2] ?? ''
            if (pathPart) {
              const joined =
                !cssRelDirPosix || cssRelDirPosix === '.'
                  ? pathPart
                  : `${cssRelDirPosix}/${pathPart}`
              const normalized = path.posix.normalize(joined)
              if (
                normalized &&
                normalized !== '..' &&
                !normalized.startsWith('../') &&
                !normalized.startsWith('/')
              ) {
                const q = quote || "'"
                out += `url(${q}./${normalized}${suffix}${q})`
                i = j + 1
                continue
              }
            }
          }
          out += css.slice(i, j + 1)
          i = j + 1
          continue
        }
      }
    }

    out += ch
    i += 1
  }
  return out
}

async function bundleCssFileRecursive(
  realFilePath: string,
  realWebDir: string,
  activeStack: Set<string>,
  trackedFiles: Map<string, CssBundleTrackedFile>,
): Promise<string> {
  if (activeStack.has(realFilePath)) {
    throw new HttpError(500, 'css_bundle_cycle', 'Circular CSS @import detected')
  }
  const fileStat = await stat(realFilePath)
  if (!fileStat.isFile()) {
    throw new HttpError(404, 'not_found', 'CSS asset is not a file')
  }
  trackedFiles.set(realFilePath, {
    filePath: realFilePath,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
  })

  const css = await readFile(realFilePath, 'utf8')
  const relFromWeb = path.relative(realWebDir, realFilePath).replace(/\\/g, '/')
  const cssRelDirPosix = path.posix.dirname(relFromWeb)

  activeStack.add(realFilePath)
  try {
    const chunks: string[] = []
    let sliceStart = 0
    let i = 0
    const len = css.length

    while (i < len) {
      const ch = css[i]!
      // Skip block comments so commented-out `@import` lines are never followed
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2)
        if (end === -1) break
        i = end + 2
        continue
      }
      // Skip quoted strings
      if (ch === "'" || ch === '"') {
        const quote = ch
        let j = i + 1
        while (j < len) {
          if (css[j] === '\\') {
            j += 2
            continue
          }
          if (css[j] === quote) {
            j += 1
            break
          }
          j += 1
        }
        i = j
        continue
      }
      // Detect `@import` rule outside comments and strings
      if (
        ch === '@' &&
        css.slice(i, i + 7).toLowerCase() === '@import' &&
        (i + 7 >= len || /[\s'"u(]/i.test(css[i + 7]!))
      ) {
        // Scan forward to terminating `;` respecting strings and parentheses
        let j = i + 7
        let parenDepth = 0
        while (j < len) {
          const c = css[j]!
          if (c === "'" || c === '"') {
            const q = c
            j += 1
            while (j < len) {
              if (css[j] === '\\') {
                j += 2
                continue
              }
              if (css[j] === q) {
                j += 1
                break
              }
              j += 1
            }
            continue
          }
          if (c === '(') parenDepth += 1
          else if (c === ')' && parenDepth > 0) parenDepth -= 1
          else if (c === ';' && parenDepth === 0) break
          j += 1
        }

        if (j < len && css[j] === ';') {
          const stmt = css.slice(i, j + 1)
          const parsed = parseCssImportDirective(stmt)
          if (parsed && !isExternalCssRef(parsed.rawTarget)) {
            if (i > sliceStart) {
              chunks.push(rewriteRelativeCssUrls(css.slice(sliceStart, i), cssRelDirPosix))
            }

            const rawWithoutQuery = parsed.rawTarget.split(/[?#]/)[0] ?? ''
            let decodedTarget: string
            try {
              decodedTarget = decodeURIComponent(rawWithoutQuery)
            } catch {
              throw new HttpError(403, 'forbidden', 'Invalid CSS @import path')
            }
            if (
              !decodedTarget ||
              decodedTarget.includes('\0') ||
              decodedTarget.includes('\\') ||
              /^[A-Za-z]:/.test(decodedTarget)
            ) {
              throw new HttpError(403, 'forbidden', 'Invalid CSS @import path')
            }

            const candidatePath = decodedTarget.startsWith('/')
              ? path.resolve(realWebDir, decodedTarget.replace(/^\/+/, ''))
              : path.resolve(path.dirname(realFilePath), decodedTarget)

            if (!isWithinRoot(realWebDir, candidatePath)) {
              throw new HttpError(403, 'forbidden', 'CSS @import escapes web root')
            }
            if (path.extname(candidatePath).toLowerCase() !== '.css') {
              throw new HttpError(403, 'forbidden', 'CSS @import must reference a .css file')
            }

            let realTarget: string
            try {
              realTarget = await realpath(candidatePath)
            } catch {
              throw new HttpError(404, 'not_found', `CSS @import asset not found: ${decodedTarget}`)
            }
            if (!isWithinRoot(realWebDir, realTarget)) {
              throw new HttpError(403, 'forbidden', 'CSS @import escapes web root')
            }

            const inlined = await bundleCssFileRecursive(
              realTarget,
              realWebDir,
              activeStack,
              trackedFiles,
            )
            const needsMediaWrap =
              parsed.mediaQuery.length > 0 &&
              !/^(?:layer|supports)\b/i.test(parsed.mediaQuery)
            if (needsMediaWrap) {
              chunks.push(`@media ${parsed.mediaQuery} {\n${inlined}\n}\n`)
            } else {
              chunks.push(inlined.endsWith('\n') ? inlined : `${inlined}\n`)
            }

            // Consume optional immediate line break after `@import ...;` cleanly
            let nextIdx = j + 1
            if (css[nextIdx] === '\r' && css[nextIdx + 1] === '\n') nextIdx += 2
            else if (css[nextIdx] === '\n') nextIdx += 1
            sliceStart = nextIdx
            i = nextIdx
            continue
          }
          i = j + 1
          continue
        }
      }

      i += 1
    }

    if (sliceStart < len) {
      chunks.push(rewriteRelativeCssUrls(css.slice(sliceStart), cssRelDirPosix))
    }
    return chunks.join('')
  } finally {
    activeStack.delete(realFilePath)
  }
}

async function isCssBundleFresh(cached: CachedCssBundle): Promise<boolean> {
  try {
    const stats = await Promise.all(cached.files.map((f) => stat(f.filePath)))
    for (let i = 0; i < cached.files.length; i += 1) {
      const expected = cached.files[i]!
      const actual = stats[i]!
      if (
        !actual.isFile() ||
        actual.mtimeMs !== expected.mtimeMs ||
        actual.size !== expected.size
      ) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

async function getOrBuildStylesCssBundle(realWebDir: string): Promise<CachedCssBundle> {
  const existing = cssBundleCache.get(realWebDir)
  if (existing && (await isCssBundleFresh(existing))) {
    return existing
  }

  const inflight = cssBundleInflight.get(realWebDir)
  if (inflight) return inflight

  const buildPromise = (async (): Promise<CachedCssBundle> => {
    const entryCandidate = path.join(realWebDir, 'styles.css')
    let realEntry: string
    try {
      realEntry = await realpath(entryCandidate)
    } catch {
      throw new HttpError(404, 'not_found', 'Asset not found: /styles.css')
    }
    if (!isWithinRoot(realWebDir, realEntry)) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }

    const trackedFiles = new Map<string, CssBundleTrackedFile>()
    const bundledCss = await bundleCssFileRecursive(
      realEntry,
      realWebDir,
      new Set<string>(),
      trackedFiles,
    )
    const rawBuffer = Buffer.from(bundledCss, 'utf8')
    const gzipBuffer = gzipSync(rawBuffer, { level: 6 })
    const digest = createHash('sha256').update(rawBuffer).digest('hex').slice(0, 24)
    const built: CachedCssBundle = {
      files: [...trackedFiles.values()],
      rawBuffer,
      gzipBuffer,
      etagRaw: `"${digest}"`,
      etagGzip: `"${digest}-gzip"`,
    }
    if (cssBundleCache.size > 32) {
      cssBundleCache.clear()
    }
    cssBundleCache.set(realWebDir, built)
    return built
  })().finally(() => {
    cssBundleInflight.delete(realWebDir)
  })

  cssBundleInflight.set(realWebDir, buildPromise)
  return buildPromise
}

async function serveBundledStylesCss(
  realWebDir: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const bundle = await getOrBuildStylesCssBundle(realWebDir)
  const useGzip = acceptsGzipEncoding(req)
  const etag = useGzip ? bundle.etagGzip : bundle.etagRaw
  const cacheControl = 'no-cache'

  if (matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      Vary: 'Accept-Encoding',
    })
    res.end()
    return
  }

  const body = useGzip ? bundle.gzipBuffer : bundle.rawBuffer
  const headers: Record<string, string> = {
    'Content-Type': 'text/css; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': cacheControl,
    ETag: etag,
    Vary: 'Accept-Encoding',
  }
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip'
  }
  res.writeHead(200, headers)
  res.end(headOnly ? undefined : body)
}

async function serveStaticWeb(
  webDir: string,
  pathname: string,
  rawReqPath: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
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

  const resolvedWebDir = path.resolve(webDir)
  let targetPath = path.resolve(resolvedWebDir, cleanRel)

  if (!isWithinRoot(resolvedWebDir, targetPath)) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  if (targetPath === resolvedWebDir) {
    targetPath = path.join(resolvedWebDir, 'index.html')
  }

  const realWebDir = await realpath(resolvedWebDir).catch(() => resolvedWebDir)

  if (cleanRel === 'styles.css') {
    await serveBundledStylesCss(realWebDir, headOnly, req, res)
    return
  }

  let fileStat: Awaited<ReturnType<typeof stat>>
  let resolvedFilePath: string
  try {
    const info = await stat(targetPath)
    if (!info.isFile()) {
      throw new Error('not_a_file')
    }
    const realTarget = await realpath(targetPath)
    if (!isWithinRoot(realWebDir, realTarget)) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }
    fileStat = info
    resolvedFilePath = realTarget
  } catch (err) {
    if (err instanceof HttpError) throw err
    // Fallback to index.html for client-side routes without file extension
    if (!path.extname(cleanRel)) {
      targetPath = path.join(resolvedWebDir, 'index.html')
      fileStat = await stat(targetPath)
      resolvedFilePath = targetPath
    } else {
      throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
    }
  }

  const contentType = staticMimeType(targetPath)
  const isVendorAsset = cleanRel.startsWith('vendor/') && /\.(js|mjs|wasm)$/i.test(targetPath)
  const isMediaAsset = /\.(webp|png|jpe?g|gif|avif|svg|ico|woff2?)$/i.test(targetPath)
  const cacheControl = isVendorAsset
    ? 'public, max-age=86400'
    : isMediaAsset
      ? 'public, max-age=3600'
      : 'no-cache'
  const etag = `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`
  const ifNoneMatch = req.headers['if-none-match']
  const inm = Array.isArray(ifNoneMatch) ? ifNoneMatch[0] : ifNoneMatch
  if (
    typeof inm === 'string' &&
    (inm.trim() === '*' ||
      inm
        .split(',')
        .map((t: string) => t.trim())
        .includes(etag))
  ) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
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
  })
  res.end(headOnly ? undefined : content)
}
