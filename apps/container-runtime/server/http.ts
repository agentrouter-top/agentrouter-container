import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { ZodError, z } from 'zod'
import {
  ABP_PROTOCOL_VERSION,
  EventLaneSchema,
  ModelTokenRequestSchema,
  SafeRelativePathSchema,
  SandboxAreaSchema,
  SignalEnvelopeSchema,
  SpaceScopeSchema,
  estimateContainerPricing,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import { AiAccessGateService } from './access-gate.ts'
import { isAuthorizedOperator, type AuthService, type CustomerIdentity } from './auth.ts'
import { StoreBusinessSyncReporter } from './business-sync.ts'
import type { RuntimeConfig } from './config.ts'
import {
  buildExportDocxFilename,
  extractMarkdownTitle,
  isDocxFile,
  isMarkdownOrTextFile,
  markdownToDocxBuffer,
} from './docx-export.ts'
import { HttpError } from './errors.ts'
import {
  CreateTopUpOrderBodySchema,
  buildEpayCheckoutUrl,
  epayMoneyCents,
  epayVerify,
} from './payment.ts'
import { verifyWebhookSignature } from './signals.ts'
import type { ContainerStore, ProjectAccessContext } from './store.ts'
import { flushTelemetryOutbox, getTelemetrySummary, isTelemetryConfigured } from './telemetry.ts'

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

const MessageQuoteSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
  filename: z.string().trim().min(1).max(260),
  sectionTitle: z.string().trim().max(300).optional(),
  selectedText: z.string().trim().min(1).max(2000),
  spaceScope: SpaceScopeSchema.optional(),
})

const PostCustomerMessageBodySchema = z
  .object({
    body: z.string().max(20_000).default(''),
    format: z.enum(['plain', 'markdown']).default('plain'),
    lane: EventLaneSchema.optional(),
    quote: MessageQuoteSchema.optional(),
    stagedAnnotationIds: z.array(z.string().min(1).max(128)).max(100).default([]),
    stagedFileIds: z.array(z.string().min(1).max(128)).max(100).default([]),
    attachments: z
      .array(
        z.object({
          fileId: z.string().min(1),
          filename: z.string().min(1),
          mimeType: z.string().min(1),
          bytes: z.number().int().nonnegative(),
          kind: z.enum(['file', 'voice']).optional(),
          durationMs: z.number().int().nonnegative().optional(),
        }),
      )
      .default([]),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .refine(
    (data) =>
      data.body.trim().length > 0 ||
      data.attachments.length > 0 ||
      data.stagedAnnotationIds.length > 0 ||
      data.stagedFileIds.length > 0,
    {
      message: 'Message body, attachment, or staged context is required',
    },
  )

const RedeemInviteBodySchema = z.object({
  code: z.string().trim().min(1).max(64),
})

const BusinessSyncTriggerBodySchema = z
  .object({
    syncMode: z.enum(['incremental', 'snapshot_backfill']).optional(),
  })
  .default({})

const DevSimulatedCheckoutBodySchema = z.object({
  projectId: z.string().min(1),
  cardId: z.string().min(1),
  paymentMethod: z.enum(['alipay', 'wxpay']),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

const ReportTelemetryBodySchema = z
  .object({
    backfill: z.boolean().optional(),
  })
  .default({})

const MAX_VOICE_BYTES = 10 * 1024 * 1024

const VOICE_MIME_EXT: Record<string, string> = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/mp4a-latm': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/x-mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/x-wav': '.wav',
  'audio/aac': '.aac',
  'audio/x-aac': '.aac',
  'audio/opus': '.opus',
  'audio/flac': '.flac',
}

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
        await handleRedeemInvite(req, res)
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
        const rawReqPath = (req.url ?? '/').split('?')[0] ?? '/'
        await serveStaticWeb(pathname, rawReqPath, method === 'HEAD', res)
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

    if (method === 'GET' && pathname === '/api/bridge/v1/agent-profile') {
      sendJson(res, 200, config.agentProfile)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/telemetry') {
      const summary = await getTelemetrySummary(store.pool, config)
      sendJson(res, 200, summary)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/telemetry/traffic') {
      const trafficSummary = await store.getProjectTrafficSummary(parseTrafficQuery(url))
      sendJson(res, 200, trafficSummary)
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

    const bridgeSpaceFileMatch = pathname.match(/^\/api\/bridge\/v1\/spaces\/files\/([^/]+)\/content$/)
    if (method === 'GET' && bridgeSpaceFileMatch) {
      const fileId = decodePathParam(bridgeSpaceFileMatch[1]!)
      const { meta, bytes } = await store.getSpaceFileForBridge(fileId)
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Sha256': meta.sha256,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition(meta.filename),
      })
      res.end(Buffer.from(bytes))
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

    if (method === 'POST' && rest === '/release') {
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const agentIdHeader = headerStr(req, 'x-agent-id')?.trim()
      const payload =
        rawBody && typeof rawBody === 'object' && !('agentId' in rawBody) && agentIdHeader
          ? { ...rawBody, agentId: agentIdHeader }
          : rawBody
      const result = await store.releaseProject(projectId, payload)
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && rest === '/sandbox') {
      const manifest = await store.getSandboxManifest(projectId)
      await sendJsonAndMeter(res, 200, manifest, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
      )
      return
    }

    if (method === 'GET' && rest === '/spaces') {
      const spaces = await store.getProjectSpacesForBridge(projectId)
      await sendJsonAndMeter(res, 200, spaces, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
      )
      return
    }

    if (method === 'POST' && rest === '/spaces/promote') {
      const result = await store.promoteProjectFileFromBridge(
        projectId,
        await readJsonBody(req),
        config.maxUploadBytes,
      )
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    const spaceTextReadMatch = rest.match(/^\/space\/files\/([^/]+)\/text$/)
    if (method === 'GET' && spaceTextReadMatch) {
      const fileId = decodePathParam(spaceTextReadMatch[1]!)
      const startLineRaw = url.searchParams.get('startLine')
      const endLineRaw = url.searchParams.get('endLine')
      const startLine = startLineRaw ? Number(startLineRaw) : undefined
      const endLine = endLineRaw ? Number(endLineRaw) : undefined
      const result = await store.readCloudSpaceTextFile(projectId, fileId, {
        ...(startLine !== undefined && Number.isFinite(startLine) ? { startLine } : {}),
        ...(endLine !== undefined && Number.isFinite(endLine) ? { endLine } : {}),
      })
      await sendJsonAndMeter(res, 200, result, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
      )
      return
    }

    if (method === 'PUT' && rest === '/space/files') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
      const result = await store.writeCloudSpaceTextFile(
        projectId,
        agentId,
        rawBody,
        config.maxUploadBytes,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
      sendJson(res, result.created ? 201 : 200, result)
      return
    }

    const spaceTextPatchMatch = rest.match(/^\/space\/files\/([^/]+)$/)
    if (method === 'PATCH' && spaceTextPatchMatch) {
      const fileId = decodePathParam(spaceTextPatchMatch[1]!)
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
      const result = await store.patchCloudSpaceTextFile(
        projectId,
        fileId,
        agentId,
        rawBody,
        config.maxUploadBytes,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    const fileContentMatch =
      rest.match(/^\/sandbox\/files\/([^/]+)\/content$/) ??
      rest.match(/^\/files\/([^/]+)\/(?:content|download)$/)
    if (method === 'GET' && fileContentMatch) {
      const fileId = decodePathParam(fileContentMatch[1]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId)
      await store.recordProjectTrafficAsync(projectId, { fileBytesOut: bytes.byteLength })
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

      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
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
      await sendJsonAndMeter(res, 200, page, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesOut: outBytes }),
      )
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      await store.getProjectOrThrow(projectId)
      const afterSeq = parseCursor(url, req)
      openSseStream(projectId, afterSeq, req, res)
      return
    }

    if (method === 'POST' && rest === '/events') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.postAgentEvent(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      const k = result.event.payload.kind
      if (k === 'text' || k === 'card' || k === 'annotation_resolution') {
        accessGate.clearTurnInFlight(projectId)
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'POST' && rest === '/deliverables') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.publishDeliverables(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      accessGate.clearTurnInFlight(projectId)
      businessSyncReporter.notifyMutation()
      sendJson(res, 201, result)
      return
    }

    if (method === 'POST' && rest === '/vault-proposals') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.proposeVault(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'POST' && rest === '/unlock-upload') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await store.unlockUpload(projectId, agentId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/studio-status') {
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.updateStudioStatus(projectId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      if (result.studioStatus.state === 'idle') {
        accessGate.clearTurnInFlight(projectId)
      }
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/approval-receipt') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await store.recordApprovalReceipt(projectId, agentId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/usage') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.reportProjectUsage(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      businessSyncReporter.notifyMutation()
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'GET' && rest === '/annotations') {
      const result = await store.listAnnotations(projectId, parseAnnotationQuery(url))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/annotations/resolve') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.resolveAnnotationsAsBridge(
        projectId,
        agentId,
        rawBody,
      )
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    const bridgeAnnotationPatchMatch = rest.match(/^\/annotations\/([^/]+)$/)
    if (method === 'PATCH' && bridgeAnnotationPatchMatch) {
      const annotationId = decodePathParam(bridgeAnnotationPatchMatch[1]!)
      const result = await store.updateAnnotationAsBridge(
        projectId,
        annotationId,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return
    }

    throw new HttpError(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
  }

  async function computeIsGuest(identity: CustomerIdentity | null): Promise<boolean> {
    if (!identity) return false
    if (auth.authMode === 'local_account') {
      return (
        identity.subject.startsWith('gst_') && !(await store.hasCustomerAccount(identity.subject))
      )
    }
    if (auth.authMode === 'dev_header') {
      return identity.subject.startsWith('gst_')
    }
    return false
  }

  async function handleRedeemInvite(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const identity = await auth.requireCustomerIdentity(req)
    const isGuest = await computeIsGuest(identity)
    const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects)
    const body = RedeemInviteBodySchema.parse(await readJsonBody(req))
    const redeemed = await accessGate.redeemInviteCode(identity.subject, body.code)
    const isExplicitOperator = Boolean(
      identity && !isGuest && config.operatorSubjects.includes(identity.subject),
    )
    const aiAccess = await accessGate.evaluateAccess({
      subject: identity.subject,
      isGuest,
      isOperator: isExplicitOperator,
    })
    sendJson(res, 200, { ...redeemed, aiAccess })
  }

  // ---- Customer Container Routes -------------------------------------------------------------------------

  async function routeCustomer(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'POST' && pathname === '/api/container/v1/signals/intake') {
      const rawBytes = await readRawBody(req, 1024 * 1024)
      const rawBody = Buffer.from(rawBytes).toString('utf8')
      const verified = verifyWebhookSignature({
        rawBody,
        timestamp: headerStr(req, 'x-agentrouter-timestamp'),
        eventId: headerStr(req, 'x-agentrouter-event-id'),
        signature: headerStr(req, 'x-agentrouter-signature'),
        secret: config.signalIntake.webhookSecret,
        replayWindowSeconds: config.signalIntake.replayWindowSeconds,
      })

      let parsedJson: unknown
      try {
        parsedJson = rawBody.length > 0 ? JSON.parse(rawBody) : {}
      } catch {
        throw new HttpError(400, 'invalid_json', 'Signal webhook body must be valid JSON')
      }

      const envelope = SignalEnvelopeSchema.parse(parsedJson)
      if (envelope.event_id !== verified.eventId) {
        throw new HttpError(
          400,
          'event_id_mismatch',
          'X-AgentRouter-Event-Id header does not match payload.event_id',
        )
      }
      if (envelope.schema_version !== 'v1') {
        throw new HttpError(400, 'unsupported_schema_version', 'Only schema_version="v1" is supported')
      }

      const outcome = await store.ingestSignal(envelope)
      sendJson(res, outcome.status, outcome.body)
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/definition') {
      sendJson(res, 200, {
        container: config.container,
        catalog: config.catalog,
        pricingEstimate: estimateContainerPricing(config.container, config.catalog),
      })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/catalog') {
      sendJson(res, 200, {
        protocolVersion: ABP_PROTOCOL_VERSION,
        catalog: config.catalog,
        container: config.container,
        pricingEstimate: estimateContainerPricing(config.container, config.catalog),
      })
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/me') {
      const identity = await auth.resolveCustomerIdentity(req)
      const isGuest = await computeIsGuest(identity)
      const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects)
      const isExplicitOperator = Boolean(
        identity && !isGuest && config.operatorSubjects.includes(identity.subject),
      )
      const aiAccess = await accessGate.evaluateAccess({
        subject: identity?.subject ?? null,
        isGuest,
        isOperator: isExplicitOperator,
      })
      sendJson(res, 200, {
        authenticated: Boolean(identity),
        subject: identity?.subject ?? null,
        name: identity?.name ?? null,
        isGuest,
        isOperator,
        aiAccess,
        workspaceAccess: store.getWorkspaceAccess(),
        authMode: auth.authMode,
        oidcLoginUrl: auth.getOidcLoginUrl(),
      })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/redeem-invite') {
      await handleRedeemInvite(req, res)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/guest') {
      if (auth.authMode !== 'local_account' && auth.authMode !== 'dev_header') {
        throw new HttpError(
          403,
          'guest_disabled',
          'Guest sessions are only enabled in local_account or dev_header mode',
        )
      }
      const existing = await auth.resolveCustomerIdentity(req)
      if (existing) {
        sendJson(res, 200, {
          authenticated: true,
          subject: existing.subject,
          name: existing.name,
          isGuest: await computeIsGuest(existing),
          authMode: auth.authMode,
        })
        return
      }
      const guestSubject = `gst_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const guestName = '访客客户'
      await store.ensurePersonalBillingAccount(guestSubject, guestName)
      const setCookie = auth.createSessionCookieHeader(guestSubject, guestName)
      sendJson(
        res,
        201,
        {
          authenticated: true,
          subject: guestSubject,
          name: guestName,
          isGuest: true,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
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

    if (method === 'POST' && pathname === '/api/container/v1/auth/register') {
      if (auth.authMode !== 'local_account') {
        throw new HttpError(
          403,
          'local_account_disabled',
          'Local account registration is only enabled when AUTH_MODE=local_account',
        )
      }
      const existing = await auth.resolveCustomerIdentity(req)
      const guestSubject =
        existing?.source === 'session_cookie' && existing.subject.startsWith('gst_')
          ? existing.subject
          : null
      const account = await store.registerLocalAccount(await readJsonBody(req), guestSubject)
      await store.ensurePersonalBillingAccount(account.subject, account.name)
      const setCookie = auth.createSessionCookieHeader(account.subject, account.name)
      sendJson(
        res,
        201,
        {
          authenticated: true,
          subject: account.subject,
          username: account.username,
          name: account.name,
          isGuest: false,
          authMode: auth.authMode,
        },
        { 'Set-Cookie': setCookie },
      )
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/auth/login') {
      if (auth.authMode !== 'local_account') {
        throw new HttpError(
          403,
          'local_account_disabled',
          'Local account login is only enabled when AUTH_MODE=local_account',
        )
      }
      const account = await store.loginLocalAccount(await readJsonBody(req))
      const setCookie = auth.createSessionCookieHeader(account.subject, account.name)
      sendJson(
        res,
        200,
        {
          authenticated: true,
          subject: account.subject,
          username: account.username,
          name: account.name,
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

    if (method === 'POST' && pathname === '/api/container/v1/model-tokens') {
      if (!auth.isBridgeRequest(req)) {
        await auth.requireCustomerIdentity(req)
      }
      const body = ModelTokenRequestSchema.parse(await readJsonBody(req))
      const modelComputeEnabled = config.container.primitives.some(
        (p) => p.id === 'model_compute' && p.enabled,
      )
      if (!modelComputeEnabled) {
        throw new HttpError(
          403,
          'primitive_disabled',
          'Primitive "model_compute" is disabled for this container',
        )
      }
      if (!config.modelGateway) {
        throw new HttpError(
          503,
          'model_compute_not_configured',
          'Model compute gateway is not configured on this runtime',
        )
      }
      if (
        body.model &&
        config.modelGateway.allowedModels.length > 0 &&
        !config.modelGateway.allowedModels.includes(body.model)
      ) {
        throw new HttpError(
          403,
          'model_not_allowed',
          `Requested model "${body.model}" is not in allowedModels`,
        )
      }
      sendJson(res, 200, {
        baseUrl: config.modelGateway.baseUrl,
        apiKey: config.modelGateway.apiKey,
        allowedModels: config.modelGateway.allowedModels,
      })
      return
    }

    // Unauthenticated Epay asynchronous gateway callback (verified via MD5 signature + timingSafeEqual)
    if (method === 'GET' && pathname === '/api/container/v1/payments/epay/notify') {
      if (!config.epay) {
        throw new HttpError(503, 'epay_not_configured', 'Epay gateway is not configured')
      }
      const query: Record<string, string> = {}
      for (const [k, v] of url.searchParams.entries()) {
        query[k] = v
      }
      if (!epayVerify(query, config.epay.key)) {
        throw new HttpError(400, 'invalid_signature', 'Epay callback signature verification failed')
      }
      if (query.pid !== config.epay.pid) {
        throw new HttpError(400, 'invalid_pid', 'Epay merchant pid mismatch')
      }
      if (query.trade_status !== 'TRADE_SUCCESS') {
        throw new HttpError(400, 'invalid_trade_status', 'Epay trade_status is not TRADE_SUCCESS')
      }
      const outTradeNo = query.out_trade_no?.trim() ?? ''
      const paidFen = epayMoneyCents(query.money ?? '')
      if (!outTradeNo || paidFen === null) {
        throw new HttpError(400, 'invalid_notify_params', 'Missing out_trade_no or invalid money')
      }

      await store.completeEpayTopUpOrder({
        outTradeNo,
        paidFen,
        tradeNo: query.trade_no?.trim() || undefined,
      })

      const okBody = Buffer.from('success', 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(okBody.byteLength),
      })
      res.end(okBody)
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

    // Admin / bridge project quota bonus grant endpoint (guarded by ADMIN_TOKEN or BRIDGE_TOKEN)
    const quotaGrantMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)\/quota-grant$/)
    if (method === 'POST' && quotaGrantMatch) {
      auth.requireAdminOrBridgeAuth(req)
      const projectId = decodePathParam(quotaGrantMatch[1]!)
      const result = await store.grantProjectQuotaBonus(projectId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    // Admin / bridge Studio Shared Space management (customers receive 403 forbidden)
    if (method === 'POST' && pathname === '/api/container/v1/spaces/studio/files') {
      if (!auth.isAdminOrBridgeRequest(req)) {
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
      return
    }

    const studioSpaceDeleteMatch = pathname.match(/^\/api\/container\/v1\/spaces\/studio\/files\/([^/]+)$/)
    if (method === 'DELETE' && studioSpaceDeleteMatch) {
      if (!auth.isAdminOrBridgeRequest(req)) {
        const customer = await auth.resolveCustomerIdentity(req)
        if (customer) {
          throw new HttpError(403, 'forbidden', 'Studio shared space is read-only for customers')
        }
        throw new HttpError(401, 'unauthorized', 'Admin or Bridge token required')
      }
      const fileId = decodePathParam(studioSpaceDeleteMatch[1]!)
      const result = await store.deleteStudioSpaceFile(fileId)
      sendJson(res, 200, result)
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

    // Unified organization wallet top-up: supports admin/bridge grant OR org owner/admin dev simulated top-up
    const orgTopUpMatch = pathname.match(/^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/topup$/)
    if (method === 'POST' && orgTopUpMatch) {
      const orgId = decodePathParam(orgTopUpMatch[1]!)
      const isAdminOrBridge = auth.isAdminOrBridgeRequest(req)
      const caller = isAdminOrBridge ? await auth.resolveCustomerIdentity(req) : await auth.requireCustomerIdentity(req)
      const allowSimulated =
        config.allowDevSimulatedPayment ||
        (auth.authMode === 'dev_header' && config.allowDevSelfTopup)
      const result = await store.topUpOrganization(orgId, {
        callerSubject: caller?.subject ?? null,
        isAdminOrBridge,
        allowSimulated,
        rawBody: await readJsonBody(req),
      })
      sendJson(res, 201, result)
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/telemetry/summary') {
      auth.requireAdminOrBridgeAuth(req)
      const summary = await getTelemetrySummary(store.pool, config)
      sendJson(res, 200, summary)
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/telemetry/traffic') {
      auth.requireAdminOrBridgeAuth(req)
      const trafficSummary = await store.getProjectTrafficSummary(parseTrafficQuery(url))
      sendJson(res, 200, trafficSummary)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/telemetry/report') {
      auth.requireAdminOrBridgeAuth(req)
      const body = ReportTelemetryBodySchema.parse(await readJsonBody(req))
      if (!isTelemetryConfigured(config)) {
        throw new HttpError(
          503,
          'telemetry_not_configured',
          'Store telemetry URL, token, or project ID is not configured',
        )
      }
      const result = await flushTelemetryOutbox(store.pool, config, {
        backfill: body.backfill,
      })
      sendJson(res, result.ok ? 200 : 502, result)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/telemetry/business-sync') {
      auth.requireAdminOrBridgeAuth(req)
      const body = BusinessSyncTriggerBodySchema.parse(await readJsonBody(req))
      if (!businessSyncReporter.isConfigured()) {
        throw new HttpError(
          503,
          'business_sync_not_configured',
          'Store telemetry URL, token, or project ID is not configured',
        )
      }
      const result = await businessSyncReporter.syncNow({ syncMode: body.syncMode })
      sendJson(res, result.ok ? 200 : 502, result)
      return
    }

    // All remaining customer endpoints require an authenticated subject
    const identity = await auth.requireCustomerIdentity(req)
    const subject = identity.subject
    const isGuest = await computeIsGuest(identity)
    const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects)
    const isExplicitOperator = Boolean(!isGuest && config.operatorSubjects.includes(subject))
    const access: ProjectAccessContext = { subject, isOperator, isGuest }

    if (method === 'GET' && pathname === '/api/container/v1/credits') {
      const status = await store.getCreditStatus(subject, identity.name)
      sendJson(res, 200, {
        ...status,
        topupConfig: {
          epayEnabled: Boolean(config.epay),
          allowDevSelfTopup: auth.authMode === 'dev_header' && config.allowDevSelfTopup,
          ...(config.allowDevSimulatedPayment ? { allowDevSimulatedPayment: true } : {}),
        },
      })
      return
    }

    // ---- Unified Billing, Monthly Pass & Enterprise Organization Routes -----------------------------------

    if (method === 'GET' && pathname === '/api/container/v1/billing/summary') {
      const summary = await store.getBillingSummary(subject, identity.name)
      sendJson(res, 200, {
        ...summary,
        topupConfig: {
          epayEnabled: Boolean(config.epay),
          allowDevSelfTopup: auth.authMode === 'dev_header' && config.allowDevSelfTopup,
          ...(config.allowDevSimulatedPayment ? { allowDevSimulatedPayment: true } : {}),
        },
      })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/subscriptions') {
      const allowSimulated =
        config.allowDevSimulatedPayment ||
        (auth.authMode === 'dev_header' && config.allowDevSelfTopup)
      const result = await store.subscribeToMonthlyPlan(
        subject,
        identity.name,
        await readJsonBody(req),
        { allowSimulated },
      )
      sendJson(res, 201, result)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/organizations') {
      const result = await store.createOrganization(subject, identity.name, await readJsonBody(req))
      sendJson(res, 201, result)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/context') {
      const result = await store.switchBillingContext(subject, identity.name, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/billing/topup') {
      const allowSimulated =
        config.allowDevSimulatedPayment ||
        (auth.authMode === 'dev_header' && config.allowDevSelfTopup)
      if (!allowSimulated) {
        throw new HttpError(
          403,
          'dev_simulated_payment_disabled',
          'Simulated wallet top-up is disabled on this runtime',
        )
      }
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const billingAccountId =
        typeof rawBody.billingAccountId === 'string' && rawBody.billingAccountId.trim()
          ? rawBody.billingAccountId.trim()
          : null
      const amountCredits = Number(rawBody.amountCredits)
      if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
        throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
      }
      const walletSubject = await store.resolveTopUpWalletSubject(subject, billingAccountId)
      const result = await store.topUpCredits(walletSubject, {
        amountCredits,
        reason:
          typeof rawBody.reason === 'string' && rawBody.reason.trim()
            ? rawBody.reason.trim()
            : '模拟支付充值',
        idempotencyKey:
          typeof rawBody.idempotencyKey === 'string' && rawBody.idempotencyKey.trim()
            ? rawBody.idempotencyKey.trim()
            : `sim_topup_${randomUUID()}`,
      })
      sendJson(res, 201, result)
      return
    }

    const orgMembersMatch = pathname.match(/^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/members$/)
    if (orgMembersMatch) {
      const orgId = decodePathParam(orgMembersMatch[1]!)
      if (method === 'GET') {
        const period = url.searchParams.get('period')?.trim() || undefined
        const result = await store.listOrganizationMembers(subject, orgId, period)
        sendJson(res, 200, result)
        return
      }
      if (method === 'POST') {
        const result = await store.addOrganizationMember(subject, orgId, await readJsonBody(req))
        sendJson(res, 201, result)
        return
      }
    }

    const orgMemberPatchMatch = pathname.match(
      /^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/members\/([^/]+)$/,
    )
    if (method === 'PATCH' && orgMemberPatchMatch) {
      const orgId = decodePathParam(orgMemberPatchMatch[1]!)
      const memberSubject = decodePathParam(orgMemberPatchMatch[2]!)
      const result = await store.updateOrganizationMember(
        subject,
        orgId,
        memberSubject,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return
    }

    const orgUsageMatch = pathname.match(/^\/api\/container\/v1\/billing\/organizations\/([^/]+)\/usage$/)
    if (method === 'GET' && orgUsageMatch) {
      const orgId = decodePathParam(orgUsageMatch[1]!)
      const period = url.searchParams.get('period')?.trim() || undefined
      const result = await store.getOrganizationUsage(subject, orgId, period)
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/payments/dev-simulated/checkout') {
      if (!config.allowDevSimulatedPayment) {
        throw new HttpError(
          403,
          'dev_simulated_payment_disabled',
          'Dev simulated payment is disabled on this runtime',
        )
      }
      const body = DevSimulatedCheckoutBodySchema.parse(await readJsonBody(req))
      const result = await store.devSimulatedCheckout(subject, body)
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/credits/topup-orders') {
      if (!config.epay) {
        throw new HttpError(503, 'epay_not_configured', 'Epay gateway is not configured')
      }
      const body = CreateTopUpOrderBodySchema.parse(await readJsonBody(req))
      const baseOrigin = config.publicBaseUrl || resolveRequestBaseUrl(req)
      const order = await store.createTopUpOrder({
        subject,
        amountYuan: body.amountYuan,
        paymentType: body.paymentType,
        idempotencyKey: body.idempotencyKey,
        buildCheckoutUrl: ({ orderId, outTradeNo, amountFen }) =>
          buildEpayCheckoutUrl({
            epay: config.epay!,
            publicBaseUrl: baseOrigin,
            orderId,
            outTradeNo,
            paymentType: body.paymentType,
            amountFen,
            productName: `${config.container.branding.title} Credits`,
          }),
      })
      sendJson(res, 201, order)
      return
    }

    const topUpOrderMatch = pathname.match(/^\/api\/container\/v1\/credits\/topup-orders\/([^/]+)$/)
    if (method === 'GET' && topUpOrderMatch) {
      const orderId = decodePathParam(topUpOrderMatch[1]!)
      const order = await store.getTopUpOrder(subject, orderId)
      sendJson(res, 200, order)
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

    // ---- Customer Dual-Layer Shared Spaces Routes ---------------------------------------------------------

    if (method === 'GET' && pathname === '/api/container/v1/spaces/shared') {
      const snapshot = await store.listSharedSpaces(subject)
      sendJson(res, 200, snapshot)
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/spaces/shared/files') {
      const uploaded = await readSpaceUploadPayload(req, config.maxUploadBytes)
      const file = await store.uploadSpaceFile({
        scope: 'shared_customer',
        ownerSubject: subject,
        relativePath: uploaded.relativePath,
        filename: uploaded.filename,
        mimeType: uploaded.mimeType,
        uploadedBy: 'customer',
        description: uploaded.description,
        tags: uploaded.tags,
        data: uploaded.data,
        expectedSha256: uploaded.expectedSha256,
        maxFileBytes: config.maxUploadBytes,
      })
      sendJson(res, 201, { file })
      return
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
      return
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
      return
    }

    const sharedDeleteMatch = pathname.match(/^\/api\/container\/v1\/spaces\/shared\/files\/([^/]+)$/)
    if (method === 'DELETE' && sharedDeleteMatch) {
      const fileId = decodePathParam(sharedDeleteMatch[1]!)
      const result = await store.deleteSpaceFileAsCustomer(subject, fileId)
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && pathname === '/api/container/v1/projects') {
      sendJson(res, 200, { projects: await store.listProjectsForAccess(access) })
      return
    }

    if (method === 'POST' && pathname === '/api/container/v1/projects') {
      const created = await store.createProject(access, await readJsonBody(req), identity.name)
      sendJson(
        res,
        201,
        created.starterFile
          ? {
              project: created.project,
              starterFile: created.starterFile,
              openingEvent: created.openingEvent,
            }
          : { project: created.project },
      )
      return
    }

    const projectMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!projectMatch) {
      throw new HttpError(404, 'not_found', `Customer route not found: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(projectMatch[1]!)
    const rest = projectMatch[2] ?? ''

    if (method === 'GET' && rest === '') {
      const project = await store.getProjectOrThrow(projectId, access)
      const files = await store.listProjectFiles(projectId, access)
      const eventsPage = await store.getEvents(projectId, {
        afterSeq: 0,
        limit: 200,
        expectedSubject: access,
      })
      const { annotations } = await store.listAnnotations(projectId, {}, access)
      sendJson(res, 200, { project, files, events: eventsPage.events, annotations })
      return
    }

    if (method === 'GET' && rest === '/annotations') {
      const result = await store.listAnnotations(projectId, parseAnnotationQuery(url), access)
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/annotations') {
      const result = await store.createAnnotation(
        projectId,
        access,
        identity.name,
        await readJsonBody(req),
      )
      sendJson(res, 201, result)
      return
    }

    if (method === 'POST' && rest === '/annotations/batch') {
      const existingProj = await store.getProjectOrThrow(projectId, access)
      await accessGate.assertAiTurnAllowed({
        projectId,
        subject,
        clientIp: resolveClientIp(req),
        isGuest,
        isOperator: isExplicitOperator,
        studioStatus: existingProj.studioStatus,
      })
      const result = await store.createAnnotationBatch(
        projectId,
        access,
        identity.name,
        await readJsonBody(req),
      )
      accessGate.markTurnInFlight(projectId)
      sendJson(res, 201, result)
      return
    }

    const customerAnnotationPatchMatch = rest.match(/^\/annotations\/([^/]+)$/)
    if (method === 'PATCH' && customerAnnotationPatchMatch) {
      const annotationId = decodePathParam(customerAnnotationPatchMatch[1]!)
      const result = await store.updateAnnotationAsCustomer(
        projectId,
        annotationId,
        access,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && rest === '/files') {
      const files = await store.listProjectFiles(projectId, access)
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
        expectedSubject: access,
        area: 'inputs',
        relativePath: relPath,
        filename,
        mimeType,
        uploadedBy: 'customer',
        data: bytes,
        expectedSha256,
      })
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
      sendJson(res, 201, { file })
      return
    }

    if (method === 'POST' && rest === '/voice') {
      const rawMime =
        headerStr(req, 'x-sandbox-mime-type') ?? headerStr(req, 'content-type') ?? ''
      const baseMime = rawMime.split(';')[0]?.trim().toLowerCase() ?? ''
      const ext = VOICE_MIME_EXT[baseMime]
      if (!ext) {
        throw new HttpError(
          400,
          'invalid_audio_type',
          `Unsupported audio MIME type: ${baseMime || 'unknown'}`,
        )
      }
      const bytes = await readRawBody(req, Math.min(config.maxUploadBytes, MAX_VOICE_BYTES))
      if (bytes.byteLength === 0) {
        throw new HttpError(400, 'empty_audio', 'Audio payload cannot be empty')
      }
      // Intentionally ignore X-Sandbox-Path so locked consult projects cannot write arbitrary paths
      const relPath = `voice/${randomUUID()}${ext}`
      const rawFilename = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim()
      const safeFilename =
        (rawFilename ? path.posix.basename(rawFilename.replace(/\\/g, '/')) : '') ||
        `voice-${Date.now()}${ext}`
      const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

      const file = await store.uploadFile({
        projectId,
        expectedSubject: access,
        area: 'inputs',
        relativePath: relPath,
        filename: safeFilename,
        mimeType: baseMime,
        uploadedBy: 'customer',
        data: bytes,
        expectedSha256,
        allowLockedConsultUpload: true,
      })
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
      sendJson(res, 201, { file })
      return
    }

    const filePromoteMatch = rest.match(/^\/files\/([^/]+)\/promote$/)
    if (method === 'POST' && filePromoteMatch) {
      const fileId = decodePathParam(filePromoteMatch[1]!)
      const rawBody = await readJsonBody(req)
      const result = await store.promoteProjectFileToSharedSpace(
        access,
        projectId,
        fileId,
        rawBody,
        { uploadedBy: 'customer', targetScope: 'shared_customer', maxFileBytes: config.maxUploadBytes },
      )
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    const fileExportMatch = rest.match(/^\/files\/([^/]+)\/export$/)
    if ((method === 'GET' || method === 'HEAD') && fileExportMatch) {
      const fileId = decodePathParam(fileExportMatch[1]!)
      const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
      if (format !== 'docx') {
        throw new HttpError(400, 'invalid_export_format', `Unsupported export format: ${format}`)
      }
      // Uses getFileForDownload directly — allowed even when project quota is blocked
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId, access)
      await serveDocxExportResponse(
        res,
        method,
        {
          filename: meta.filename,
          mimeType: meta.mimeType,
          sha256: meta.sha256,
          version: meta.version,
        },
        bytes,
        (outBytes) =>
          outBytes > 0
            ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes })
            : Promise.resolve(),
      )
      return
    }

    const fileDownloadMatch = rest.match(/^\/files\/([^/]+)\/download$/)
    if ((method === 'GET' || method === 'HEAD') && fileDownloadMatch) {
      const fileId = decodePathParam(fileDownloadMatch[1]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId, access)
      await serveByteStreamWithRange(
        req,
        res,
        method,
        url,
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
      return
    }

    const filePutMatch = rest.match(/^\/files\/([^/]+)$/)
    if (method === 'PUT' && filePutMatch) {
      const fileId = decodePathParam(filePutMatch[1]!)
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
      const result = await store.saveWorkingDraftFile(
        projectId,
        fileId,
        access,
        rawBody,
        config.maxUploadBytes,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = parseCursor(url, req)
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const page = await store.getEvents(projectId, {
        afterSeq,
        limit: Number.isFinite(limit) ? limit : 100,
        expectedSubject: access,
      })
      sendJson(res, 200, page)
      return
    }

    if (method === 'POST' && rest === '/events') {
      const parsed = PostCustomerMessageBodySchema.parse(await readJsonBody(req))
      const existingProj = await store.getProjectOrThrow(projectId, access)
      await accessGate.assertAiTurnAllowed({
        projectId,
        subject,
        clientIp: resolveClientIp(req),
        isGuest,
        isOperator: isExplicitOperator,
        studioStatus: existingProj.studioStatus,
      })
      let finalBody = parsed.body
      let finalFormat = parsed.format
      if (
        parsed.quote &&
        !finalBody.includes('【引用修订】') &&
        !finalBody.includes('【引用共享空间】')
      ) {
        const cleanSnippet = parsed.quote.selectedText.replace(/\s+/g, ' ').trim()
        const headerParts = [`文件：${parsed.quote.filename}`]
        if (parsed.quote.sectionTitle) {
          headerParts.push(`章节：${parsed.quote.sectionTitle}`)
        }
        const quoteTag =
          parsed.quote.spaceScope === 'shared_customer' || parsed.quote.spaceScope === 'shared_studio'
            ? '【引用共享空间】'
            : '【引用修订】'
        const quotePrefix = `> ${quoteTag}${headerParts.join('｜')}\n> 原文片段：“${cleanSnippet}”`
        finalBody = finalBody.trim()
          ? `${quotePrefix}\n\n用户修改意见：${finalBody.trim()}`
          : quotePrefix
        finalFormat = 'markdown'
      }
      const result = await store.postCustomerMessage(projectId, access, identity.name, {
        body: finalBody,
        format: finalFormat,
        lane: parsed.lane,
        attachments: parsed.attachments,
        stagedAnnotationIds: parsed.stagedAnnotationIds,
        stagedFileIds: parsed.stagedFileIds,
        idempotencyKey: parsed.idempotencyKey,
      })
      if (!result.deduplicated) {
        accessGate.markTurnInFlight(projectId)
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      await store.getProjectOrThrow(projectId, access)
      const afterSeq = parseCursor(url, req)
      openSseStream(projectId, afterSeq, req, res)
      return
    }

    const cardRespondMatch = rest.match(/^\/cards\/([^/]+)\/respond$/)
    if (method === 'POST' && cardRespondMatch) {
      const cardId = decodePathParam(cardRespondMatch[1]!)
      const rawCardBody = (await readJsonBody(req)) as Record<string, unknown>
      const cardAction = typeof rawCardBody?.action === 'string' ? rawCardBody.action : ''
      if (
        cardAction === 'submit' ||
        cardAction === 'approve' ||
        cardAction === 'request_changes' ||
        cardAction === 'request_revision'
      ) {
        const existingProj = await store.getProjectOrThrow(projectId, access)
        await accessGate.assertAiTurnAllowed({
          projectId,
          subject,
          clientIp: resolveClientIp(req),
          isGuest,
          isOperator,
          studioStatus: existingProj.studioStatus,
        })
      }
      const result = await store.respondToCard(projectId, cardId, access, rawCardBody)
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && rest === '/usage') {
      const usage = await store.getProjectUsage(projectId, access)
      sendJson(res, 200, usage)
      return
    }

    if (method === 'DELETE' && rest === '/purge') {
      const result = await store.purgeProject(projectId, access)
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
    let pendingSseBytesOut = 0
    let sseTrafficTimer: ReturnType<typeof setTimeout> | null = null
    let unregisterDeferredFlush: (() => void) | null = null

    const flushSseTraffic = () => {
      if (sseTrafficTimer) {
        clearTimeout(sseTrafficTimer)
        sseTrafficTimer = null
      }
      if (unregisterDeferredFlush) {
        unregisterDeferredFlush()
        unregisterDeferredFlush = null
      }
      const bytesToFlush = pendingSseBytesOut
      if (bytesToFlush > 0) {
        pendingSseBytesOut = 0
        store.recordProjectTraffic(projectId, { bridgeEventsBytesOut: bytesToFlush })
      }
    }

    const scheduleSseTrafficFlush = (delayMs = 1000) => {
      if (sseTrafficTimer) return
      sseTrafficTimer = setTimeout(() => {
        sseTrafficTimer = null
        flushSseTraffic()
      }, delayMs)
      sseTrafficTimer.unref?.()
    }

    const writeSseFrame = (frame: string) => {
      res.write(frame)
      pendingSseBytesOut += Buffer.byteLength(frame, 'utf8')
      if (!closed) {
        scheduleSseTrafficFlush(1000)
      }
    }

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
              writeSseFrame(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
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
    const onStudioStatus = (studioStatus: unknown) => {
      if (closed) return
      try {
        writeSseFrame(`event: studio_status\ndata: ${JSON.stringify({ projectId, studioStatus })}\n\n`)
      } catch {
        cleanup()
      }
    }
    const onUsageStatus = (usageSummary: unknown) => {
      if (closed) return
      try {
        writeSseFrame(`event: usage_status\ndata: ${JSON.stringify({ projectId, usageSummary })}\n\n`)
      } catch {
        cleanup()
      }
    }
    const onAnnotationEvent = (annotation: unknown) => {
      if (closed) return
      try {
        writeSseFrame(`event: annotation_event\ndata: ${JSON.stringify({ projectId, annotation })}\n\n`)
      } catch {
        cleanup()
      }
    }
    const eventChannel = `project:${projectId}`
    const studioChannel = `studio_status:${projectId}`
    const usageChannel = `usage_status:${projectId}`
    const annotationChannel = `annotation:${projectId}`
    store.eventsBus.on(eventChannel, onNudge)
    store.eventsBus.on(studioChannel, onStudioStatus)
    store.eventsBus.on(usageChannel, onUsageStatus)
    store.eventsBus.on(annotationChannel, onAnnotationEvent)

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

    const cleanup = (immediate = false) => {
      if (closed) return
      closed = true
      clearInterval(pollTimer)
      clearInterval(keepaliveTimer)
      if (immediate) {
        flushSseTraffic()
      } else if (pendingSseBytesOut > 0) {
        if (sseTrafficTimer) {
          clearTimeout(sseTrafficTimer)
          sseTrafficTimer = null
        }
        unregisterDeferredFlush = store.registerDeferredTrafficFlush(flushSseTraffic)
        scheduleSseTrafficFlush(1000)
      }
      store.eventsBus.off(eventChannel, onNudge)
      store.eventsBus.off(studioChannel, onStudioStatus)
      store.eventsBus.off(usageChannel, onUsageStatus)
      store.eventsBus.off(annotationChannel, onAnnotationEvent)
      activeSseCleanups.delete(cleanup)
      try {
        res.end()
      } catch {
        // ignore
      }
    }

    activeSseCleanups.add(cleanup)
    req.on('close', () => cleanup(false))
    res.on('close', () => cleanup(false))

    void drain()
  }

  // ---- Static Web UI Serving -----------------------------------------------------------------------------

  async function serveStaticWeb(
    pathname: string,
    rawReqPath: string,
    headOnly: boolean,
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
    const resolvedWebDir = path.resolve(config.webDir)
    let targetPath = path.resolve(resolvedWebDir, cleanRel)

    if (!targetPath.startsWith(resolvedWebDir + path.sep) && targetPath !== resolvedWebDir) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }
    if (targetPath === resolvedWebDir) {
      targetPath = path.join(resolvedWebDir, 'index.html')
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
    const isVendorAsset = cleanRel.startsWith('vendor/') && /\.(js|mjs|wasm)$/i.test(targetPath)
    const isMediaAsset = /\.(webp|png|jpe?g|gif|avif|svg|ico|woff2?)$/i.test(targetPath)
    const cacheControl = isVendorAsset
      ? 'public, max-age=86400'
      : isMediaAsset
        ? 'public, max-age=3600'
        : 'no-cache'
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(content.byteLength),
      'Cache-Control': cacheControl,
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
        cleanup(true)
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

function parseTrafficQuery(url: URL): { projectId?: string; days?: number } {
  const projectId = url.searchParams.get('projectId')?.trim() || undefined
  const rawDays = url.searchParams.get('days')?.trim()
  let days: number | undefined
  if (rawDays) {
    const parsed = Number(rawDays)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
      throw new HttpError(400, 'invalid_query', 'days must be an integer between 1 and 365')
    }
    days = parsed
  }
  return {
    ...(projectId ? { projectId } : {}),
    ...(days !== undefined ? { days } : {}),
  }
}

function parseAnnotationQuery(url: URL): Record<string, string> {
  const query: Record<string, string> = {}
  const targetId = url.searchParams.get('targetId')?.trim()
  const status = url.searchParams.get('status')?.trim()
  const batchId = url.searchParams.get('batchId')?.trim()
  if (targetId) query.targetId = targetId
  if (status) query.status = status
  if (batchId) query.batchId = batchId
  return query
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

async function readJsonBodyWithBytes(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<{ body: unknown; bytes: number }> {
  const raw = await readRawBody(req, maxBytes)
  if (raw.byteLength === 0) return { body: {}, bytes: 0 }
  try {
    return {
      body: JSON.parse(Buffer.from(raw).toString('utf8')),
      bytes: raw.byteLength,
    }
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON')
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const { body } = await readJsonBodyWithBytes(req, maxBytes)
  return body
}

function parseTagsValue(raw: string | undefined): string[] | undefined {
  if (!raw || !raw.trim()) return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean)
      }
    } catch {
      // fall back to comma split
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

async function readSpaceUploadPayload(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{
  relativePath: string
  filename: string
  mimeType: string
  description?: string
  tags?: string[]
  expectedSha256?: string
  data: Uint8Array
}> {
  const contentType = headerStr(req, 'content-type') ?? ''
  const isMultipart = contentType.toLowerCase().startsWith('multipart/form-data')

  if (isMultipart) {
    // Allow modest multipart header overhead above maxBytes; actual file bytes checked below
    const rawBody = await readRawBody(req, maxBytes + 256 * 1024)
    let form: FormData
    try {
      form = await new Response(Buffer.from(rawBody), {
        headers: { 'content-type': contentType },
      }).formData()
    } catch {
      throw new HttpError(400, 'invalid_multipart', 'Failed to parse multipart/form-data upload')
    }

    const fileEntry = form.get('file')
    if (!fileEntry || typeof fileEntry === 'string') {
      throw new HttpError(400, 'missing_file', 'Multipart upload requires a "file" field')
    }
    const arrayBuf = await fileEntry.arrayBuffer()
    if (arrayBuf.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Uploaded file exceeds maximum size (${maxBytes} bytes)`,
      )
    }
    const data = new Uint8Array(arrayBuf)
    const rawFilenameField = typeof form.get('filename') === 'string' ? String(form.get('filename')).trim() : ''
    const rawPathField = typeof form.get('path') === 'string' ? String(form.get('path')).trim() : ''
    const descField = typeof form.get('description') === 'string' ? String(form.get('description')).trim() : ''
    const tagsField = typeof form.get('tags') === 'string' ? String(form.get('tags')).trim() : ''
    const shaField = typeof form.get('sha256') === 'string' ? String(form.get('sha256')).trim() : ''

    const uploadedName =
      rawFilenameField ||
      (typeof (fileEntry as File).name === 'string' ? (fileEntry as File).name.trim() : '') ||
      (rawPathField ? rawPathField.split('/').pop() ?? '' : '') ||
      'shared-file.bin'
    const relPath = rawPathField || uploadedName
    const mimeType =
      (typeof form.get('mimeType') === 'string' && String(form.get('mimeType')).trim()) ||
      fileEntry.type ||
      'application/octet-stream'

    return {
      relativePath: relPath,
      filename: uploadedName,
      mimeType,
      description: descField || undefined,
      tags: parseTagsValue(tagsField),
      expectedSha256: shaField || headerStr(req, 'x-space-sha256') || headerStr(req, 'x-sandbox-sha256'),
      data,
    }
  }

  // Raw binary upload (mirrors POST /projects/:id/files ergonomics)
  const data = await readRawBody(req, maxBytes)
  const rawPath = decodeHeaderValue(
    headerStr(req, 'x-space-path') ?? headerStr(req, 'x-sandbox-path') ?? '',
  ).trim()
  const rawFilename = decodeHeaderValue(
    headerStr(req, 'x-space-filename') ?? headerStr(req, 'x-sandbox-filename') ?? '',
  ).trim()
  const filename = rawFilename || (rawPath ? rawPath.split('/').pop() ?? '' : '') || 'shared-file.bin'
  const relativePath = rawPath || filename
  const mimeType =
    headerStr(req, 'x-space-mime-type') ??
    headerStr(req, 'x-sandbox-mime-type') ??
    (contentType && !contentType.toLowerCase().startsWith('application/octet-stream')
      ? contentType
      : 'application/octet-stream')
  const description = decodeHeaderValue(headerStr(req, 'x-space-description') ?? '').trim() || undefined
  const tags = parseTagsValue(decodeHeaderValue(headerStr(req, 'x-space-tags') ?? ''))
  const expectedSha256 = headerStr(req, 'x-space-sha256') ?? headerStr(req, 'x-sandbox-sha256')

  return {
    relativePath,
    filename,
    mimeType,
    description,
    tags,
    expectedSha256,
    data,
  }
}

async function serveDocxExportResponse(
  res: ServerResponse,
  method: string,
  meta: { filename: string; mimeType: string; sha256: string; version?: string | null },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

  if (isDocxFile(meta.filename, meta.mimeType)) {
    const outBytes = method === 'HEAD' ? 0 : bytes.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(200, {
      'Content-Type': docxMime,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Sha256': meta.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(meta.filename),
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(bytes))
    return outBytes
  }

  if (isMarkdownOrTextFile(meta.filename, meta.mimeType)) {
    const markdown = Buffer.from(bytes).toString('utf8')
    const title = extractMarkdownTitle(markdown, meta.filename)
    const docxBuf = await markdownToDocxBuffer({
      markdown,
      title,
      version: meta.version ?? undefined,
    })
    const exportName = buildExportDocxFilename(meta.filename)
    const outBytes = method === 'HEAD' ? 0 : docxBuf.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(200, {
      'Content-Type': docxMime,
      'Content-Length': String(docxBuf.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(exportName),
      'Cache-Control': 'no-store',
    })
    res.end(method === 'HEAD' ? undefined : docxBuf)
    return outBytes
  }

  throw new HttpError(
    400,
    'unsupported_export_source',
    `File "${meta.filename}" cannot be exported to Word (.docx)`,
  )
}

async function serveByteStreamWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  url: URL,
  meta: { filename: string; mimeType: string; sha256: string },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const total = bytes.byteLength
  const forceDownload = url.searchParams.get('download') === '1'
  const forceInline = url.searchParams.get('inline') === '1'
  const useInline =
    !forceDownload && (forceInline || meta.mimeType.toLowerCase().startsWith('audio/'))
  const disposition = useInline
    ? contentDispositionInline(meta.filename)
    : contentDisposition(meta.filename)

  const rangeHeader = headerStr(req, 'range')?.trim()
  if (rangeHeader) {
    const rangeMatch = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i)
    if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
      })
      res.end()
      return 0
    }
    const startStr = rangeMatch[1]!
    const endStr = rangeMatch[2]!
    let start: number
    let end: number
    if (!startStr && endStr) {
      const suffix = Number(endStr)
      if (!Number.isInteger(suffix) || suffix <= 0 || total === 0) {
        res.writeHead(416, {
          'Content-Range': `bytes */${total}`,
          'Accept-Ranges': 'bytes',
        })
        res.end()
        return 0
      }
      start = Math.max(0, total - suffix)
      end = total - 1
    } else {
      start = Number(startStr)
      end = endStr ? Number(endStr) : total - 1
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      total === 0 ||
      start < 0 ||
      start >= total ||
      end < start
    ) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
      })
      res.end()
      return 0
    }

    const clampedEnd = Math.min(end, total - 1)
    const slice = bytes.subarray(start, clampedEnd + 1)
    const outBytes = method === 'HEAD' ? 0 : slice.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(206, {
      'Content-Type': meta.mimeType,
      'Content-Length': String(slice.byteLength),
      'Content-Range': `bytes ${start}-${clampedEnd}/${total}`,
      'Accept-Ranges': 'bytes',
      'X-Content-Sha256': meta.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': disposition,
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(slice))
    return outBytes
  }

  const outBytes = method === 'HEAD' ? 0 : total
  if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
  res.writeHead(200, {
    'Content-Type': meta.mimeType,
    'Content-Length': String(total),
    'Accept-Ranges': 'bytes',
    'X-Content-Sha256': meta.sha256,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': disposition,
  })
  res.end(method === 'HEAD' ? undefined : Buffer.from(bytes))
  return outBytes
}

async function sendJsonAndMeter(
  res: ServerResponse,
  status: number,
  payload: unknown,
  onBeforeSend: (bytesOut: number) => Promise<void>,
  extraHeaders?: Record<string, string | string[]>,
): Promise<number> {
  const body = Buffer.from(JSON.stringify(payload))
  await onBeforeSend(body.byteLength)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    ...extraHeaders,
  })
  res.end(body)
  return body.byteLength
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): number {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    ...extraHeaders,
  })
  res.end(body)
  return body.byteLength
}

function resolveRequestBaseUrl(req: IncomingMessage): string {
  const proto = headerStr(req, 'x-forwarded-proto')?.split(',')[0]?.trim() || 'http'
  const host = headerStr(req, 'x-forwarded-host')?.split(',')[0]?.trim() || req.headers.host || '127.0.0.1:3000'
  return `${proto}://${host}`
}

function resolveClientIp(req: IncomingMessage): string {
  const xff = headerStr(req, 'x-forwarded-for')?.split(',')[0]?.trim()
  if (xff) return xff
  const realIp = headerStr(req, 'x-real-ip')?.trim()
  if (realIp) return realIp
  return req.socket?.remoteAddress || '127.0.0.1'
}

function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

function contentDispositionInline(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'media'
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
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
    case '.wasm':
      return 'application/wasm'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.webp':
      return 'image/webp'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.avif':
      return 'image/avif'
    case '.ico':
      return 'image/x-icon'
    case '.woff2':
      return 'font/woff2'
    case '.woff':
      return 'font/woff'
    default:
      return 'application/octet-stream'
  }
}
