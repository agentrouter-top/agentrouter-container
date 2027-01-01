import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { EventLaneSchema, SpaceScopeSchema } from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../access-gate.ts'
import type { AuthService, CustomerIdentity } from '../auth.ts'
import type { StoreBusinessSyncReporter } from '../business-sync.ts'
import type { RuntimeConfig } from '../config.ts'
import { convertOfficeFileToPdf } from '../domains/preview/office-preview-service.ts'
import type { ExternalCredentialVault } from '../domains/external-ingest/credential-vault.ts'
import type { AgentPulseWorker } from '../domains/pulse/pulse-worker.ts'
import type { VoiceLiveSessionStore } from '../domains/voice/live/session-store.ts'
import { HttpError } from '../errors.ts'
import type { ContainerStore, ProjectAccessContext } from '../store.ts'
import { headerStr } from './http-io-helpers.ts'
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
  getCredentialVault?: () => ExternalCredentialVault | undefined
  onOfficeVerifyQueued?: () => void
  agentPulseWorker?: AgentPulseWorker
  voiceLiveSessionStore?: VoiceLiveSessionStore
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
    replyToSeq: z.number().int().positive().optional(),
    replyToExcerpt: z.string().trim().min(1).max(240).optional(),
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

export {
  JSON_GZIP_THRESHOLD_BYTES,
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  parseAnnotationQuery,
  parseCursor,
  parseTagsValue,
  parseTrafficQuery,
  readJsonBody,
  readJsonBodyWithBytes,
  readRawBody,
  readSpaceUploadPayload,
  sendJson,
  sendJsonAndMeter,
  staticMimeType,
} from './http-io-helpers.ts'

export {
  ipMatchesCidr,
  isTrustedProxyPeer,
  normalizeIpAddress,
  parseCidr,
  resolveClientIp,
  resolveProxyTrustPolicy,
  resolveRequestBaseUrl,
  type ParsedCidr,
  type ProxyTrustOptions,
  type ProxyTrustPolicy,
} from './proxy-trust.ts'
