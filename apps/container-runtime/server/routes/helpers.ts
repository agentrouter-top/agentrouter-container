import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { z } from 'zod'
import { EventLaneSchema, SpaceScopeSchema } from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../access-gate.ts'
import type { AuthService, CustomerIdentity } from '../auth.ts'
import type { StoreBusinessSyncReporter } from '../business-sync.ts'
import type { RuntimeConfig } from '../config.ts'
import { convertOfficeFileToPdf } from '../domains/preview/office-preview-service.ts'
import type { AgentPulseWorker } from '../domains/pulse/pulse-worker.ts'
import { HttpError } from '../errors.ts'
import type { ContainerStore, ProjectAccessContext } from '../store.ts'
import { contentDispositionInline } from './streaming.ts'

export {
  contentDisposition,
  contentDispositionInline,
  openSseStream,
  serveByteStreamWithRange,
  serveDocxExportResponse,
} from './streaming.ts'

export interface SseCleanupOptions {
  immediate?: boolean
  restarting?: boolean
  retryMs?: number
  reason?: string
}

export type SseCleanupFn = (options?: boolean | SseCleanupOptions) => void

export interface RouteContext {
  config: RuntimeConfig
  store: ContainerStore
  auth: AuthService
  accessGate: AiAccessGateService
  businessSyncReporter: StoreBusinessSyncReporter
  activeSseCleanups: Set<SseCleanupFn>
  getBuildHash: () => string
  isDraining?: () => boolean
  getUptimeSeconds?: () => number
  isWechatVaultConfigured?: () => boolean
  onOfficeVerifyQueued?: () => void
  agentPulseWorker?: AgentPulseWorker
}

export interface CustomerRouteIdentity {
  identity: CustomerIdentity
  subject: string
  isGuest: boolean
  isOperator: boolean
  isExplicitOperator: boolean
  access: ProjectAccessContext
}

export const DevSessionBodySchema = z.object({
  subject: z.string().trim().min(1).max(128),
  name: z.string().trim().max(128).optional(),
})

export const GrantCreditsBodySchema = z.object({
  subject: z.string().trim().min(1).max(128),
  amountCredits: z.number().int().positive(),
  reason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export const MessageQuoteSchema = z.object({
  fileId: z.string().trim().min(1).max(128),
  filename: z.string().trim().min(1).max(260),
  sectionTitle: z.string().trim().max(300).optional(),
  selectedText: z.string().trim().min(1).max(2000),
  spaceScope: SpaceScopeSchema.optional(),
})

export const PreviewContextMetaSchema = z.object({
  previewProjectId: z.string().trim().min(1).max(128).optional(),
  moduleId: z.string().trim().min(1).max(128).optional(),
  modulePath: z.string().trim().min(1).max(260).optional(),
  sectionTitle: z.string().trim().min(1).max(300).optional(),
})

export const PostCustomerMessageBodySchema = z
  .object({
    body: z.string().max(20_000).default(''),
    format: z.enum(['plain', 'markdown']).default('plain'),
    lane: EventLaneSchema.optional(),
    quote: MessageQuoteSchema.optional(),
    previewProjectId: z.string().trim().min(1).max(128).optional(),
    moduleId: z.string().trim().min(1).max(128).optional(),
    modulePath: z.string().trim().min(1).max(260).optional(),
    sectionTitle: z.string().trim().min(1).max(300).optional(),
    meta: PreviewContextMetaSchema.optional(),
    stagedAnnotationIds: z.array(z.string().min(1).max(128)).max(100).default([]),
    stagedFileIds: z.array(z.string().min(1).max(128)).max(10_000).default([]),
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

export const RedeemInviteBodySchema = z.object({
  code: z.string().trim().min(1).max(64),
})

export const BusinessSyncTriggerBodySchema = z
  .object({
    syncMode: z.enum(['incremental', 'snapshot_backfill']).optional(),
  })
  .default({})

export const DevSimulatedCheckoutBodySchema = z.object({
  projectId: z.string().min(1),
  cardId: z.string().min(1),
  paymentMethod: z.enum(['alipay', 'wxpay']),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export const ReportTelemetryBodySchema = z
  .object({
    backfill: z.boolean().optional(),
  })
  .default({})

export const MAX_VOICE_BYTES = 10 * 1024 * 1024

export const VOICE_MIME_EXT: Record<string, string> = {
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

export async function computeIsGuest(
  ctx: RouteContext,
  identity: CustomerIdentity | null,
): Promise<boolean> {
  if (!identity) return false
  if (ctx.auth.authMode === 'local_account') {
    return (
      identity.subject.startsWith('gst_') && !(await ctx.store.hasCustomerAccount(identity.subject))
    )
  }
  if (ctx.auth.authMode === 'dev_header') {
    return identity.subject.startsWith('gst_')
  }
  return false
}

/**
 * Policy-controlled WeChat & external-ingest bind eligibility:
 * - Always `false` for unauthenticated callers.
 * - Always `true` for authenticated non-guest accounts.
 * - For guest accounts: strictly fail-closed (`false`) unless `WECHAT_ALLOW_FUNDED_PILOT_GUESTS=true`
 *   AND the guest subject holds real funded credits (`balance_credits > 0`) or an active subscription!
 */
export async function isSubjectWechatBindEligible(
  ctx: RouteContext,
  identity: CustomerIdentity | null,
  precomputedIsGuest?: boolean,
): Promise<boolean> {
  if (!identity) return false
  const isGuest = precomputedIsGuest ?? (await computeIsGuest(ctx, identity))
  if (!isGuest) return true
  if (!ctx.config.wechatAllowFundedPilotGuests) return false

  if (typeof ctx.accessGate?.hasFundedBalanceOrActiveSubscription === 'function') {
    const funding = await ctx.accessGate.hasFundedBalanceOrActiveSubscription(identity.subject, '')
    return Boolean(funding.hasCreditBalance || funding.hasActiveSubscription)
  }

  const res = await ctx.store.pool.query(
    `SELECT
       EXISTS (
         SELECT 1 FROM credit_accounts WHERE subject = $1 AND balance_credits > 0
       ) AS has_credit_balance,
       EXISTS (
         SELECT 1 FROM billing_subscriptions s
         INNER JOIN billing_accounts ba ON ba.id = s.billing_account_id
         WHERE s.status = 'active' AND s.period_end > NOW()
           AND ba.type = 'personal' AND ba.wallet_subject = $1
       ) AS has_active_subscription`,
    [identity.subject],
  )
  return Boolean(res.rows[0]?.has_credit_balance || res.rows[0]?.has_active_subscription)
}

export function resolveWechatVaultConfigured(ctx: RouteContext): boolean {
  if (typeof ctx.isWechatVaultConfigured === 'function') {
    return ctx.isWechatVaultConfigured()
  }
  const extCfg = ctx.config.externalIngest
  if (extCfg?.masterKey?.trim()) return true
  const isProd = extCfg?.isProduction ?? process.env.NODE_ENV === 'production'
  return !isProd && ctx.auth.authMode !== 'oidc'
}

export function extractExecutorHeaders(req: IncomingMessage): {
  workerId?: string
  executorId?: string
  activeRuns?: number
  maxConcurrent?: number
  pid?: number
} {
  const workerId = headerStr(req, 'x-worker-id')?.trim() || undefined
  const executorId =
    workerId ||
    headerStr(req, 'x-executor-id')?.trim() ||
    headerStr(req, 'x-agent-id')?.trim() ||
    undefined
  const activeRaw = headerStr(req, 'x-executor-active-runs')?.trim()
  const maxRaw = headerStr(req, 'x-executor-max-concurrent')?.trim()
  const pidRaw = headerStr(req, 'x-executor-pid')?.trim()
  const activeNum = activeRaw !== undefined && activeRaw !== '' ? Number(activeRaw) : NaN
  const maxNum = maxRaw !== undefined && maxRaw !== '' ? Number(maxRaw) : NaN
  const pidNum = pidRaw !== undefined && pidRaw !== '' ? Number(pidRaw) : NaN
  return {
    ...(workerId ? { workerId } : {}),
    ...(executorId ? { executorId } : {}),
    ...(Number.isInteger(activeNum) && activeNum >= 0 ? { activeRuns: activeNum } : {}),
    ...(Number.isInteger(maxNum) && maxNum > 0 ? { maxConcurrent: maxNum } : {}),
    ...(Number.isInteger(pidNum) && pidNum > 0 && pidNum <= 4_194_304 ? { pid: pidNum } : {}),
  }
}

export function extractLeaseEpochHeader(req: IncomingMessage): number | undefined {
  const raw = headerStr(req, 'x-lease-epoch')?.trim()
  if (raw === undefined || raw === '') return undefined
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(
      400,
      'invalid_lease_epoch',
      `Invalid X-Lease-Epoch header "${raw}" (expected non-negative integer)`,
    )
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new HttpError(
      400,
      'invalid_lease_epoch',
      `Invalid X-Lease-Epoch header "${raw}" (expected safe non-negative integer)`,
    )
  }
  return num
}

export function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

export function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'invalid_path_param', 'Malformed URI component')
  }
}

export function decodeHeaderValue(raw: string): string {
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function parseTrafficQuery(url: URL): { projectId?: string; days?: number } {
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

export function parseAnnotationQuery(url: URL): Record<string, string> {
  const query: Record<string, string> = {}
  const targetId = url.searchParams.get('targetId')?.trim()
  const status = url.searchParams.get('status')?.trim()
  const batchId = url.searchParams.get('batchId')?.trim()
  if (targetId) query.targetId = targetId
  if (status) query.status = status
  if (batchId) query.batchId = batchId
  return query
}

export function parseCursor(url: URL, req: IncomingMessage): number {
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

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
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
  const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

export async function readJsonBodyWithBytes(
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

export async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const { body } = await readJsonBodyWithBytes(req, maxBytes)
  return body
}

export function parseTagsValue(raw: string | undefined): string[] | undefined {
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

export async function readSpaceUploadPayload(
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

export const JSON_GZIP_THRESHOLD_BYTES = 1024

function acceptsGzipEncoding(req: IncomingMessage | undefined): boolean {
  const raw = req?.headers?.['accept-encoding']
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

function hasHeaderCaseInsensitive(
  headers: Record<string, string | string[]> | undefined,
  targetLower: string,
): boolean {
  if (!headers) return false
  return Object.keys(headers).some((k) => k.toLowerCase() === targetLower)
}

function mergeVaryAcceptEncoding(
  headers: Record<string, string | string[]>,
): Record<string, string | string[]> {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'vary')
  if (!existingKey) {
    headers.Vary = 'Accept-Encoding'
    return headers
  }
  const existingVal = headers[existingKey]
  const raw = Array.isArray(existingVal) ? existingVal.join(', ') : String(existingVal ?? '')
  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  if (!tokens.some((t) => t.toLowerCase() === 'accept-encoding' || t === '*')) {
    tokens.push('Accept-Encoding')
    headers[existingKey] = tokens.join(', ')
  }
  return headers
}

function prepareJsonResponseBody(
  res: ServerResponse,
  rawBody: Buffer,
  extraHeaders?: Record<string, string | string[]>,
): { wireBody: Buffer; headers: Record<string, string | string[]> } {
  const headers: Record<string, string | string[]> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  }
  const hasExplicitCacheControl =
    hasHeaderCaseInsensitive(extraHeaders, 'cache-control') ||
    (typeof res.getHeader === 'function' && res.getHeader('Cache-Control') !== undefined)
  if (!hasExplicitCacheControl) {
    headers['Cache-Control'] = 'private, no-store'
  }
  const req = (res as ServerResponse & { req?: IncomingMessage }).req
  const alreadyEncoded = hasHeaderCaseInsensitive(extraHeaders, 'content-encoding')
  const shouldCompress =
    !alreadyEncoded && rawBody.byteLength > JSON_GZIP_THRESHOLD_BYTES && acceptsGzipEncoding(req)

  if (rawBody.byteLength > JSON_GZIP_THRESHOLD_BYTES && !alreadyEncoded) {
    mergeVaryAcceptEncoding(headers)
  }

  if (shouldCompress) {
    const wireBody = gzipSync(rawBody, { level: 6 })
    headers['Content-Encoding'] = 'gzip'
    headers['Content-Length'] = String(wireBody.byteLength)
    return { wireBody, headers }
  }

  headers['Content-Length'] = String(rawBody.byteLength)
  return { wireBody: rawBody, headers }
}

export async function sendJsonAndMeter(
  res: ServerResponse,
  status: number,
  payload: unknown,
  onBeforeSend: (bytesOut: number) => Promise<void>,
  extraHeaders?: Record<string, string | string[]>,
): Promise<number> {
  const rawBody = Buffer.from(JSON.stringify(payload))
  await onBeforeSend(rawBody.byteLength)
  const { wireBody, headers } = prepareJsonResponseBody(res, rawBody, extraHeaders)
  res.writeHead(status, headers)
  res.end(wireBody)
  return wireBody.byteLength
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): number {
  const rawBody = Buffer.from(JSON.stringify(payload))
  const { wireBody, headers } = prepareJsonResponseBody(res, rawBody, extraHeaders)
  res.writeHead(status, headers)
  res.end(wireBody)
  return wireBody.byteLength
}

export async function serveOfficePreviewPdfResponse(
  res: ServerResponse,
  method: string,
  config: RuntimeConfig,
  meta: { filename: string; mimeType: string; sha256: string },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const { pdfBytes, cacheStatus, pdfFilename } = await convertOfficeFileToPdf({
    fileBytes: bytes,
    filename: meta.filename,
    mimeType: meta.mimeType,
    sha256: meta.sha256,
    cacheDir: config.storageDir,
    gotenbergUrl: config.officePreviewGotenbergUrl,
    timeoutMs: config.officePreviewTimeoutMs,
    maxBytes: config.officePreviewMaxBytes,
  })
  const outBytes = method === 'HEAD' ? 0 : pdfBytes.byteLength
  if (onBeforeSend && outBytes > 0) {
    await onBeforeSend(outBytes)
  }
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': String(pdfBytes.byteLength),
    'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': contentDispositionInline(pdfFilename),
    'X-Content-Type-Options': 'nosniff',
    'X-Preview-Cache': cacheStatus,
  })
  res.end(method === 'HEAD' ? undefined : Buffer.from(pdfBytes))
  return outBytes
}

const SAFE_HTTP_HOST_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/

export function resolveRequestBaseUrl(req: IncomingMessage): string {
  const rawProto = headerStr(req, 'x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'http'
  const fwdHost = headerStr(req, 'x-forwarded-host')?.split(',')[0]?.trim()
  const directHost = req.headers.host?.trim()
  const host =
    (fwdHost && SAFE_HTTP_HOST_RE.test(fwdHost) ? fwdHost : null) ||
    (directHost && SAFE_HTTP_HOST_RE.test(directHost) ? directHost : null) ||
    '127.0.0.1:3000'
  return `${proto}://${host}`
}

export function resolveClientIp(req: IncomingMessage): string {
  const xff = headerStr(req, 'x-forwarded-for')?.split(',')[0]?.trim()
  if (xff) return xff
  const realIp = headerStr(req, 'x-real-ip')?.trim()
  if (realIp) return realIp
  return req.socket?.remoteAddress || '127.0.0.1'
}

export function staticMimeType(filePath: string): string {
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
    case '.map':
      return 'application/json; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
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
