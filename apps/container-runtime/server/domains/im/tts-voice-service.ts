// V5.1 Agent QQ `PR-Q2` Outbound MP3 TTS Voice Reply Service (`tts-voice-service.ts`).
// LOCKED FOUNDER DECISION (2026-12-28):
//   - Tencent iLink silently swallows ALL outbound `type: 3` `voice_item` bubbles while returning fake HTTP 200.
//   - NEVER send `type: 3` `voice_item` to WeChat! On WeChat, ALWAYS deliver `voiceReply` directly as a
//     native `.mp3` `FILE` bubble (`media_type: 3`, `type: 4`, `deliveryMode: 'voice_mp3_file'`), with
//     automatic PR #98 `/share/:token` fallback if CDN upload or send fails!
//   - On Web, persist verified `.mp3` and return `EventAttachment(kind: 'audio', mimeType: 'audio/mpeg', durationMs, url)`.
//   - On Peer Agent, skip TTS completely (0 cost) and send plain text transcript directly!
//   - Unified `tts_seconds` tariff metering (zero hardcoded commercial prices), per-subject caps
//     (`<= 600` chars, `<= 60s/clip`, `15 calls/hr`, `300s/day`), and PR #94 `reserve_only` graceful skip!
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type {
  EventAttachment,
  ImChannel,
  ImMessageAttachment,
  ImSendSharedLink,
  ImVoiceDeliverySummary,
  ImVoiceReply,
  Project,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import type { ExternalIngestDomain } from '../external-ingest/index.ts'
import {
  isWechatContextTokenFresh,
  normalizePublicBaseUrl,
} from '../external-ingest/channel-reply-helpers.ts'
import type { SsrfLookupFn } from '../external-ingest/ssrf-fetch.ts'
import { parseWechatStoredCredentials } from '../external-ingest/wechat-ilink-connector.ts'
import {
  ILINK_UPLOAD_MEDIA_TYPE,
  sendWechatIlinkFileMessage,
  uploadWechatIlinkFile,
} from '../external-ingest/wechat-ilink-upload.ts'
import {
  TTS_AUDIO_MAX_BYTES,
  TTS_DEFAULT_FILENAME,
  TTS_DEFAULT_TIMEOUT_MS,
  TTS_ERROR_BODY_MAX_BYTES,
  TTS_MAX_DURATION_SEC,
  TTS_MAX_TEXT_CHARS,
  TtsUsageLimiter,
  estimateMp3DurationMs,
  executePinnedTtsPost,
  getTtsUsageLimiter,
  loadValidatedOwnerMp3File,
  readBoundedTextPreview,
  resolveValidatedTtsHop,
  scrubTtsErrorText,
  validateTtsEndpointUrl,
  verifyMp3AudioBytes,
} from './tts-voice-helpers.ts'

export {
  TTS_AUDIO_MAX_BYTES,
  TTS_DEFAULT_FILENAME,
  TTS_DEFAULT_TIMEOUT_MS,
  TTS_MAX_DURATION_SEC,
  TTS_MAX_TEXT_CHARS,
  TTS_RATE_LIMIT_CALLS_PER_HOUR,
  TTS_RATE_LIMIT_SECONDS_PER_DAY,
  TtsUsageLimiter,
  estimateMp3DurationMs,
  getTtsUsageLimiter,
  validateTtsEndpointUrl,
  verifyMp3AudioBytes,
} from './tts-voice-helpers.ts'

// ---- Pluggable TTS Synthesizer Interface & OpenAI-Compatible Implementation ----------------------------

export interface TtsSynthesizeInput {
  text: string
  voiceId?: string
  maxDurationSec: number
  signal?: AbortSignal
}

export interface TtsSynthesizeResult {
  audioBytes: Uint8Array
  mimeType: 'audio/mpeg'
  durationMs: number
  model: string
  voice: string
}

export interface TtsSynthesizer {
  readonly providerName: string
  isConfigured(): boolean
  synthesize(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult>
}

export interface OpenAiTtsConfig {
  baseUrl: string
  apiKey: string
  model?: string
  voice?: string
  timeoutMs?: number
  enabled?: boolean
  /** Test-only allowlist of extra origins (NEVER populated in production). */
  allowedOriginsForTest?: ReadonlySet<string>
  lookupFn?: SsrfLookupFn
  fetchImpl?: typeof fetch
}

async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLen = Number(res.headers.get('content-length') ?? '0')
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new HttpError(413, 'audio_too_large', `TTS audio exceeds ${maxBytes} bytes limit`)
  }
  if (!res.body) {
    return new Uint8Array(0)
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new HttpError(413, 'audio_too_large', `TTS audio exceeds ${maxBytes} bytes limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export class OpenAiCompatibleTtsSynthesizer implements TtsSynthesizer {
  readonly providerName = 'openai_compatible_tts'
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly model: string
  private readonly defaultVoice: string
  private readonly timeoutMs: number
  private readonly enabled: boolean
  private readonly allowedOriginsForTest?: ReadonlySet<string>
  private readonly lookupFn?: SsrfLookupFn
  private readonly fetchImpl?: typeof fetch

  constructor(config: OpenAiTtsConfig) {
    this.baseUrl = config.baseUrl.trim().replace(/\/+$/, '')
    this.apiKey = config.apiKey.trim()
    this.model = config.model?.trim() || 'tts-1'
    this.defaultVoice = config.voice?.trim() || 'alloy'
    this.timeoutMs = Math.max(500, Math.min(60_000, Math.floor(config.timeoutMs ?? TTS_DEFAULT_TIMEOUT_MS)))
    this.enabled = config.enabled !== false && Boolean(this.baseUrl && this.apiKey)
    this.allowedOriginsForTest = config.allowedOriginsForTest
    this.lookupFn = config.lookupFn
    this.fetchImpl = config.fetchImpl
  }

  isConfigured(): boolean {
    return this.enabled
  }

  async synthesize(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult> {
    if (!this.isConfigured()) {
      throw new HttpError(503, 'tts_not_configured', 'TTS provider is not configured')
    }
    const cleanText = input.text.trim()
    if (!cleanText || cleanText.length > TTS_MAX_TEXT_CHARS) {
      throw new HttpError(
        400,
        'invalid_tts_text',
        `TTS text must be 1..${TTS_MAX_TEXT_CHARS} characters`,
      )
    }

    const endpointStr = this.baseUrl.endsWith('/audio/speech')
      ? this.baseUrl
      : `${this.baseUrl}/audio/speech`
    const hop = await resolveValidatedTtsHop(endpointStr, {
      allowedOriginsForTest: this.allowedOriginsForTest,
      lookupFn: this.lookupFn,
    })

    const voice = input.voiceId?.trim() || this.defaultVoice
    const bodyJson = JSON.stringify({
      model: this.model,
      voice,
      input: cleanText,
      response_format: 'mp3',
    })

    let audioBytes: Uint8Array
    if (this.fetchImpl) {
      // Test-injected fetch path (still strictly enforces redirect rejection + bounded error & audio reads)
      const timeoutSig = AbortSignal.timeout(this.timeoutMs)
      const signal = input.signal ? AbortSignal.any([input.signal, timeoutSig]) : timeoutSig
      let res: Response
      try {
        res = await this.fetchImpl(hop.url.toString(), {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: bodyJson,
          redirect: 'manual',
          signal,
        })
      } catch (err) {
        const msg = scrubTtsErrorText(err instanceof Error ? err.message : String(err), [
          this.apiKey,
          this.baseUrl,
        ])
        throw new HttpError(502, 'tts_provider_failed', `TTS synthesis request failed: ${msg}`)
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {})
        throw new HttpError(400, 'tts_ssrf_blocked', `Blocked HTTP ${res.status} redirect from TTS provider`)
      }
      if (!res.ok) {
        const errBody = await readBoundedTextPreview(res, TTS_ERROR_BODY_MAX_BYTES)
        const safeErr = scrubTtsErrorText(errBody, [this.apiKey, this.baseUrl])
        throw new HttpError(
          502,
          'tts_provider_failed',
          `TTS provider returned HTTP ${res.status}${safeErr ? `: ${safeErr}` : ''}`,
        )
      }
      audioBytes = await readBoundedResponseBytes(res, TTS_AUDIO_MAX_BYTES)
    } else {
      // Production DNS-pinned Node `https.request` (zero DNS-rebinding TOCTOU + streaming 5 MiB / 8 KiB caps)
      const pinnedRes = await executePinnedTtsPost(hop, {
        bodyJson,
        apiKey: this.apiKey,
        baseUrlForScrub: this.baseUrl,
        timeoutMs: this.timeoutMs,
        maxAudioBytes: TTS_AUDIO_MAX_BYTES,
        maxErrorBytes: TTS_ERROR_BODY_MAX_BYTES,
        signal: input.signal,
      })
      if (pinnedRes.statusCode < 200 || pinnedRes.statusCode >= 300) {
        const errBody = Buffer.from(pinnedRes.body).toString('utf8')
        const safeErr = scrubTtsErrorText(errBody, [this.apiKey, this.baseUrl])
        throw new HttpError(
          502,
          'tts_provider_failed',
          `TTS provider returned HTTP ${pinnedRes.statusCode}${safeErr ? `: ${safeErr}` : ''}`,
        )
      }
      audioBytes = pinnedRes.body
    }
    const verified = verifyMp3AudioBytes(audioBytes)
    const durationMs = estimateMp3DurationMs(audioBytes, verified.audioOffset)
    const maxSec = Math.max(1, Math.min(TTS_MAX_DURATION_SEC, Math.floor(input.maxDurationSec)))
    if (durationMs > maxSec * 1000) {
      throw new HttpError(
        422,
        'tts_duration_exceeded',
        `Synthesized audio (${Math.ceil(durationMs / 1000)}s) exceeds ${maxSec}s limit`,
      )
    }

    return {
      audioBytes,
      mimeType: 'audio/mpeg',
      durationMs,
      model: this.model,
      voice,
    }
  }
}

// ---- Unified Outbound Voice Reply Orchestration (WeChat MP3 FILE / Web Audio / Peer Skip) --------------

export interface PreparedVoiceAudioResult {
  status: 'ready' | 'skipped'
  skippedReason?: string
  audioBytes?: Uint8Array
  filename?: string
  durationMs?: number
  ttsSeconds?: number
  existingDeliverableFileId?: string
  synthesized?: boolean
  model?: string
  voice?: string
}

export interface PrepareVoiceReplyDeps {
  pool: Pool
  store: ContainerStore
  storage?: SandboxStorage
  ttsSynthesizer?: TtsSynthesizer | null
  ttsLimiter?: TtsUsageLimiter
  nowMs?: () => number
}

export async function prepareOutboundVoiceReply(
  deps: PrepareVoiceReplyDeps,
  input: {
    project: Project
    ownerSubject: string
    channel: ImChannel
    voiceReply: ImVoiceReply
    scrubbedVoiceText?: string
    idempotencyKey?: string
  },
): Promise<PreparedVoiceAudioResult> {
  // 1. Peer Agent & Platform Agent: skip TTS completely (0 cost, send plain text directly)
  if (input.channel === 'peer_agent' || input.channel === 'platform') {
    return { status: 'skipped', skippedReason: 'peer_agent_text_only' }
  }

  // 2. Owner-scoped pre-recorded `audioFileId` path (0 TTS provider synthesis cost, strict magic-byte check)
  if (input.voiceReply.audioFileId) {
    const storage = deps.storage ?? deps.store.storage
    const loaded = await loadValidatedOwnerMp3File(
      deps.pool,
      storage,
      input.ownerSubject,
      input.project.id,
      input.voiceReply.audioFileId,
    )
    const maxSec = Math.max(
      1,
      Math.min(TTS_MAX_DURATION_SEC, Math.floor(input.voiceReply.maxDurationSec ?? TTS_MAX_DURATION_SEC)),
    )
    if (loaded.durationMs > maxSec * 1000) {
      throw new HttpError(
        422,
        'tts_duration_exceeded',
        `Audio clip (${Math.ceil(loaded.durationMs / 1000)}s) exceeds ${maxSec}s limit`,
      )
    }
    return {
      status: 'ready',
      audioBytes: loaded.bytes,
      filename: loaded.filename || TTS_DEFAULT_FILENAME,
      durationMs: loaded.durationMs,
      ttsSeconds: 0,
      ...(loaded.inProjectDeliverables ? { existingDeliverableFileId: loaded.fileId } : {}),
      synthesized: false,
    }
  }

  // 3. PR #94 Frontdesk Reserve guard: 0 TTS cost & graceful skip when `reserve_only` or `exhausted`!
  const workerQuotaState = input.project.usageSummary?.laneQuota?.workerQuotaState
  if (workerQuotaState === 'reserve_only' || workerQuotaState === 'exhausted') {
    return { status: 'skipped', skippedReason: workerQuotaState }
  }

  // 4. Fail closed gracefully when TTS provider is unconfigured (text reply still succeeds!)
  if (!deps.ttsSynthesizer || !deps.ttsSynthesizer.isConfigured()) {
    return { status: 'skipped', skippedReason: 'tts_not_configured' }
  }

  const textToSpeak = (input.scrubbedVoiceText ?? input.voiceReply.text ?? '').trim()
  if (!textToSpeak) {
    return { status: 'skipped', skippedReason: 'empty_tts_text' }
  }
  if (textToSpeak.length > TTS_MAX_TEXT_CHARS) {
    throw new HttpError(
      400,
      'invalid_tts_text',
      `TTS text exceeds maximum length (${TTS_MAX_TEXT_CHARS} chars)`,
    )
  }

  // 5. Enforce per-subject rate & daily duration caps (`15 calls/hr`, `300s/day`)
  const nowMs = (deps.nowMs ?? Date.now)()
  const limiter = deps.ttsLimiter ?? getTtsUsageLimiter(deps.pool)
  limiter.checkBeforeSynthesizeOrThrow(input.ownerSubject, nowMs)

  // 6. Synthesize verified MP3 audio via pluggable `TtsSynthesizer`
  const maxSec = Math.max(
    1,
    Math.min(TTS_MAX_DURATION_SEC, Math.floor(input.voiceReply.maxDurationSec ?? TTS_MAX_DURATION_SEC)),
  )
  const synth = await deps.ttsSynthesizer.synthesize({
    text: textToSpeak,
    voiceId: input.voiceReply.voiceId,
    maxDurationSec: maxSec,
  })
  const ttsSeconds = Math.max(1, Math.ceil(synth.durationMs / 1000))
  limiter.recordSynthesis(input.ownerSubject, ttsSeconds, nowMs)

  // 7. Record unified `tts_seconds` tariff metering (matching `moss_asr_seconds` convention; ZERO hardcoded prices!)
  const idemKey = input.idempotencyKey
    ? `im_tts:${input.idempotencyKey}`
    : `im_tts:${randomUUID().replace(/-/g, '').slice(0, 16)}`
  await deps.store
    .reportProjectUsage(input.project.id, 'im-tts', {
      idempotencyKey: idemKey,
      lane: 'im_tts',
      runner: 'im-tts',
      model: synth.model,
      turnCount: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      metadata: {
        source: 'im_tts',
        durationSeconds: ttsSeconds,
        ttsSeconds,
        voice: synth.voice,
        channel: input.channel,
      },
    })
    .catch(() => {
      // Non-fatal on minimal mock stores lacking usage reporting
    })

  return {
    status: 'ready',
    audioBytes: synth.audioBytes,
    filename: TTS_DEFAULT_FILENAME,
    durationMs: synth.durationMs,
    ttsSeconds,
    synthesized: true,
    model: synth.model,
    voice: synth.voice,
  }
}

async function persistMp3DeliverableFile(
  store: ContainerStore,
  projectId: string,
  ownerSubject: string,
  audioBytes: Uint8Array,
  filename: string,
): Promise<string> {
  const uniqueSuffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const uploaded = await store.uploadFile({
    projectId,
    expectedSubject: ownerSubject,
    area: 'deliverables',
    relativePath: `voice/tts-${uniqueSuffix}.mp3`,
    filename: filename || TTS_DEFAULT_FILENAME,
    mimeType: 'audio/mpeg',
    uploadedBy: 'agent',
    data: audioBytes,
  })
  return uploaded.id
}

/**
 * Persists verified MP3 audio for Web timeline inline `<audio>` playback and builds `EventAttachment`.
 */
export async function buildWebVoiceEventAttachment(
  store: ContainerStore,
  input: {
    projectId: string
    ownerSubject: string
    prepared: PreparedVoiceAudioResult
  },
): Promise<{
  eventAttachment: EventAttachment
  imAttachment: ImMessageAttachment
  voiceDelivery: ImVoiceDeliverySummary
}> {
  const bytes = input.prepared.audioBytes!
  const filename = input.prepared.filename || TTS_DEFAULT_FILENAME
  const durationMs = input.prepared.durationMs ?? 1_000
  const fileId =
    input.prepared.existingDeliverableFileId ??
    (await persistMp3DeliverableFile(store, input.projectId, input.ownerSubject, bytes, filename))
  const url = `/api/container/v1/projects/${encodeURIComponent(input.projectId)}/files/${encodeURIComponent(fileId)}/download?inline=1`

  return {
    eventAttachment: {
      fileId,
      filename,
      mimeType: 'audio/mpeg',
      bytes: bytes.byteLength,
      kind: 'audio',
      durationMs,
      url,
    },
    imAttachment: {
      kind: 'voice',
      fileId,
      filename,
      mimeType: 'audio/mpeg',
      bytes: bytes.byteLength,
      durationMs,
      deliveryMode: 'web_attachment',
    },
    voiceDelivery: {
      deliveryMode: 'web_attachment',
      filename,
      mimeType: 'audio/mpeg',
      bytes: bytes.byteLength,
      durationMs,
      ...(input.prepared.ttsSeconds !== undefined ? { ttsSeconds: input.prepared.ttsSeconds } : {}),
      fileId,
    },
  }
}

/**
 * Delivers verified `.mp3` audio to WeChat strictly as a native `FILE` bubble (`media_type: 3`, `type: 4`,
 * `deliveryMode: 'voice_mp3_file'`), NEVER `type: 3` `voice_item`!
 * Automatically falls back to a PR #98 read-only `/share/:token` text link if CDN upload or send fails.
 */
export async function dispatchWechatVoiceMp3Bubble(input: {
  store: ContainerStore
  externalIngest: ExternalIngestDomain
  endpointId: string
  projectId: string
  ownerSubject: string
  prepared: PreparedVoiceAudioResult
  fallbackToShareLink: boolean
  publicBaseUrl?: string | null
  nowMs?: number
}): Promise<{
  imAttachment: ImMessageAttachment
  sharedLink: ImSendSharedLink | null
  voiceDelivery: ImVoiceDeliverySummary
}> {
  const bytes = input.prepared.audioBytes!
  const filename = input.prepared.filename || TTS_DEFAULT_FILENAME
  const durationMs = input.prepared.durationMs ?? 1_000
  const nowMs = input.nowMs ?? Date.now()

  const endpoint = await input.externalIngest.channelAuthority.getChannelRecordById(input.endpointId)
  if (!endpoint || endpoint.ownerSubject !== input.ownerSubject || endpoint.status !== 'active') {
    throw new HttpError(409, 'endpoint_not_active', 'WeChat endpoint is not active')
  }
  const rawCreds = endpoint.encryptedCredentialsJson
    ? input.externalIngest.vault.decryptEndpointCredentials(endpoint.encryptedCredentialsJson, {
        endpointId: endpoint.id,
        ownerSubject: endpoint.ownerSubject,
        kind: endpoint.kind,
      })
    : null
  const transportOpts = input.externalIngest.channelReply.getWechatUploadTransportOptions()
  const creds = parseWechatStoredCredentials(
    rawCreds,
    input.externalIngest.wechatProtocol.baseUrl,
    transportOpts.defaultCdnBaseUrl,
  )
  if (!creds || !isWechatContextTokenFresh(creds, nowMs)) {
    throw new HttpError(
      409,
      'external_reply_window_expired',
      'WeChat 24-hour reply window has expired or is unavailable',
    )
  }

  const wechatSecrets: string[] = [
    creds.bot_token,
    creds.context_token ?? '',
    creds.baseurl ?? '',
    creds.cdn_baseurl ?? '',
    transportOpts.defaultCdnBaseUrl ?? '',
  ]
  const scrubWechatVoiceError = (raw: string): string => {
    const cleaned = scrubTtsErrorText(raw, wechatSecrets)
      .replace(/(encrypted_query_param|bot_token|context_token|aes_key|token|secret)=([^&\s,;]+)/gi, '$1=[REDACTED]')
      .slice(0, 240)
    return cleaned || 'unknown_error'
  }

  let primaryFallbackReason: string | undefined
  let primaryErrorDetail: string | undefined

  // Strictly upload with `media_type: 3` (`FILE`) and send with `type: 4` (`FILE`) — NEVER `type: 3` `voice_item`!
  try {
    const uploaded = await uploadWechatIlinkFile({
      protocolClient: input.externalIngest.wechatProtocol,
      botToken: creds.bot_token,
      toUserId: creds.ilink_user_id,
      plaintext: bytes,
      mediaType: ILINK_UPLOAD_MEDIA_TYPE.FILE,
      baseUrlOverride: creds.baseurl,
      cdnBaseUrl: creds.cdn_baseurl ?? transportOpts.defaultCdnBaseUrl,
      maxBytes: TTS_AUDIO_MAX_BYTES,
      timeoutMs: Math.min(20_000, transportOpts.outboundUploadTimeoutMs),
      cdnUploadOptions: transportOpts.cdnUploadOptions,
    })

    const sendRes = await sendWechatIlinkFileMessage({
      protocolClient: input.externalIngest.wechatProtocol,
      botToken: creds.bot_token,
      toUserId: creds.ilink_user_id,
      contextToken: creds.context_token!,
      fileName: filename,
      uploaded,
      baseUrlOverride: creds.baseurl,
    })

    if (sendRes.staleToken) {
      await input.externalIngest.ingestService
        .markEndpointReauthRequired(endpoint, 'ilink_stale_token_-14')
        .catch(() => {})
      throw new HttpError(
        409,
        'external_channel_reauth_required',
        'WeChat channel session has expired and requires re-authorization',
      )
    }

    if (sendRes.ok) {
      return {
        imAttachment: {
          kind: 'voice',
          filename,
          mimeType: 'audio/mpeg',
          bytes: bytes.byteLength,
          durationMs,
          deliveryMode: 'voice_mp3_file',
        },
        sharedLink: null,
        voiceDelivery: {
          deliveryMode: 'voice_mp3_file',
          filename,
          mimeType: 'audio/mpeg',
          bytes: bytes.byteLength,
          durationMs,
          ...(input.prepared.ttsSeconds !== undefined ? { ttsSeconds: input.prepared.ttsSeconds } : {}),
        },
      }
    }

    primaryFallbackReason = 'wechat_ilink_send_rejected'
    primaryErrorDetail = scrubWechatVoiceError(
      `sendmessage rejected: ret=${sendRes.ret}${sendRes.errcode !== undefined ? ` errcode=${sendRes.errcode}` : ''}${sendRes.errmsg ? ` errmsg=${sendRes.errmsg}` : ''}`,
    )
    console.warn('[im-tts] wechat_voice_mp3_delivery_failed', {
      projectId: input.projectId,
      endpointId: input.endpointId,
      stage: 'send_file',
      fallbackReason: primaryFallbackReason,
      errorDetail: primaryErrorDetail,
    })
  } catch (err) {
    if (err instanceof HttpError && err.code === 'external_channel_reauth_required') {
      throw err
    }
    if (err instanceof HttpError && err.code === 'wechat_ilink_stale_token') {
      await input.externalIngest.ingestService
        .markEndpointReauthRequired(endpoint, 'ilink_stale_token_-14')
        .catch(() => {})
      throw new HttpError(
        409,
        'external_channel_reauth_required',
        'WeChat channel session has expired and requires re-authorization',
      )
    }
    primaryFallbackReason =
      err instanceof HttpError && err.code ? err.code.slice(0, 64) : 'wechat_cdn_upload_failed'
    primaryErrorDetail = scrubWechatVoiceError(err instanceof Error ? err.message : String(err))
    console.warn('[im-tts] wechat_voice_mp3_delivery_failed', {
      projectId: input.projectId,
      endpointId: input.endpointId,
      stage: 'upload_or_send',
      fallbackReason: primaryFallbackReason,
      errorDetail: primaryErrorDetail,
    })
    // Fall through to PR #98 `/share/:token` fallback when CDN upload/send fails
  }

  let shareFallbackReason: string | undefined
  let shareFallbackErrorDetail: string | undefined

  // Automatic PR #98 `/share/:token` fallback if WeChat CDN upload or send fails!
  if (input.fallbackToShareLink) {
    try {
      const sharePolicy = input.store.artifacts.getConfig().sharePolicy
      if (sharePolicy.enabled && (sharePolicy.allowLiveHead || sharePolicy.allowLockedSnapshot)) {
        const fileId =
          input.prepared.existingDeliverableFileId ??
          (await persistMp3DeliverableFile(
            input.store,
            input.projectId,
            input.ownerSubject,
            bytes,
            filename,
          ))
        const upserted = await input.store.artifacts.upsertArtifact(
          input.projectId,
          { fileId },
          { createdBy: 'agent', expectedAccess: input.ownerSubject },
        )
        const versionMode = sharePolicy.allowLiveHead ? 'live_head' : 'locked_snapshot'
        const minted = await input.store.artifactShares.createShare(
          input.projectId,
          input.ownerSubject,
          {
            scope: 'single_artifact',
            artifactId: upserted.artifact.id,
            versionMode,
            allowDownload: sharePolicy.defaultAllowDownload,
          },
        )
        const base =
          input.publicBaseUrl && input.publicBaseUrl.trim()
            ? normalizePublicBaseUrl(input.publicBaseUrl)
            : ''
        const shareUrl = base ? `${base}${minted.shareUrl}` : minted.shareUrl

        await input.externalIngest.wechatProtocol.sendMessage({
          botToken: creds.bot_token,
          toUserId: creds.ilink_user_id,
          text: `语音回复（点击收听）：${shareUrl}`,
          contextToken: creds.context_token!,
          baseUrlOverride: creds.baseurl,
        })

        const sharedLink: ImSendSharedLink = {
          kind: 'file',
          sourceId: fileId,
          artifactId: upserted.artifact.id,
          shareId: minted.share.id,
          title: filename,
          sharePath: minted.shareUrl,
          url: shareUrl,
          reused: false,
        }
        return {
          imAttachment: {
            kind: 'voice',
            fileId,
            artifactId: upserted.artifact.id,
            filename,
            mimeType: 'audio/mpeg',
            bytes: bytes.byteLength,
            durationMs,
            shareUrl,
            deliveryMode: 'share_link_fallback',
          },
          sharedLink,
          voiceDelivery: {
            deliveryMode: 'share_link_fallback',
            filename,
            mimeType: 'audio/mpeg',
            bytes: bytes.byteLength,
            durationMs,
            ...(input.prepared.ttsSeconds !== undefined ? { ttsSeconds: input.prepared.ttsSeconds } : {}),
            fileId,
            shareUrl,
            ...(primaryFallbackReason ? { fallbackReason: primaryFallbackReason } : {}),
            ...(primaryErrorDetail ? { errorDetail: primaryErrorDetail } : {}),
          },
        }
      }
      shareFallbackReason = 'share_policy_disabled'
      console.warn('[im-tts] wechat_voice_share_fallback_unavailable', {
        projectId: input.projectId,
        endpointId: input.endpointId,
        primaryFallbackReason,
        fallbackReason: shareFallbackReason,
      })
    } catch (fallbackErr) {
      shareFallbackReason =
        fallbackErr instanceof HttpError && fallbackErr.code
          ? fallbackErr.code.slice(0, 64)
          : 'share_fallback_failed'
      shareFallbackErrorDetail = scrubWechatVoiceError(
        fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
      )
      console.warn('[im-tts] wechat_voice_share_fallback_failed', {
        projectId: input.projectId,
        endpointId: input.endpointId,
        primaryFallbackReason,
        fallbackReason: shareFallbackReason,
        errorDetail: shareFallbackErrorDetail,
      })
      // Fall through to graceful skipped status with scrubbed diagnostic attribution
    }
  } else {
    shareFallbackReason = 'share_fallback_disabled'
  }

  const combinedFallbackReason = (
    shareFallbackReason && primaryFallbackReason
      ? `${primaryFallbackReason}:${shareFallbackReason}`
      : shareFallbackReason ?? primaryFallbackReason ?? 'wechat_cdn_failed'
  ).slice(0, 64)
  const combinedErrorDetail = (
    primaryErrorDetail && shareFallbackErrorDetail
      ? `primary=${primaryErrorDetail}; fallback=${shareFallbackErrorDetail}`
      : shareFallbackErrorDetail ?? primaryErrorDetail
  )?.slice(0, 240)

  return {
    imAttachment: {
      kind: 'voice',
      filename,
      mimeType: 'audio/mpeg',
      bytes: bytes.byteLength,
      durationMs,
      deliveryMode: 'skipped',
    },
    sharedLink: null,
    voiceDelivery: {
      deliveryMode: 'skipped',
      filename,
      mimeType: 'audio/mpeg',
      bytes: bytes.byteLength,
      durationMs,
      skippedReason: 'wechat_cdn_failed',
      fallbackReason: combinedFallbackReason,
      ...(combinedErrorDetail ? { errorDetail: combinedErrorDetail } : {}),
    },
  }
}
