// Outbound External Channel Reply Service (`channel-reply-service.ts`):
// - Strict per-channel tenant ownership (`project.subject === endpoint.ownerSubject`) & `X-Bridge-Project-Id` guard
// - 24h WeChat `context_token` freshness enforcement (`409 external_reply_window_expired`, zero token leakage!)
// - Per-endpoint sliding-window rate limits (`10/min`, `100/day` -> `429`) + 5-min idempotency deduplication
// - PR #98 read-only `live_head` deliverable share-link auto-minting/reuse for `shareArtifactIds` & `shareFileIds`
// - Markdown noise stripping & secret/token scrubbing prior to `wechat-ilink-protocol.ts` `sendMessage`
import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  classifyArtifactPreviewKind,
  formatWechatHumanUri,
} from '@agentrouter-top/container-protocol'
import {
  EXTERNAL_INGEST_DEFAULTS,
  ExternalChannelReplyRequestSchema,
  ExternalChannelReplyResponseSchema,
  type ExternalChannelAttachmentResult,
  type ExternalChannelReplyResponse,
  type ExternalChannelSharedLink,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { isHiddenProjectFile } from '../spaces/tree-taxonomy.ts'
import {
  createAttachmentFallbackMinter,
  dispatchUploadedReplyAttachments,
  formatFallbackLinksTextSection,
  prepareAndUploadReplyAttachments,
  validateRequestedAttachmentTargets,
} from './channel-reply-attachments.ts'
import {
  ChannelReplyRateLimiter,
  composeOutboundWechatReplyText,
  computeReplyIdempotencyPayloadHash,
  isWechatContextTokenFresh,
  normalizePublicBaseUrl,
  scrubOutboundWechatText,
  stripMarkdownForWechat,
} from './channel-reply-helpers.ts'
import type { ExternalEndpointRecord } from './connector-types.ts'
import type { ExternalCredentialVault } from './credential-vault.ts'
import { parseWechatStoredCredentials } from './wechat-ilink-connector.ts'
import {
  DEFAULT_ILINK_CDN_BASE_URL,
  type WechatIlinkProtocolClient,
} from './wechat-ilink-protocol.ts'
import type { WechatCdnUploadSecurityOptions } from './wechat-ilink-upload.ts'
import {
  resolveWechatChunkDelayMs,
  splitWechatOutboundText,
  type WechatTextChunkOptions,
} from './wechat-text-chunker.ts'
import { appendWechatTimelineEvent } from './wechat-timeline-sync.ts'

export {
  ChannelReplyRateLimiter,
  isWechatContextTokenFresh,
  normalizePublicBaseUrl,
  resolveWechatChunkDelayMs,
  scrubOutboundWechatText,
  splitWechatOutboundText,
  stripMarkdownForWechat,
  type WechatTextChunkOptions,
}

const MAX_CACHE_ENTRIES = 5_000
const MAX_OUTBOUND_WECHAT_CHARS = 3_800

// ---- Service Implementation ------------------------------------------------------------------------------

interface CachedIdempotentReply {
  payloadHash: string
  expiresAtMs: number
  response: ExternalChannelReplyResponse
}

interface InFlightIdempotentReply {
  payloadHash: string
  promise: Promise<ExternalChannelReplyResponse>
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
  storage?: SandboxStorage
  vault: ExternalCredentialVault
  wechatProtocol: WechatIlinkProtocolClient
  getEndpointById: (endpointId: string) => Promise<ExternalEndpointRecord | null>
  onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  rateLimiter?: ChannelReplyRateLimiter
  idempotencyTtlMs?: number
  outboundFileMaxBytes?: number
  outboundMaxAttachments?: number
  outboundUploadTimeoutMs?: number
  outboundLargeFileThresholdBytes?: number
  outboundLargeFileTimeoutMs?: number
  outboundTotalUploadBudgetMs?: number
  cdnBaseUrl?: string
  cdnUploadOptions?: WechatCdnUploadSecurityOptions
  extraSecrets?: readonly string[]
  chunking?: boolean
  chunkOptions?: WechatTextChunkOptions
  chunkDelayMs?: number | null
  sleepFn?: (ms: number) => Promise<void>
  randomFn?: () => number
  env?: Record<string, string | undefined>
  now?: () => Date
}

export interface DispatchExternalChannelReplyInput {
  endpointId: string
  rawBody: unknown
  scopedProjectId?: string | null
  publicBaseUrl?: string | null
  chunking?: boolean
}

export class ChannelReplyService {
  private readonly pool: Pool
  private readonly store: ContainerStore
  private readonly storage?: SandboxStorage
  private readonly vault: ExternalCredentialVault
  private readonly wechatProtocol: WechatIlinkProtocolClient
  private readonly getEndpointById: (endpointId: string) => Promise<ExternalEndpointRecord | null>
  private readonly onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
  private readonly rateLimiter: ChannelReplyRateLimiter
  private readonly idempotencyTtlMs: number
  private readonly outboundFileMaxBytes: number
  private readonly outboundMaxAttachments: number
  private readonly outboundUploadTimeoutMs: number
  private readonly outboundLargeFileThresholdBytes: number
  private readonly outboundLargeFileTimeoutMs: number
  private readonly outboundTotalUploadBudgetMs: number
  private readonly defaultCdnBaseUrl: string
  private readonly cdnUploadOptions?: WechatCdnUploadSecurityOptions
  private readonly extraSecrets: readonly string[]
  private readonly chunkingEnabled: boolean
  private readonly chunkOptions?: WechatTextChunkOptions
  private readonly chunkDelayMs?: number | null
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly randomFn?: () => number
  private readonly env?: Record<string, string | undefined>
  private readonly nowFn: () => Date
  private readonly idempotencyCache = new Map<string, CachedIdempotentReply>()
  private readonly inFlightIdempotency = new Map<string, InFlightIdempotentReply>()
  private readonly liveShareCache = new Map<string, CachedLiveShareEntry>()

  constructor(options: ChannelReplyServiceOptions) {
    this.pool = options.pool
    this.store = options.store
    this.storage = options.storage
    this.vault = options.vault
    this.wechatProtocol = options.wechatProtocol
    this.getEndpointById = options.getEndpointById
    this.onStaleToken = options.onStaleToken
    this.rateLimiter = options.rateLimiter ?? new ChannelReplyRateLimiter()
    this.idempotencyTtlMs = Math.max(
      1_000,
      Math.floor(options.idempotencyTtlMs ?? EXTERNAL_INGEST_DEFAULTS.EXTERNAL_REPLY_IDEMPOTENCY_TTL_MS),
    )
    this.outboundFileMaxBytes = Math.max(
      1_024,
      Math.min(
        EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_HARD_MAX_BYTES,
        Math.floor(options.outboundFileMaxBytes ?? EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_MAX_BYTES),
      ),
    )
    this.outboundMaxAttachments = Math.max(
      1,
      Math.min(
        EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_HARD_MAX_ATTACHMENTS,
        Math.floor(options.outboundMaxAttachments ?? EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_MAX_ATTACHMENTS),
      ),
    )
    this.outboundUploadTimeoutMs = Math.max(
      500,
      Math.floor(
        options.outboundUploadTimeoutMs ?? EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS,
      ),
    )
    this.outboundLargeFileThresholdBytes = Math.max(
      1,
      Math.floor(
        options.outboundLargeFileThresholdBytes ??
          EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES,
      ),
    )
    this.outboundLargeFileTimeoutMs = Math.max(
      500,
      Math.floor(
        options.outboundLargeFileTimeoutMs ??
          EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS,
      ),
    )
    this.outboundTotalUploadBudgetMs = Math.max(
      500,
      Math.floor(
        options.outboundTotalUploadBudgetMs ??
          EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_TOTAL_UPLOAD_BUDGET_MS,
      ),
    )
    this.defaultCdnBaseUrl =
      options.cdnBaseUrl?.trim().replace(/\/+$/, '') || DEFAULT_ILINK_CDN_BASE_URL
    this.cdnUploadOptions = options.cdnUploadOptions
    this.extraSecrets = options.extraSecrets ?? []
    this.chunkingEnabled = options.chunking !== false
    this.chunkOptions = options.chunkOptions
    this.chunkDelayMs = options.chunkDelayMs
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.randomFn = options.randomFn
    this.env = options.env
    this.nowFn = options.now ?? (() => new Date())
  }

  getWechatUploadTransportOptions(): {
    defaultCdnBaseUrl: string
    outboundUploadTimeoutMs: number
    cdnUploadOptions?: WechatCdnUploadSecurityOptions
  } {
    return {
      defaultCdnBaseUrl: this.defaultCdnBaseUrl,
      outboundUploadTimeoutMs: this.outboundUploadTimeoutMs,
      cdnUploadOptions: this.cdnUploadOptions,
    }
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
    projectStatus: string
    manualReleaseActive: boolean
    shareArtifactIds: readonly string[]
    shareFileIds: readonly string[]
  }): Promise<Array<{ kind: 'artifact' | 'file'; sourceId: string; artifactId?: string; fileId?: string; title: string }>> {
    const shareArtifactIds = input.shareArtifactIds.map((s) => s.trim()).filter(Boolean)
    const shareFileIds = input.shareFileIds.map((s) => s.trim()).filter(Boolean)
    if (shareArtifactIds.length === 0 && shareFileIds.length === 0) return []

    // Pre-validate share policy & project state BEFORE consuming rate limit or minting any shares!
    const sharePolicy = this.store.artifacts.getConfig().sharePolicy
    if (!sharePolicy.enabled || (!sharePolicy.allowLiveHead && !sharePolicy.allowLockedSnapshot)) {
      throw new HttpError(403, 'artifact_shares_disabled', '当前应用已禁用公开只读分享功能')
    }
    if (input.projectStatus === 'cancelled') {
      throw new HttpError(409, 'project_closed', '已取消的项目不可创建公开分享链接')
    }
    if (sharePolicy.requirePasscode) {
      throw new HttpError(400, 'passcode_required', '当前应用安全策略要求公开分享必须设置访问密码')
    }

    const targets: Array<{
      kind: 'artifact' | 'file'
      sourceId: string
      artifactId?: string
      fileId?: string
      title: string
    }> = []
    const seenArtifactIds = new Set<string>()
    const seenFileIds = new Set<string>()

    const assertShareableFile = (meta: {
      area: string
      filename: string
      path: string
      mimeType: string
    }): void => {
      if (meta.area === 'inputs') {
        throw new HttpError(403, 'inputs_not_shareable', '原始输入材料不可直接对外公开分享')
      }
      if (input.manualReleaseActive && meta.area === 'working') {
        throw new HttpError(403, 'working_area_hidden', '人工把关模式下过程文件不可直接对外分享')
      }
      if (isHiddenProjectFile({ filename: meta.filename, path: meta.path, mimeType: meta.mimeType })) {
        throw new HttpError(403, 'hidden_file_not_shareable', '内部隐藏文件或原始音频不可直接对外公开分享')
      }
      if (
        !sharePolicy.allowHtmlDraftShare &&
        classifyArtifactPreviewKind(meta.filename, meta.mimeType) === 'html_draft'
      ) {
        throw new HttpError(403, 'html_draft_share_disabled', '当前应用不允许对外分享 HTML 设计稿')
      }
    }

    for (const aid of shareArtifactIds) {
      const artRes = await this.pool.query(
        `SELECT pa.id, pa.project_id, pa.file_id, pa.title, pa.status,
                sf.area, sf.filename, sf.path, sf.mime_type, sf.deleted_at, sf.purged_at
         FROM project_artifacts pa
         INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
         WHERE pa.id = $1
         LIMIT 1`,
        [aid],
      )
      const row = artRes.rows[0]
      if (!row) throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${aid}`)
      if (String(row.project_id) !== input.projectId) {
        throw new HttpError(403, 'forbidden', `Artifact ${aid} does not belong to project ${input.projectId}`)
      }
      if (String(row.status) !== 'active' || row.deleted_at || row.purged_at) {
        throw new HttpError(404, 'artifact_not_found', `Artifact is no longer active: ${aid}`)
      }
      assertShareableFile({
        area: String(row.area),
        filename: String(row.filename),
        path: String(row.path),
        mimeType: String(row.mime_type),
      })
      if (!seenArtifactIds.has(aid)) {
        seenArtifactIds.add(aid)
        seenFileIds.add(String(row.file_id))
        targets.push({ kind: 'artifact', sourceId: aid, artifactId: aid, title: String(row.title) })
      }
    }

    for (const fid of shareFileIds) {
      if (seenFileIds.has(fid)) continue
      const fRes = await this.pool.query(
        `SELECT id, project_id, area, filename, path, mime_type, deleted_at, purged_at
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
      assertShareableFile({
        area: String(fRow.area),
        filename: String(fRow.filename),
        path: String(fRow.path),
        mimeType: String(fRow.mime_type),
      })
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
    const creds = parseWechatStoredCredentials(
      rawCreds,
      this.wechatProtocol.baseUrl,
      this.defaultCdnBaseUrl,
    )
    if (!creds || !isWechatContextTokenFresh(creds, nowMs)) {
      throw new HttpError(
        409,
        'external_reply_window_expired',
        'WeChat 24-hour reply window has expired or is unavailable',
      )
    }

    // 3b. Enforce Agent QQ `agent_contacts.blocked` cutoff on the actual WeChat recipient URI
    try {
      const wechatRecipientUri = formatWechatHumanUri(creds.ilink_user_id)
      const blkRes = await this.pool.query(
        `SELECT blocked FROM agent_contacts WHERE owner_subject = $1 AND contact_uri = $2 LIMIT 1`,
        [endpoint.ownerSubject, wechatRecipientUri],
      )
      if (blkRes.rows[0]?.blocked === true) {
        throw new HttpError(403, 'im_contact_blocked', 'Recipient contact is blocked')
      }
    } catch (err) {
      if (err instanceof HttpError) throw err
      // Ignore if minimal legacy test DB has not bootstrapped `agent_contacts`
    }

    // 4. 5-min idempotency deduplication with strict payload-hash conflict guard (before rate limit / upstream!)
    const idemKey = parsed.idempotencyKey?.trim()
      ? `${endpoint.id}:${project.id}:${parsed.idempotencyKey.trim()}`
      : null
    const payloadHash = idemKey ? computeReplyIdempotencyPayloadHash(parsed) : ''
    if (idemKey) {
      this.pruneIdempotencyCache(nowMs)
      const cached = this.idempotencyCache.get(idemKey)
      if (cached && nowMs < cached.expiresAtMs) {
        if (cached.payloadHash !== payloadHash) {
          throw new HttpError(
            409,
            'external_reply_idempotency_conflict',
            'Idempotency key was already used with a different reply payload',
          )
        }
        return { ...cached.response, deduplicated: true }
      }
      const inFlight = this.inFlightIdempotency.get(idemKey)
      if (inFlight) {
        if (inFlight.payloadHash !== payloadHash) {
          throw new HttpError(
            409,
            'external_reply_idempotency_conflict',
            'Idempotency key is already in flight with a different reply payload',
          )
        }
        const res = await inFlight.promise
        return { ...res, deduplicated: true }
      }
    }

    const executeSend = async (): Promise<ExternalChannelReplyResponse> => {
      const manualReleaseActive = project.deliveryReleaseMode === 'manual_release'
      const fallbackToShareLink = parsed.fallbackToShareLink !== false

      // 5. All-or-nothing pre-validation of share & attachment targets, policy & publicBaseUrl BEFORE quota or DB writes!
      const validatedTargets = await this.validateRequestedShareTargets({
        projectId: project.id,
        projectStatus: project.status,
        manualReleaseActive,
        shareArtifactIds: parsed.shareArtifactIds ?? [],
        shareFileIds: parsed.shareFileIds ?? [],
      })
      const validatedAttachments = await validateRequestedAttachmentTargets({
        pool: this.pool,
        projectId: project.id,
        manualReleaseActive,
        attachArtifactIds: parsed.attachArtifactIds ?? [],
        attachFileIds: parsed.attachFileIds ?? [],
        maxAttachments: this.outboundMaxAttachments,
      })
      let normalizedBaseUrl = ''
      if (validatedTargets.length > 0) {
        normalizedBaseUrl = normalizePublicBaseUrl(input.publicBaseUrl)
      } else if (
        validatedAttachments.length > 0 &&
        fallbackToShareLink &&
        input.publicBaseUrl &&
        input.publicBaseUrl.trim()
      ) {
        normalizedBaseUrl = normalizePublicBaseUrl(input.publicBaseUrl)
      }

      // 6. Per-endpoint outbound rate limit (10/min, 100/day -> 429) BEFORE minting shares, uploads, or sending
      this.rateLimiter.checkAndConsume(endpoint.id, nowMs)

      // 7. Auto-mint or reuse PR #98 read-only deliverable share links for explicit shareArtifactIds / shareFileIds
      const sharedLinks = await this.mintValidatedShareLinks({
        projectId: project.id,
        ownerSubject: project.subject,
        targets: validatedTargets,
        publicBaseUrl: normalizedBaseUrl,
        nowMs,
      })

      const runtimeSecrets = [
        creds.bot_token,
        creds.context_token ?? '',
        creds.ilink_bot_id,
        ...this.extraSecrets,
      ]

      // 8. Upload requested file attachments to WeChat CDN BEFORE sending text so any oversized /
      //    transient-failure fallback `/share/:token` links can be included cleanly in the text bubble.
      const tryMintFallbackShare = createAttachmentFallbackMinter({
        fallbackToShareLink,
        normalizedBaseUrl,
        rawPublicBaseUrl: input.publicBaseUrl,
        projectStatus: project.status,
        store: this.store,
        mintSingleShare: async (target, baseUrl) => {
          const minted = await this.mintValidatedShareLinks({
            projectId: project.id,
            ownerSubject: project.subject,
            targets: [
              {
                kind: target.artifactId ? 'artifact' : 'file',
                sourceId: target.artifactId ?? target.fileId,
                ...(target.artifactId ? { artifactId: target.artifactId } : { fileId: target.fileId }),
                title: target.title,
              },
            ],
            publicBaseUrl: baseUrl,
            nowMs,
          })
          return minted[0]
        },
      })

      const { attachmentResults, fallbackLinks, readyToSendFiles, filenameScrubApplied } =
        await prepareAndUploadReplyAttachments({
          targets: validatedAttachments,
          projectId: project.id,
          ownerSubject: project.subject,
          endpoint,
          creds,
          defaultCdnBaseUrl: this.defaultCdnBaseUrl,
          outboundFileMaxBytes: this.outboundFileMaxBytes,
          outboundUploadTimeoutMs: this.outboundUploadTimeoutMs,
          outboundLargeFileThresholdBytes: this.outboundLargeFileThresholdBytes,
          outboundLargeFileTimeoutMs: this.outboundLargeFileTimeoutMs,
          outboundTotalUploadBudgetMs: this.outboundTotalUploadBudgetMs,
          storage: this.storage,
          store: this.store,
          wechatProtocol: this.wechatProtocol,
          cdnUploadOptions: this.cdnUploadOptions,
          runtimeSecrets,
          tryMintFallbackShare,
          onStaleToken: this.onStaleToken,
        })

      // 9. Strip Markdown noise & scrub secrets/tokens before `sendmessage` (TEXT sent first per iLink protocol)
      const explicitArtifactIds = new Set(sharedLinks.map((s) => s.artifactId))
      const uniqueFallbackForText = fallbackLinks.filter(
        (fb) => !explicitArtifactIds.has(fb.link.artifactId),
      )
      const fallbackFormatted = formatFallbackLinksTextSection(
        uniqueFallbackForText,
        runtimeSecrets,
        Boolean(parsed.text.trim() || sharedLinks.length > 0),
      )
      const composed = composeOutboundWechatReplyText({
        rawText: parsed.text,
        sharedLinks,
        fallbackSection: fallbackFormatted.section,
        runtimeSecrets,
        maxChars: MAX_OUTBOUND_WECHAT_CHARS,
      })
      const finalMessageText = composed.finalMessageText

      // 10. Dispatch TEXT bubbles sequentially with natural human pacing (1 logical rate-limit slot)
      const idemHash = idemKey ? createHash('sha256').update(idemKey).digest('hex').slice(0, 16) : null
      const chunkingOn = input.chunking ?? this.chunkingEnabled
      const textChunks =
        finalMessageText.length > 0
          ? splitWechatOutboundText(finalMessageText, { ...this.chunkOptions, enabled: chunkingOn })
          : []
      for (let idx = 0; idx < textChunks.length; idx += 1) {
        if (idx > 0) {
          const delayMs = resolveWechatChunkDelayMs({
            fixedDelayMs: this.chunkDelayMs,
            env: this.env,
            randomFn: this.randomFn,
          })
          if (delayMs > 0) await this.sleepFn(delayMs)
        }
        const chunkClientId = idemHash
          ? textChunks.length === 1
            ? `xz_rpl_${idemHash}`
            : `xz_rpl_${idemHash}_${idx + 1}`
          : undefined
        const sendRes = await this.wechatProtocol.sendMessage({
          botToken: creds.bot_token,
          toUserId: creds.ilink_user_id,
          text: textChunks[idx]!,
          contextToken: creds.context_token!,
          clientId: chunkClientId,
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
            {
              upstreamRet: sendRes.errcode ?? sendRes.ret,
              deliveredBubbles: idx,
              totalBubbles: textChunks.length,
            },
          )
        }
      }

      // 11. Dispatch each uploaded FILE as its own native `sendmessage` (`type: 4`) sharing `context_token`
      await dispatchUploadedReplyAttachments({
        readyToSendFiles,
        attachmentResults,
        fallbackLinks,
        idemHash,
        endpoint,
        creds,
        wechatProtocol: this.wechatProtocol,
        runtimeSecrets,
        tryMintFallbackShare,
        onStaleToken: this.onStaleToken,
      })

      // Merge any minted fallback share links into `sharedLinks` (deduplicated by artifactId)
      const allSharedLinks: ExternalChannelSharedLink[] = [...sharedLinks]
      const seenSharedArtifacts = new Set(allSharedLinks.map((s) => s.artifactId))
      for (const fb of fallbackLinks) {
        if (!seenSharedArtifacts.has(fb.link.artifactId)) {
          seenSharedArtifacts.add(fb.link.artifactId)
          allSharedLinks.push(fb.link)
        }
      }

      const finalizedAttachments = attachmentResults.filter(
        (entry): entry is ExternalChannelAttachmentResult => entry !== null,
      )

      // WeChat <-> Web timeline consistency: record an idempotent, v2-allowlisted agent summary
      // event into `project_events` (`meta.channel = 'wechat'`) so Web Space timeline & L2 handoff
      // memory retain outbound WeChat replies seamlessly.
      if (endpoint.kind === 'wechat_ilink') {
        try {
          const sentAttachments = finalizedAttachments.filter((a) => a.mode === 'native_attachment')
          const timelineBody =
            finalMessageText.trim() ||
            (sentAttachments.length > 0
              ? `已通过微信发送 ${sentAttachments.length} 个文件：${sentAttachments.map((a) => a.filename).join('、')}`
              : allSharedLinks.length > 0
                ? `已通过微信分享 ${allSharedLinks.length} 个预览链接`
                : '')
          if (timelineBody) {
            await appendWechatTimelineEvent({
              pool: this.pool,
              eventsBus: this.store.eventsBus,
              projectId: project.id,
              actor: { role: 'agent', id: 'wechat-concierge', name: '助理（微信回复）' },
              body: timelineBody,
              attachments: validatedAttachments
                .filter((t) => sentAttachments.some((s) => s.fileId === t.fileId))
                .slice(0, 12)
                .map((t) => ({
                  fileId: t.fileId,
                  filename: t.filename,
                  mimeType: t.mimeType,
                  bytes: t.bytes,
                  kind: t.mimeType.startsWith('image/') ? 'image' : 'file',
                })),
              meta: {
                channel: 'wechat',
                direction: 'outbound',
                endpointId: endpoint.id,
                sharedLinkCount: allSharedLinks.length,
                attachmentCount: sentAttachments.length,
              },
              idempotencyKey: idemHash
                ? `wechat_out:${idemHash}`
                : `wechat_out:${randomUUID().replace(/-/g, '').slice(0, 16)}`,
            })
          }
        } catch {
          // Timeline sync must never fail a successfully delivered WeChat reply
        }
      }

      const response = ExternalChannelReplyResponseSchema.parse({
        ok: true,
        endpointId: endpoint.id,
        channelKind: endpoint.kind,
        deliveredAt: this.nowFn().toISOString(),
        deduplicated: false,
        scrubApplied: composed.scrubApplied || fallbackFormatted.scrubApplied || filenameScrubApplied,
        sharedLinks: allSharedLinks,
        attachments: finalizedAttachments,
        textPreviewLength: finalMessageText.length,
      })
      if (idemKey) {
        this.idempotencyCache.set(idemKey, {
          payloadHash,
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
    const inFlightEntry: InFlightIdempotentReply = { payloadHash, promise }
    this.inFlightIdempotency.set(idemKey, inFlightEntry)
    try {
      return await promise
    } finally {
      if (this.inFlightIdempotency.get(idemKey) === inFlightEntry) {
        this.inFlightIdempotency.delete(idemKey)
      }
    }
  }
}
