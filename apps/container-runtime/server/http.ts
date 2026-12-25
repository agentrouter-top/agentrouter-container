// Thin HTTP server entrypoint composing domain route modules under `./routes/*`
// and hardened static Web UI serving (supporting nested `web/styles/**/*.css` with strict path-traversal defense).
import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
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

// ---- Hardened Static Web UI Serving (supports nested `web/styles/**/*.css` with strict traversal checks) -

function isWithinRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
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
