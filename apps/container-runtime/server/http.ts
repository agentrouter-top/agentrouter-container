import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { ZodError, z } from 'zod'
import {
  ABP_PROTOCOL_VERSION,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  estimateContainerPricing,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import type { AuthService } from './auth.ts'
import type { RuntimeConfig } from './config.ts'
import { HttpError } from './errors.ts'
import type { ContainerStore } from './store.ts'

const DevSessionBodySchema = z.object({
  subject: z.string().trim().min(1).max(128),
  name: z.string().trim().max(128).optional(),
})

const GrantCreditsBodySchema = z.object({
  subject: z.string().trim().min(1).max(128),
  amountCredits: z.number().int().positive(),
  reason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

const PostCustomerMessageBodySchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  format: z.enum(['plain', 'markdown']).default('plain'),
  attachments: z
    .array(
      z.object({
        fileId: z.string().min(1),
        filename: z.string().min(1),
        mimeType: z.string().min(1),
        bytes: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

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
}): ContainerRuntimeServer {
  const { config, store, auth } = options
  const activeSseCleanups = new Set<() => void>()
  let boundUrl: string | null = null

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

      if (pathname.startsWith('/api/bridge/v1')) {
        auth.requireBridgeAuth(req)
        await routeBridge(method, pathname, url, req, res)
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
        await serveStaticWeb(pathname, method === 'HEAD', res)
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
        sendJson(res, err.status, {
          error: { code: err.code, message: err.message, details: err.details },
        })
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

  // ---- ABP v1 Bridge Routes ------------------------------------------------------------------------------

  async function routeBridge(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/bridge/v1/catalog') {
      sendJson(res, 200, {
        protocolVersion: ABP_PROTOCOL_VERSION,
        catalog: config.catalog,
        container: config.container,
      })
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
      const statusParam = url.searchParams.get('status')
      const statuses = statusParam
        ? (statusParam.split(',').filter(Boolean) as ProjectStatus[])
        : null
      const limit = Number(url.searchParams.get('limit') ?? '50')
      const projects = await store.listProjectsForBridge(statuses, Number.isFinite(limit) ? limit : 50)
      sendJson(res, 200, { projects })
      return
    }

    const match = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!match) {
      throw new HttpError(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(match[1]!)
    const rest = match[2] ?? ''

    if (method === 'POST' && rest === '/claim') {
      const result = await store.claimProject(projectId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/heartbeat') {
      const result = await store.heartbeatProject(projectId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && rest === '/sandbox') {
      const manifest = await store.getSandboxManifest(projectId)
      sendJson(res, 200, manifest)
      return
    }

    const fileContentMatch =
      rest.match(/^\/sandbox\/files\/([^/]+)\/content$/) ??
      rest.match(/^\/files\/([^/]+)\/(?:content|download)$/)
    if (method === 'GET' && fileContentMatch) {
      const fileId = decodePathParam(fileContentMatch[1]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId)
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Sha256': meta.sha256,
        'Content-Disposition': contentDisposition(meta.filename),
      })
      res.end(Buffer.from(bytes))
      return
    }

    if (method === 'POST' && (rest === '/sandbox/files' || rest === '/files')) {
      const bytes = await readRawBody(req, config.maxUploadBytes)
      const area = SandboxAreaSchema.parse(headerStr(req, 'x-sandbox-area') ?? 'deliverables')
      const relPath = SafeRelativePathSchema.parse(
        decodeHeaderValue(headerStr(req, 'x-sandbox-path') ?? ''),
      )
      const filename =
        decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '') ||
        relPath.split('/').pop() ||
        'file'
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const versionHeader = headerStr(req, 'x-sandbox-version')
      const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

      const meta = await store.uploadFile({
        projectId,
        area,
        relativePath: relPath,
        filename,
        mimeType,
        version: versionHeader ? decodeHeaderValue(versionHeader) : undefined,
        uploadedBy: 'agent',
        data: bytes,
        expectedSha256,
      })

      sendJson(res, 201, {
        file: {
          ...meta,
          downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
        },
      })
      return
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = parseCursor(url, req)
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const page = await store.getEvents(projectId, {
        afterSeq,
        limit: Number.isFinite(limit) ? limit : 100,
      })
      sendJson(res, 200, page)
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      await store.getProjectOrThrow(projectId)
      const afterSeq = parseCursor(url, req)
      openSseStream(projectId, afterSeq, req, res)
      return
    }

    if (method === 'POST' && rest === '/events') {
      const agentId = headerStr(req, 'x-agent-id')
      const result = await store.postAgentEvent(projectId, agentId, await readJsonBody(req))
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'POST' && rest === '/deliverables') {
      const agentId = headerStr(req, 'x-agent-id')
      const result = await store.publishDeliverables(projectId, agentId, await readJsonBody(req))
      sendJson(res, 201, result)
      return
    }

    if (method === 'POST' && rest === '/vault-proposals') {
      const agentId = headerStr(req, 'x-agent-id')
      const result = await store.proposeVault(projectId, agentId, await readJsonBody(req))
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    throw new HttpError(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
  }

  // ---- Customer Container Routes -------------------------------------------------------------------------

  async function routeCustomer(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/container/v1/definition') {
      sendJson(res, 200, {
        container: config.container,
        catalog: config.catalog,
        pricingEstimate: estimateContainerPricing(config.container, config.catalog),
      })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/me') {
      const identity = await auth.resolveCustomerIdentity(req)
      sendJson(res, 200, {
        authenticated: Boolean(identity),
        subject: identity?.subject ?? null,
        name: identity?.name ?? null,
        authMode: auth.authMode,
        oidcLoginUrl: auth.getOidcLoginUrl(),
      })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/session') {
      if (auth.authMode !== 'dev_header') {
        throw new HttpError(
          403,
          'dev_session_disabled',
          'Direct session creation is only enabled when AUTH_MODE=dev_header',
        )
      }
      const body = DevSessionBodySchema.parse(await readJsonBody(req))
      const setCookie = auth.createSessionCookieHeader(body.subject, body.name)
      sendJson(
        res,
        200,
        {
          authenticated: true,
          subject: body.subject,
          name: body.name ?? body.subject,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/logout') {
      sendJson(res, 200, { authenticated: false }, { 'Set-Cookie': auth.clearSessionCookieHeader() })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/auth/oidc/login') {
      const { redirectUrl, setCookie } = await auth.buildOidcLoginRedirect(req)
      res.writeHead(302, {
        Location: redirectUrl,
        'Set-Cookie': setCookie,
      })
      res.end()
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/auth/oidc/callback') {
      const code = url.searchParams.get('code') ?? ''
      const state = url.searchParams.get('state') ?? ''
      if (!code || !state) {
        throw new HttpError(400, 'invalid_oidc_callback', 'Missing code or state parameter')
      }
      const { setCookies } = await auth.handleOidcCallback(req, code, state)
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': setCookies,
      })
      res.end()
      return
    }

    // Admin / pilot credit grant endpoint (guarded by ADMIN_TOKEN or BRIDGE_TOKEN)
    if (method === 'POST' && pathname === '/api/container/v1/credits/grant') {
      auth.requireAdminOrBridgeAuth(req)
      const body = GrantCreditsBodySchema.parse(await readJsonBody(req))
      const result = await store.grantCredits(body)
      sendJson(res, 201, result)
      return
    }

    // Credit top-up: gated behind admin/bridge auth by default; customer self-topup only when
    // AUTH_MODE=dev_header AND ALLOW_DEV_SELF_TOPUP=true.
    if (method === 'POST' && pathname === '/api/container/v1/credits/topup') {
      const allowSelfTopup = auth.authMode === 'dev_header' && config.allowDevSelfTopup
      if (!allowSelfTopup) {
        auth.requireAdminOrBridgeAuth(req)
        const rawBody = (await readJsonBody(req)) as Record<string, unknown>
        const bodySubject = typeof rawBody.subject === 'string' ? rawBody.subject.trim() : ''
        const fallbackIdentity = bodySubject ? null : await auth.resolveCustomerIdentity(req)
        const targetSubject = bodySubject || fallbackIdentity?.subject || ''
        if (!targetSubject) {
          throw new HttpError(400, 'invalid_subject', 'subject is required for credit top-up')
        }
        const result = await store.topUpCredits(targetSubject, rawBody)
        sendJson(res, 201, result)
        return
      }
      const identity = await auth.requireCustomerIdentity(req)
      const result = await store.topUpCredits(identity.subject, await readJsonBody(req))
      sendJson(res, 201, result)
      return
    }

    // All remaining customer endpoints require an authenticated subject
    const identity = await auth.requireCustomerIdentity(req)
    const subject = identity.subject

    if (method === 'GET' && pathname === '/api/container/v1/credits') {
      sendJson(res, 200, await store.getCreditStatus(subject))
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/vault/profiles') {
      sendJson(res, 200, { profiles: await store.listVaultProfiles(subject) })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/vault/profiles') {
      const profile = await store.createVaultProfile(subject, await readJsonBody(req))
      sendJson(res, 201, { profile })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/vault/items') {
      const profileId = url.searchParams.get('profileId') ?? undefined
      sendJson(res, 200, { items: await store.listVaultItems(subject, profileId) })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/vault/items') {
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const profileId =
        typeof rawBody.profileId === 'string' && rawBody.profileId.trim()
          ? rawBody.profileId.trim()
          : undefined
      const item = await store.createVaultItem(subject, profileId, rawBody)
      sendJson(res, 201, { item })
      return
    }

    const vaultProfileMatch = pathname.match(/^\/api\/container\/v1\/vault\/profiles\/([^/]+)(\/items)?$/)
    if (vaultProfileMatch) {
      const profileId = decodePathParam(vaultProfileMatch[1]!)
      const isItems = vaultProfileMatch[2] === '/items'
      if (method === 'GET' && !isItems) {
        sendJson(res, 200, await store.getVaultProfileWithItems(subject, profileId))
        return
      }
      if (method === 'POST' && isItems) {
        const item = await store.createVaultItem(subject, profileId, await readJsonBody(req))
        sendJson(res, 201, { item })
        return
      }
    }

    if (method === 'GET' && pathname === '/api/container/v1/projects') {
      sendJson(res, 200, { projects: await store.listProjectsBySubject(subject) })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/projects') {
      const project = await store.createProject(subject, await readJsonBody(req))
      sendJson(res, 201, { project })
      return
    }

    const projectMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!projectMatch) {
      throw new HttpError(404, 'not_found', `Customer route not found: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(projectMatch[1]!)
    const rest = projectMatch[2] ?? ''

    if (method === 'GET' && rest === '') {
      const project = await store.getProjectOrThrow(projectId, subject)
      const files = await store.listProjectFiles(projectId, subject)
      const eventsPage = await store.getEvents(projectId, {
        afterSeq: 0,
        limit: 200,
        expectedSubject: subject,
      })
      sendJson(res, 200, { project, files, events: eventsPage.events })
      return
    }

    if (method === 'GET' && rest === '/files') {
      const files = await store.listProjectFiles(projectId, subject)
      sendJson(res, 200, { files })
      return
    }

    if (method === 'POST' && rest === '/files') {
      const bytes = await readRawBody(req, config.maxUploadBytes)
      const relPath = SafeRelativePathSchema.parse(
        decodeHeaderValue(headerStr(req, 'x-sandbox-path') ?? '') || 'input.bin',
      )
      const filename =
        decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '') ||
        relPath.split('/').pop() ||
        'input.bin'
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

      const file = await store.uploadFile({
        projectId,
        expectedSubject: subject,
        area: 'inputs',
        relativePath: relPath,
        filename,
        mimeType,
        uploadedBy: 'customer',
        data: bytes,
        expectedSha256,
      })
      sendJson(res, 201, { file })
      return
    }

    const fileDownloadMatch = rest.match(/^\/files\/([^/]+)\/download$/)
    if (method === 'GET' && fileDownloadMatch) {
      const fileId = decodePathParam(fileDownloadMatch[1]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId, subject)
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Sha256': meta.sha256,
        'Content-Disposition': contentDisposition(meta.filename),
      })
      res.end(Buffer.from(bytes))
      return
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = parseCursor(url, req)
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const page = await store.getEvents(projectId, {
        afterSeq,
        limit: Number.isFinite(limit) ? limit : 100,
        expectedSubject: subject,
      })
      sendJson(res, 200, page)
      return
    }

    if (method === 'POST' && rest === '/events') {
      const body = PostCustomerMessageBodySchema.parse(await readJsonBody(req))
      const result = await store.postCustomerMessage(projectId, subject, identity.name, body)
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      await store.getProjectOrThrow(projectId, subject)
      const afterSeq = parseCursor(url, req)
      openSseStream(projectId, afterSeq, req, res)
      return
    }

    const cardRespondMatch = rest.match(/^\/cards\/([^/]+)\/respond$/)
    if (method === 'POST' && cardRespondMatch) {
      const cardId = decodePathParam(cardRespondMatch[1]!)
      const result = await store.respondToCard(projectId, cardId, subject, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'DELETE' && rest === '/purge') {
      const result = await store.purgeProject(projectId, subject)
      sendJson(res, 200, result)
      return
    }

    throw new HttpError(404, 'not_found', `Customer route not found: ${method} ${pathname}`)
  }

  // ---- Durable SSE Event Stream (DB cursor polling + instant in-process wakeup + 15s keepalive) ----------

  function openSseStream(
    projectId: string,
    initialAfterSeq: number,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    })
    res.write(`: connected ${projectId}\n\n`)

    let lastSentSeq = Math.max(0, initialAfterSeq)
    let closed = false
    let draining = false
    let drainRequested = false

    const drain = async () => {
      if (closed) return
      if (draining) {
        drainRequested = true
        return
      }
      draining = true
      try {
        while (!closed) {
          drainRequested = false
          const page = await store.getEvents(projectId, { afterSeq: lastSentSeq, limit: 100 })
          for (const evt of page.events) {
            if (closed) break
            if (evt.seq > lastSentSeq) {
              lastSentSeq = evt.seq
              res.write(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
            }
          }
          if (!page.hasMore && !drainRequested) {
            break
          }
        }
      } catch {
        // Transient DB errors will retry on the next poll tick unless closed.
      } finally {
        draining = false
      }
    }

    const onNudge = () => {
      void drain()
    }
    const eventChannel = `project:${projectId}`
    store.eventsBus.on(eventChannel, onNudge)

    const pollTimer = setInterval(() => {
      void drain()
    }, config.ssePollIntervalMs)
    pollTimer.unref?.()

    const keepaliveTimer = setInterval(() => {
      if (closed) return
      try {
        res.write(': keepalive\n\n')
      } catch {
        cleanup()
      }
    }, config.sseKeepaliveIntervalMs)
    keepaliveTimer.unref?.()

    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(pollTimer)
      clearInterval(keepaliveTimer)
      store.eventsBus.off(eventChannel, onNudge)
      activeSseCleanups.delete(cleanup)
      try {
        res.end()
      } catch {
        // ignore
      }
    }

    activeSseCleanups.add(cleanup)
    req.on('close', cleanup)
    res.on('close', cleanup)

    void drain()
  }

  // ---- Static Web UI Serving -----------------------------------------------------------------------------

  async function serveStaticWeb(pathname: string, headOnly: boolean, res: ServerResponse): Promise<void> {
    const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
    const resolvedWebDir = path.resolve(config.webDir)
    let targetPath = path.resolve(resolvedWebDir, cleanRel)

    if (!targetPath.startsWith(resolvedWebDir + path.sep) && targetPath !== resolvedWebDir) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }

    let content: Buffer
    try {
      content = await readFile(targetPath)
    } catch {
      // Fallback to index.html for client-side routes without file extension
      if (!path.extname(cleanRel)) {
        targetPath = path.join(resolvedWebDir, 'index.html')
        content = await readFile(targetPath)
      } else {
        throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
      }
    }

    const contentType = staticMimeType(targetPath)
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(content.byteLength),
      'Cache-Control': 'no-cache',
    })
    res.end(headOnly ? undefined : content)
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
      const displayHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address
      boundUrl = `http://${displayHost}:${addr.port}`
      return boundUrl
    },
    stop: async () => {
      for (const cleanup of [...activeSseCleanups]) {
        cleanup()
      }
      activeSseCleanups.clear()
      if (!boundUrl) return
      boundUrl = null
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ---- HTTP Helpers ----------------------------------------------------------------------------------------

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'invalid_path_param', 'Malformed URI component')
  }
}

function decodeHeaderValue(raw: string): string {
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function parseCursor(url: URL, req: IncomingMessage): number {
  const candidates = [
    url.searchParams.get('afterSeq'),
    url.searchParams.get('cursor'),
    headerStr(req, 'last-event-id'),
  ]
  let maxVal = 0
  for (const raw of candidates) {
    if (!raw) continue
    const n = Number(raw)
    if (Number.isFinite(n) && n > maxVal) {
      maxVal = Math.floor(n)
    }
  }
  return maxVal
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.byteLength
    if (total > maxBytes) {
      throw new HttpError(413, 'payload_too_large', `Request body exceeds maximum size (${maxBytes} bytes)`)
    }
    chunks.push(buf)
  }
  const combined = Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req, 2 * 1024 * 1024)
  if (raw.byteLength === 0) return {}
  try {
    return JSON.parse(Buffer.from(raw).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON')
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    ...extraHeaders,
  })
  res.end(body)
}

function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

function staticMimeType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.png':
      return 'image/png'
    case '.ico':
      return 'image/x-icon'
    default:
      return 'application/octet-stream'
  }
}
