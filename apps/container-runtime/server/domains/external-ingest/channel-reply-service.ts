// Outbound External Channel Reply Service (`channel-reply-service.ts`):
// - Strict per-channel tenant ownership (`project.subject === endpoint.ownerSubject`) & `X-Bridge-Project-Id` guard
// - 24h WeChat `context_token` freshness enforcement (`409 external_reply_window_expired`, zero token leakage!)
// - Per-endpoint sliding-window rate limits (`10/min`, `100/day` -> `429`) + 5-min idempotency deduplication
// - PR #98 read-only `live_head` deliverable share-link auto-minting/reuse for `shareArtifactIds` & `shareFileIds`
// - Markdown noise stripping & secret/token scrubbing prior to `wechat-ilink-protocol.ts` `sendMessage`
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import {
  EXTERNAL_INGEST_DEFAULTS,
  ExternalChannelReplyRequestSchema,
  ExternalChannelReplyResponseSchema,
  type ExternalChannelReplyResponse,
  type ExternalChannelSharedLink,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import type { ExternalEndpointRecord } from './connector-types.ts'
import type { ExternalCredentialVault } from './credential-vault.ts'
import {
  parseWechatStoredCredentials,
  type WechatIlinkStoredCredentials,
} from './wechat-ilink-connector.ts'
import type { WechatIlinkProtocolClient } from './wechat-ilink-protocol.ts'

const MAX_CACHE_ENTRIES = 5_000
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const FUTURE_CLOCK_SKEW_MS = 60_000
const MAX_OUTBOUND_WECHAT_CHARS = 3_800

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g

const PROMPT_SPOOF_TAG_RE =
  /<\/?(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_result|agent_mesh_message|external_ingest_hint)\b[^>]*>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi

const SECRET_SCRUB_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s"'`<>)}\]]+/gi,
  /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9._-]{6,}\b/gi,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:ar_brg|ar_adm|ar_op|nap|whsec)_[A-Za-z0-9._-]{4,}\b/gi,
  /\bard1\.[A-Za-z0-9._-]{12,}\b/g,
  /\b(?:DATABASE_URL|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|SESSION_SECRET|BRIDGE_TOKEN|OPERATOR_TOKEN|ADMIN_TOKEN|WEBHOOK_SECRET|EXTERNAL_ENDPOINT_MASTER_KEY|BOT_TOKEN|CONTEXT_TOKEN|PRIVATE_KEY)\s*[:=]\s*[^\s"'`,;)}\]]+/gi,
]

// ---- Pure Text Formatting & Secret Scrubbing -------------------------------------------------------------

/** Strips Markdown syntax noise into crisp plain text suitable for WeChat chat bubbles. */
export function stripMarkdownForWechat(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')
  // Unwrap fenced code blocks while preserving inner content cleanly
  text = text.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_m, inner: string) => inner.trim())
  // Convert markdown images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim())
  // Convert markdown links [label](https://...) -> label (url) or url
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) => {
      const cleanLabel = label.trim()
      const cleanUrl = url.trim()
      return !cleanLabel || cleanLabel === cleanUrl ? cleanUrl : `${cleanLabel} (${cleanUrl})`
    },
  )
  // Strip heading prefixes, blockquotes, horizontal rules, and normalize list bullets
  text = text
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '• ')
  // Unwrap inline code, bold, italic, and strikethrough markers
  text = text
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(?<![A-Za-z0-9*])\*([^*\n]+)\*(?![A-Za-z0-9*])/g, '$1')

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Scrubs secrets, tokens, control/bidi chars, and explicit sensitive values before `sendmessage`. */
export function scrubOutboundWechatText(
  rawText: string,
  extraSecrets: readonly string[] = [],
): { text: string; scrubApplied: boolean } {
  let text = String(rawText ?? '')
  let scrubApplied = false

  CONTROL_AND_BIDI_RE.lastIndex = 0
  if (CONTROL_AND_BIDI_RE.test(text)) {
    scrubApplied = true
    CONTROL_AND_BIDI_RE.lastIndex = 0
    text = text.replace(CONTROL_AND_BIDI_RE, ' ')
  }

  PROMPT_SPOOF_TAG_RE.lastIndex = 0
  if (PROMPT_SPOOF_TAG_RE.test(text)) {
    scrubApplied = true
    PROMPT_SPOOF_TAG_RE.lastIndex = 0
    text = text.replace(PROMPT_SPOOF_TAG_RE, '')
  }

  for (const rawSecret of extraSecrets) {
    const s = typeof rawSecret === 'string' ? rawSecret.trim() : ''
    if (s.length >= 6 && text.includes(s)) {
      scrubApplied = true
      text = text.split(s).join('[REDACTED]')
    }
  }

  for (const re of SECRET_SCRUB_PATTERNS) {
    re.lastIndex = 0
    if (re.test(text)) {
      scrubApplied = true
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED]')
    }
  }

  return { text: text.trim(), scrubApplied }
}

/** Checks whether stored WeChat credentials have a valid, unexpired (< 24h) `context_token`. */
export function isWechatContextTokenFresh(
  creds: WechatIlinkStoredCredentials | null | undefined,
  nowMs: number = Date.now(),
  ttlMs: number = EXTERNAL_INGEST_DEFAULTS.WECHAT_CONTEXT_TOKEN_TTL_MS,
): boolean {
  if (!creds) return false
  if (!creds.bot_token?.trim() || !creds.ilink_user_id?.trim() || !creds.context_token?.trim()) {
    return false
  }
  const updatedRaw = creds.context_token_updated_at?.trim()
  if (!updatedRaw) return false
  const updatedMs = Date.parse(updatedRaw)
  if (!Number.isFinite(updatedMs)) return false
  if (updatedMs > nowMs + FUTURE_CLOCK_SKEW_MS) return false
  return nowMs - updatedMs <= ttlMs
}

// ---- Per-Endpoint Outbound Rate Limiter (`10/min` & `100/day`) -------------------------------------------

export class ChannelReplyRateLimiter {
  private readonly perMinLimit: number
  private readonly perDayLimit: number
  private readonly buckets = new Map<string, number[]>()

  constructor(
    perMinLimit: number = EXTERNAL_INGEST_DEFAULTS.EXTERNAL_REPLY_RATE_LIMIT_PER_MIN,
    perDayLimit: number = EXTERNAL_INGEST_DEFAULTS.EXTERNAL_REPLY_RATE_LIMIT_PER_DAY,
  ) {
    this.perMinLimit = Math.max(1, Math.floor(perMinLimit))
    this.perDayLimit = Math.max(this.perMinLimit, Math.floor(perDayLimit))
  }

  checkAndConsume(endpointId: string, nowMs: number = Date.now()): void {
    const dayCutoff = nowMs - DAY_MS
    const minCutoff = nowMs - MINUTE_MS
    const existing = this.buckets.get(endpointId) ?? []
    const inDay = existing.filter((ts) => ts > dayCutoff)
    const inMin = inDay.filter((ts) => ts > minCutoff)

    if (inMin.length >= this.perMinLimit) {
      const oldest = inMin[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + MINUTE_MS - nowMs) / 1000))
      this.buckets.set(endpointId, inDay)
      throw new HttpError(
        429,
        'external_reply_rate_limited',
        `External channel reply rate limit exceeded (max ${this.perMinLimit} per minute)`,
        { retryAfterSeconds, limit: this.perMinLimit, windowSeconds: 60 },
      )
    }

    if (inDay.length >= this.perDayLimit) {
      const oldest = inDay[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + DAY_MS - nowMs) / 1000))
      this.buckets.set(endpointId, inDay)
      throw new HttpError(
        429,
        'external_reply_daily_limit_exceeded',
        `External channel daily reply limit exceeded (max ${this.perDayLimit} per 24h)`,
        { retryAfterSeconds, limit: this.perDayLimit, windowSeconds: 86_400 },
      )
    }

    inDay.push(nowMs)
    this.buckets.set(endpointId, inDay)

    if (this.buckets.size > MAX_CACHE_ENTRIES) {
      for (const [k, arr] of this.buckets.entries()) {
        if (arr.length === 0 || arr[arr.length - 1]! <= dayCutoff) {
          this.buckets.delete(k)
        }
        if (this.buckets.size <= MAX_CACHE_ENTRIES - 500) break
      }
    }
  }

  reset(): void {
    this.buckets.clear()
  }
}

// ---- Service Implementation ------------------------------------------------------------------------------

interface CachedIdempotentReply {
  expiresAtMs: number
  response: ExternalChannelReplyResponse
}

interface CachedLiveShareEntry {
  shareId: string
  token: string
  sharePath: string
  title: string
  expiresAtMs: number | null
}

export interface ChannelReplyServiceOptions {
  pool: Pool
  store: ContainerStore
  vault: ExternalCredentialVault
  wechatProtocol: WechatIlinkProtocolClient
  getEndpointById: (endpointId: string) => Promise<ExternalEndpointRecord | null>
  onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  rateLimiter?: ChannelReplyRateLimiter
  idempotencyTtlMs?: number
  extraSecrets?: readonly string[]
  now?: () => Date
}

export interface DispatchExternalChannelReplyInput {
  endpointId: string
  rawBody: unknown
  scopedProjectId?: string | null
  publicBaseUrl?: string | null
}

export class ChannelReplyService {
  private readonly pool: Pool
  private readonly store: ContainerStore
  private readonly vault: ExternalCredentialVault
  private readonly wechatProtocol: WechatIlinkProtocolClient
  private readonly getEndpointById: (endpointId: string) => Promise<ExternalEndpointRecord | null>
  private readonly onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  private readonly rateLimiter: ChannelReplyRateLimiter
  private readonly idempotencyTtlMs: number
  private readonly extraSecrets: readonly string[]
  private readonly nowFn: () => Date
  private readonly idempotencyCache = new Map<string, CachedIdempotentReply>()
  private readonly inFlightIdempotency = new Map<string, Promise<ExternalChannelReplyResponse>>()
  private readonly liveShareCache = new Map<string, CachedLiveShareEntry>()

  constructor(options: ChannelReplyServiceOptions) {
    this.pool = options.pool
    this.store = options.store
    this.vault = options.vault
    this.wechatProtocol = options.wechatProtocol
    this.getEndpointById = options.getEndpointById
    this.onStaleToken = options.onStaleToken
    this.rateLimiter = options.rateLimiter ?? new ChannelReplyRateLimiter()
    this.idempotencyTtlMs = Math.max(
      1_000,
      Math.floor(options.idempotencyTtlMs ?? EXTERNAL_INGEST_DEFAULTS.EXTERNAL_REPLY_IDEMPOTENCY_TTL_MS),
    )
    this.extraSecrets = options.extraSecrets ?? []
    this.nowFn = options.now ?? (() => new Date())
  }

  hasValidReplyWindow(endpoint: ExternalEndpointRecord, nowMs: number = this.nowFn().getTime()): boolean {
    if (endpoint.kind !== 'wechat_ilink' || endpoint.status !== 'active') return false
    if (!endpoint.encryptedCredentialsJson) return false
    try {
      const raw = this.vault.decryptEndpointCredentials(endpoint.encryptedCredentialsJson, {
        endpointId: endpoint.id,
        ownerSubject: endpoint.ownerSubject,
        kind: endpoint.kind,
      })
      const creds = parseWechatStoredCredentials(raw, this.wechatProtocol.baseUrl)
      return isWechatContextTokenFresh(creds, nowMs)
    } catch {
      return false
    }
  }

  private pruneIdempotencyCache(nowMs: number): void {
    for (const [k, entry] of this.idempotencyCache.entries()) {
      if (nowMs >= entry.expiresAtMs) this.idempotencyCache.delete(k)
    }
    if (this.idempotencyCache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.idempotencyCache.keys().next().value
      if (oldest) this.idempotencyCache.delete(oldest)
    }
  }

  private async resolveOrMintDeliverableShare(input: {
    projectId: string
    ownerSubject: string
    kind: 'artifact' | 'file'
    sourceId: string
    artifactId: string
    fallbackTitle: string
    publicBaseUrl: string
    nowMs: number
  }): Promise<ExternalChannelSharedLink> {
    const cacheKey = `${input.projectId}:${input.artifactId}`
    const cached = this.liveShareCache.get(cacheKey)
    if (cached && (cached.expiresAtMs === null || cached.expiresAtMs > input.nowMs)) {
      const checkRes = await this.pool.query(
        `SELECT id, title, revoked_at, expires_at
         FROM artifact_share_links
         WHERE id = $1 AND project_id = $2 AND artifact_id = $3 AND version_mode = 'live_head'
         LIMIT 1`,
        [cached.shareId, input.projectId, input.artifactId],
      )
      const row = checkRes.rows[0]
      const stillValid =
        Boolean(row) &&
        !row.revoked_at &&
        (!row.expires_at || Date.parse(String(row.expires_at)) > input.nowMs)
      if (stillValid) {
        const title = String(row.title || cached.title || input.fallbackTitle)
        const url = input.publicBaseUrl ? `${input.publicBaseUrl}${cached.sharePath}` : cached.sharePath
        return {
          kind: input.kind,
          sourceId: input.sourceId,
          artifactId: input.artifactId,
          shareId: cached.shareId,
          title,
          sharePath: cached.sharePath,
          url,
          reused: true,
        }
      }
      this.liveShareCache.delete(cacheKey)
    }

    const sharePolicy = this.store.artifacts.getConfig().sharePolicy
    const versionMode = sharePolicy.allowLiveHead ? 'live_head' : 'locked_snapshot'
    const minted = await this.store.artifactShares.createShare(input.projectId, input.ownerSubject, {
      scope: 'single_artifact',
      artifactId: input.artifactId,
      versionMode,
      allowDownload: sharePolicy.defaultAllowDownload,
    })

    if (versionMode === 'live_head') {
      if (this.liveShareCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = this.liveShareCache.keys().next().value
        if (oldest) this.liveShareCache.delete(oldest)
      }
      this.liveShareCache.set(cacheKey, {
        shareId: minted.share.id,
        token: minted.token,
        sharePath: minted.shareUrl,
        title: minted.share.title,
        expiresAtMs: minted.share.expiresAt ? Date.parse(minted.share.expiresAt) : null,
      })
    }

    const url = input.publicBaseUrl ? `${input.publicBaseUrl}${minted.shareUrl}` : minted.shareUrl
    return {
      kind: input.kind,
      sourceId: input.sourceId,
      artifactId: input.artifactId,
      shareId: minted.share.id,
      title: minted.share.title || input.fallbackTitle,
      sharePath: minted.shareUrl,
      url,
      reused: false,
    }
  }

  private async validateRequestedShareTargets(input: {
    projectId: string
    manualReleaseActive: boolean
    shareArtifactIds: readonly string[]
    shareFileIds: readonly string[]
  }): Promise<Array<{ kind: 'artifact' | 'file'; sourceId: string; artifactId?: string; fileId?: string; title: string }>> {
    const targets: Array<{
      kind: 'artifact' | 'file'
      sourceId: string
      artifactId?: string
      fileId?: string
      title: string
    }> = []
    const seenArtifactIds = new Set<string>()
    const seenFileIds = new Set<string>()

    for (const rawAid of input.shareArtifactIds) {
      const aid = rawAid.trim()
      if (!aid) continue
      const artRes = await this.pool.query(
        `SELECT pa.id, pa.project_id, pa.file_id, pa.title, pa.status, sf.area, sf.deleted_at, sf.purged_at
         FROM project_artifacts pa
         INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
         WHERE pa.id = $1
         LIMIT 1`,
        [aid],
      )
      const row = artRes.rows[0]
      if (!row) {
        throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${aid}`)
      }
      if (String(row.project_id) !== input.projectId) {
        throw new HttpError(403, 'forbidden', `Artifact ${aid} does not belong to project ${input.projectId}`)
      }
      if (String(row.status) !== 'active' || row.deleted_at || row.purged_at) {
        throw new HttpError(404, 'artifact_not_found', `Artifact is no longer active: ${aid}`)
      }
      const area = String(row.area)
      if (area === 'inputs') {
        throw new HttpError(403, 'inputs_not_shareable', '原始输入材料不可直接对外公开分享')
      }
      if (input.manualReleaseActive && area === 'working') {
        throw new HttpError(403, 'working_area_hidden', '人工把关模式下过程文件不可直接对外分享')
      }
      if (!seenArtifactIds.has(aid)) {
        seenArtifactIds.add(aid)
        seenFileIds.add(String(row.file_id))
        targets.push({ kind: 'artifact', sourceId: aid, artifactId: aid, title: String(row.title) })
      }
    }

    for (const rawFid of input.shareFileIds) {
      const fid = rawFid.trim()
      if (!fid || seenFileIds.has(fid)) continue
      const fRes = await this.pool.query(
        `SELECT id, project_id, area, filename, deleted_at, purged_at
         FROM sandbox_files
         WHERE id = $1
         LIMIT 1`,
        [fid],
      )
      const fRow = fRes.rows[0]
      if (!fRow || fRow.deleted_at || fRow.purged_at) {
        throw new HttpError(404, 'file_not_found', `File not found: ${fid}`)
      }
      if (String(fRow.project_id) !== input.projectId) {
        throw new HttpError(403, 'forbidden', `File ${fid} does not belong to project ${input.projectId}`)
      }
      const area = String(fRow.area)
      if (area === 'inputs') {
        throw new HttpError(403, 'inputs_not_shareable', '原始输入材料不可直接对外公开分享')
      }
      if (input.manualReleaseActive && area === 'working') {
        throw new HttpError(403, 'working_area_hidden', '人工把关模式下过程文件不可直接对外分享')
      }
      seenFileIds.add(fid)
      targets.push({ kind: 'file', sourceId: fid, fileId: fid, title: String(fRow.filename) })
    }

    return targets
  }

  private async mintValidatedShareLinks(input: {
    projectId: string
    ownerSubject: string
    targets: ReadonlyArray<{
      kind: 'artifact' | 'file'
      sourceId: string
      artifactId?: string
      fileId?: string
      title: string
    }>
    publicBaseUrl: string
    nowMs: number
  }): Promise<ExternalChannelSharedLink[]> {
    const links: ExternalChannelSharedLink[] = []
    const emittedArtifactIds = new Set<string>()
    for (const t of input.targets) {
      let artifactId = t.artifactId
      let title = t.title
      if (!artifactId && t.fileId) {
        const existingArt = await this.pool.query(
          `SELECT id, title FROM project_artifacts
           WHERE project_id = $1 AND file_id = $2 AND status = 'active'
           LIMIT 1`,
          [input.projectId, t.fileId],
        )
        if (existingArt.rows[0]) {
          artifactId = String(existingArt.rows[0].id)
          title = String(existingArt.rows[0].title)
        } else {
          const upserted = await this.store.artifacts.upsertArtifact(
            input.projectId,
            { fileId: t.fileId },
            { createdBy: 'agent', expectedAccess: input.ownerSubject },
          )
          artifactId = upserted.artifact.id
          title = upserted.artifact.title
        }
      }
      if (!artifactId || emittedArtifactIds.has(artifactId)) continue
      emittedArtifactIds.add(artifactId)
      links.push(
        await this.resolveOrMintDeliverableShare({
          projectId: input.projectId,
          ownerSubject: input.ownerSubject,
          kind: t.kind,
          sourceId: t.sourceId,
          artifactId,
          fallbackTitle: title,
          publicBaseUrl: input.publicBaseUrl,
          nowMs: input.nowMs,
        }),
      )
    }
    return links
  }

  async dispatchReply(input: DispatchExternalChannelReplyInput): Promise<ExternalChannelReplyResponse> {
    const parsed = ExternalChannelReplyRequestSchema.parse(input.rawBody ?? {})

    // 1. Scoped bridge project header guard
    const scopedPid = input.scopedProjectId?.trim() || null
    if (scopedPid && scopedPid !== parsed.projectId) {
      throw new HttpError(
        403,
        'bridge_project_scope_mismatch',
        `Bridge caller scoped to ${scopedPid} cannot reply on behalf of ${parsed.projectId}`,
      )
    }

    // 2. Endpoint & Project existence + strict cross-tenant isolation
    const endpoint = await this.getEndpointById(input.endpointId)
    if (!endpoint) {
      throw new HttpError(404, 'endpoint_not_found', `External endpoint not found: ${input.endpointId}`)
    }
    const project = await this.store.getProjectOrThrow(parsed.projectId)
    if (project.subject !== endpoint.ownerSubject) {
      throw new HttpError(403, 'forbidden', 'External endpoint belongs to a different tenant subject')
    }
    if (endpoint.kind !== 'wechat_ilink') {
      throw new HttpError(
        400,
        'unsupported_external_channel',
        `Outbound reply is not supported for channel kind "${endpoint.kind}"`,
      )
    }
    if (endpoint.status !== 'active') {
      throw new HttpError(
        409,
        'endpoint_not_active',
        `External endpoint ${endpoint.id} is "${endpoint.status}" and cannot send replies`,
      )
    }

    // 3. Decrypt credentials & strictly enforce 24h WeChat `context_token` window (ZERO token leak!)
    const now = this.nowFn()
    const nowMs = now.getTime()
    const rawCreds = endpoint.encryptedCredentialsJson
      ? this.vault.decryptEndpointCredentials(endpoint.encryptedCredentialsJson, {
          endpointId: endpoint.id,
          ownerSubject: endpoint.ownerSubject,
          kind: endpoint.kind,
        })
      : null
    const creds = parseWechatStoredCredentials(rawCreds, this.wechatProtocol.baseUrl)
    if (!creds || !isWechatContextTokenFresh(creds, nowMs)) {
      throw new HttpError(
        409,
        'external_reply_window_expired',
        'WeChat 24-hour reply window has expired or is unavailable',
      )
    }

    // 4. 5-min idempotency deduplication (before consuming rate limit or calling upstream!)
    const idemKey = parsed.idempotencyKey?.trim()
      ? `${endpoint.id}:${project.id}:${parsed.idempotencyKey.trim()}`
      : null
    if (idemKey) {
      this.pruneIdempotencyCache(nowMs)
      const cached = this.idempotencyCache.get(idemKey)
      if (cached && nowMs < cached.expiresAtMs) {
        return { ...cached.response, deduplicated: true }
      }
      const inFlight = this.inFlightIdempotency.get(idemKey)
      if (inFlight) {
        const res = await inFlight
        return { ...res, deduplicated: true }
      }
    }

    const executeSend = async (): Promise<ExternalChannelReplyResponse> => {
      // 5. Read-only ownership & area validation of requested share targets before consuming quota
      const validatedTargets = await this.validateRequestedShareTargets({
        projectId: project.id,
        manualReleaseActive: project.deliveryReleaseMode === 'manual_release',
        shareArtifactIds: parsed.shareArtifactIds ?? [],
        shareFileIds: parsed.shareFileIds ?? [],
      })

      // 6. Per-endpoint outbound rate limit (10/min, 100/day -> 429) BEFORE minting shares or sending
      this.rateLimiter.checkAndConsume(endpoint.id, nowMs)

      // 7. Auto-mint or reuse PR #98 read-only deliverable share links
      const normalizedBaseUrl = input.publicBaseUrl?.trim().replace(/\/+$/, '') || ''
      const sharedLinks = await this.mintValidatedShareLinks({
        projectId: project.id,
        ownerSubject: project.subject,
        targets: validatedTargets,
        publicBaseUrl: normalizedBaseUrl,
        nowMs,
      })

      // 7. Strip Markdown noise & scrub secrets/tokens before `sendmessage`
      const runtimeSecrets = [
        creds.bot_token,
        creds.context_token ?? '',
        creds.ilink_bot_id,
        ...this.extraSecrets,
      ]
      const stripped = stripMarkdownForWechat(parsed.text)
      const scrubbed = scrubOutboundWechatText(stripped, runtimeSecrets)
      const cleanBody = scrubbed.text || '（消息内容已脱敏）'

      let linkSection = ''
      let linkTitleScrubbed = false
      if (sharedLinks.length > 0) {
        const linkLines: string[] = ['', '相关成果链接：']
        for (const item of sharedLinks) {
          const cleanTitle = scrubOutboundWechatText(item.title, runtimeSecrets)
          if (cleanTitle.scrubApplied) linkTitleScrubbed = true
          linkLines.push(`• ${cleanTitle.text || '查看成果'}`, item.url)
        }
        linkSection = linkLines.join('\n')
      }

      const maxBodyChars = Math.max(120, MAX_OUTBOUND_WECHAT_CHARS - linkSection.length)
      const boundedBody =
        cleanBody.length > maxBodyChars ? `${cleanBody.slice(0, maxBodyChars - 1).trimEnd()}…` : cleanBody
      const finalMessageText = `${boundedBody}${linkSection}`

      // 8. Dispatch via `wechat-ilink-protocol.ts` `sendMessage`
      const clientId = idemKey
        ? `xz_rpl_${createHash('sha256').update(idemKey).digest('hex').slice(0, 16)}`
        : undefined
      const sendRes = await this.wechatProtocol.sendMessage({
        botToken: creds.bot_token,
        toUserId: creds.ilink_user_id,
        text: finalMessageText,
        contextToken: creds.context_token!,
        clientId,
        baseUrlOverride: creds.baseurl,
      })

      if (sendRes.staleToken) {
        await this.onStaleToken?.(endpoint, 'ilink_stale_token_-14').catch(() => {})
        throw new HttpError(
          409,
          'external_channel_reauth_required',
          'WeChat channel session has expired and requires re-authorization',
        )
      }
      if (!sendRes.ok) {
        throw new HttpError(
          502,
          'wechat_ilink_send_failed',
          'Failed to deliver reply to WeChat upstream',
          { upstreamRet: sendRes.errcode ?? sendRes.ret },
        )
      }

      const response = ExternalChannelReplyResponseSchema.parse({
        ok: true,
        endpointId: endpoint.id,
        channelKind: endpoint.kind,
        deliveredAt: this.nowFn().toISOString(),
        deduplicated: false,
        scrubApplied: scrubbed.scrubApplied || linkTitleScrubbed,
        sharedLinks,
        textPreviewLength: finalMessageText.length,
      })
      if (idemKey) {
        this.idempotencyCache.set(idemKey, {
          expiresAtMs: nowMs + this.idempotencyTtlMs,
          response,
        })
      }
      return response
    }

    if (!idemKey) {
      return executeSend()
    }
    const promise = executeSend()
    this.inFlightIdempotency.set(idemKey, promise)
    try {
      return await promise
    } finally {
      if (this.inFlightIdempotency.get(idemKey) === promise) {
        this.inFlightIdempotency.delete(idemKey)
      }
    }
  }
}
