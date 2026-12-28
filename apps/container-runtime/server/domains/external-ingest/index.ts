// Barrel Export & `ExternalIngestDomain` Facade Factory (`server/domains/external-ingest/index.ts`).
// Designed for zero-friction wiring into `server/{db,config,http,index,store}.ts` by `@mesh-blue-core`.
import type { Pool } from 'pg'
import {
  EXTERNAL_INGEST_DEFAULTS,
  type ExternalChannelReplyResponse,
  type ExternalEndpointSummary,
  type ExternalIngestBatchSummary,
  type UrlIngestResponse,
  type WechatQrStartResponse,
  type WechatQrStatusResponse,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import type { AuthMode, RuntimeConfig } from '../../config.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import {
  LocalChannelAuthority,
  type ChannelAuthority,
} from './channel-authority.ts'
import {
  ChannelReplyRateLimiter,
  ChannelReplyService,
  type DispatchExternalChannelReplyInput,
} from './channel-reply-service.ts'
import type {
  EmitExternalMeshEventFn,
  EnqueueExternalItemResult,
  IngestConnector,
  NormalizedIngestItem,
} from './connector-types.ts'
import { ExternalCredentialVault } from './credential-vault.ts'
import {
  EXTERNAL_INGEST_SCHEMA_STATEMENTS,
  ensureExternalIngestSchema,
} from './external-ingest-schema.ts'
import { ExternalIngestService, type FlushBatchResult } from './ingest-batcher.ts'
import { PollerLeaseManager } from './lease-manager.ts'
import { parseAllowedPortsEnv, type SsrfFetchOptions } from './ssrf-fetch.ts'
import { UrlIngestAdapter } from './url-ingest-adapter.ts'
import {
  WechatIlinkConnector,
  type WechatIlinkConnectorOptions,
} from './wechat-ilink-connector.ts'
import type { WechatAsrRuntimeConfig, WechatCdnDownloadOptions } from './wechat-ilink-media.ts'
import {
  WechatIlinkProtocolClient,
  type WechatIlinkProtocolClientOptions,
} from './wechat-ilink-protocol.ts'
import type { WechatCdnUploadSecurityOptions } from './wechat-ilink-upload.ts'
import { WechatIlinkQrService } from './wechat-ilink-qr-service.ts'

export {
  EXTERNAL_INGEST_SCHEMA_STATEMENTS,
  ensureExternalIngestSchema,
} from './external-ingest-schema.ts'
export {
  ExternalCredentialVault,
  inspectEncryptedCredentialMeta,
  type CredentialVaultAadContext,
  type CredentialVaultOptions,
  type EncryptedCredentialEnvelope,
} from './credential-vault.ts'
export {
  PollerLeaseManager,
  mapExternalEndpointRecord,
  mapExternalEndpointSummary,
  type ClaimedEndpointLease,
  type PollerLeaseManagerOptions,
  type PollerRunnerHooks,
} from './lease-manager.ts'
export type {
  ActiveLeaseHandle,
  BatchReceiptContext,
  EmitExternalMeshEventFn,
  EnqueueExternalItemResult,
  ExternalEndpointRecord,
  ExternalIngestMeshAttachment,
  ExternalIngestMeshEventInput,
  IngestConnector,
  IngestConnectorMode,
  NormalizedIngestItem,
  PollerRunContext,
} from './connector-types.ts'
export {
  buildArchiveFilePath,
  buildArchiveFolderPath,
  buildSourceEndpointUri,
  buildTargetEndpointUri,
  parseHashProjectTag,
  resolveIngestDestination,
  sanitizeExternalIngestFile,
  verifyExternalFileMagicBytes,
  type ParsedHashProjectTag,
  type ResolvedIngestDestination,
  type ResolveIngestDestinationInput,
} from './ingest-router.ts'
export {
  ExternalEndpointsRepo,
  computeWechatBotFingerprint,
  mapBatchSummary,
  type ExternalEndpointsRepoOptions,
} from './endpoints-repo.ts'
export {
  DEFAULT_CHANNEL_APP_SCOPE,
  LocalChannelAuthority,
  buildProjectFrontdeskUri,
  parseProjectIdFromTargetUri,
  resolveEndpointAppScope,
  sanitizeCandidateProjectTitle,
  type ChannelActiveProjectSummary,
  type ChannelAuthority,
  type LocalChannelAuthorityOptions,
} from './channel-authority.ts'
export {
  ChannelReplyRateLimiter,
  ChannelReplyService,
  isWechatContextTokenFresh,
  normalizePublicBaseUrl,
  scrubOutboundWechatText,
  stripMarkdownForWechat,
  type ChannelReplyServiceOptions,
  type DispatchExternalChannelReplyInput,
} from './channel-reply-service.ts'
export {
  formatFallbackLinksTextSection,
  isDisallowedOutboundAttachmentFile,
  sanitizeOutboundAttachmentFilename,
  validateRequestedAttachmentTargets,
  type ValidatedAttachmentTarget,
} from './channel-reply-attachments.ts'
export {
  ExternalIngestService,
  type ExternalIngestServiceOptions,
  type FlushBatchResult,
} from './ingest-batcher.ts'
export {
  isPublicIpAddress,
  parseAllowedPortsEnv,
  ssrfFetch,
  validateAndResolveUrlHop,
  type ResolvedDnsRecord,
  type SsrfFetchOptions,
  type SsrfFetchResult,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from './ssrf-fetch.ts'
export {
  decodeBytesWithCharset,
  decodeHtmlEntities,
  detectAntiBotGate,
  extractHtmlToMarkdown,
  wrapTextFetchToMarkdown,
  type HtmlExtractionInput,
  type HtmlExtractionResult,
} from './html-to-markdown.ts'
export {
  UrlIngestAdapter,
  type ExtractedUrlMaterial,
  type UrlIngestAdapterOptions,
} from './url-ingest-adapter.ts'
export {
  ILINK_MAX_JSON_RESPONSE_BYTES,
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_BASE_URL,
  ILINK_APP_ID,
  ILINK_CLIENT_VERSION,
  ILINK_MESSAGE_ITEM_TYPE,
  ILINK_STALE_TOKEN_ERRCODE,
  WechatIlinkProtocolClient,
  generateWechatUinHeader,
  isAllowedWechatIlinkHost,
  isStaleTokenResponse,
  mapRawQrStatusToUxStatus,
  normalizeWechatQrRawStatus,
  parseWeixinApiJson,
  preQuoteUint64JsonFields,
  resolveValidatedRedirectBaseUrl,
  validateWechatIlinkBaseUrl,
  type IlinkGetUpdatesResponse,
  type IlinkMediaRef,
  type IlinkMessageItem,
  type IlinkQrStatusApiResponse,
  type IlinkSendMessageResult,
  type IlinkWeixinMessage,
  type WechatIlinkProtocolClientOptions,
} from './wechat-ilink-protocol.ts'
export {
  WECHAT_CDN_DEFAULT_TIMEOUT_MS,
  createWechatAsrUsageGuard,
  decryptWechatAes128Ecb,
  decryptWechatItemBytes,
  detectWechatMediaMagic,
  downloadAndDecryptFileItem,
  downloadAndDecryptImageItem,
  downloadAndDecryptVideoItem,
  downloadWechatCdnBytes,
  hasDangerousHtmlOrSvgMagic,
  isAllowedWechatCdnHost,
  processWechatVoiceItem,
  resolveWechatItemAes128Key,
  resolveWechatMediaDownloadUrl,
  type DetectedMagicFormat,
  type ProcessedWechatVoiceResult,
  type WechatAsrRuntimeConfig,
  type WechatAsrUsageGuard,
  type WechatCdnDownloadOptions,
} from './wechat-ilink-media.ts'
export {
  MAX_AUTO_URLS_PER_WECHAT_MESSAGE,
  WechatIlinkConnector,
  extractHttpUrlsFromText,
  formatWechatBatchReceiptText,
  parseWechatStoredCredentials,
  resolveWechatMessageId,
  type WechatIlinkConnectorOptions,
  type WechatIlinkStoredCredentials,
} from './wechat-ilink-connector.ts'
export {
  ILINK_UPLOAD_MEDIA_TYPE,
  WECHAT_OUTBOUND_CDN_MAX_RETRIES,
  WECHAT_OUTBOUND_LARGE_FILE_MAX_RETRIES,
  WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES,
  WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS,
  WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS,
  aesEcbPaddedSize,
  buildWechatCdnUploadUrl,
  classifyOutboundWechatAttachmentKind,
  encodeWechatMediaAesKeyBase64,
  encryptWechatAes128Ecb,
  sendWechatIlinkFileMessage,
  sendWechatIlinkImageMessage,
  uploadWechatIlinkFile,
  uploadWechatIlinkImage,
  validateWechatCdnUploadUrl,
  type IlinkGetUploadUrlResponse,
  type SendWechatIlinkFileMessageInput,
  type SendWechatIlinkImageMessageInput,
  type UploadWechatIlinkFileInput,
  type UploadedWechatIlinkFile,
  type WechatCdnUploadSecurityOptions,
} from './wechat-ilink-upload.ts'
export {
  ILINK_DEFAULT_TYPING_TIMEOUT_MS,
  ILINK_TYPING_STATUS,
  WechatTypingTicketCache,
  getWechatIlinkConfig,
  sendWechatIlinkTyping,
  type IlinkGetConfigResponse,
  type IlinkSendTypingResult,
  type IlinkTypingStatus,
  type WechatTypingTicketCacheOptions,
} from './wechat-ilink-typing.ts'
export {
  WECHAT_QR_SESSION_TTL_MS,
  WechatIlinkQrService,
  type WechatIlinkQrServiceOptions,
} from './wechat-ilink-qr-service.ts'

export interface ExternalIngestConfig {
  masterKey: string | null
  previousMasterKeys: string | null
  defaultDebounceWindowMs?: number
  batchPollIntervalMs: number
  urlIngestMaxBytes: number
  urlIngestTimeoutMs: number
  urlIngestAllowedPorts: Set<number>
  wechatOutboundFileMaxBytes?: number
  wechatOutboundMaxAttachments?: number
  wechatOutboundUploadTimeoutMs?: number
  wechatOutboundLargeFileThresholdBytes?: number
  wechatOutboundLargeFileTimeoutMs?: number
  wechatOutboundTotalUploadBudgetMs?: number
  isProduction: boolean
  authMode?: AuthMode
  sessionSecret?: string
}

function parseBoundedIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.floor(parsed)))
}

/**
 * Loads PR-M1 additive External Ingest env config:
 * - `EXTERNAL_ENDPOINT_MASTER_KEY`
 * - `EXTERNAL_ENDPOINT_PREVIOUS_MASTER_KEYS`
 * - `EXTERNAL_INGEST_BATCH_POLL_MS` (default `2000`; `0` disables timer)
 * - `URL_INGEST_MAX_BYTES` (default `5242880`)
 * - `URL_INGEST_TIMEOUT_MS` (default `15000`)
 * - `URL_INGEST_ALLOWED_PORTS` (default `'80,443'`)
 */
export function loadExternalIngestConfig(
  env: Record<string, string | undefined> = process.env,
  runtimeHints: {
    authMode?: AuthMode
    sessionSecret?: string
    isProduction?: boolean
  } = {},
): ExternalIngestConfig {
  return {
    masterKey: env.EXTERNAL_ENDPOINT_MASTER_KEY?.trim() || null,
    previousMasterKeys: env.EXTERNAL_ENDPOINT_PREVIOUS_MASTER_KEYS?.trim() || null,
    defaultDebounceWindowMs: parseBoundedIntEnv(
      env,
      'EXTERNAL_INGEST_DEBOUNCE_MS',
      EXTERNAL_INGEST_DEFAULTS.DEBOUNCE_WINDOW_MS,
      0,
      EXTERNAL_INGEST_DEFAULTS.DEBOUNCE_MAX_WINDOW_MS,
    ),
    batchPollIntervalMs: parseBoundedIntEnv(
      env,
      'EXTERNAL_INGEST_BATCH_POLL_MS',
      EXTERNAL_INGEST_DEFAULTS.BATCH_POLL_INTERVAL_MS,
      0,
      300_000,
    ),
    urlIngestMaxBytes: parseBoundedIntEnv(
      env,
      'URL_INGEST_MAX_BYTES',
      EXTERNAL_INGEST_DEFAULTS.URL_INGEST_MAX_BYTES,
      1_024,
      50 * 1024 * 1024,
    ),
    urlIngestTimeoutMs: parseBoundedIntEnv(
      env,
      'URL_INGEST_TIMEOUT_MS',
      EXTERNAL_INGEST_DEFAULTS.URL_INGEST_TIMEOUT_MS,
      500,
      120_000,
    ),
    urlIngestAllowedPorts: parseAllowedPortsEnv(env.URL_INGEST_ALLOWED_PORTS),
    wechatOutboundFileMaxBytes: parseBoundedIntEnv(
      env,
      'WECHAT_OUTBOUND_FILE_MAX_BYTES',
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_MAX_BYTES,
      1_024,
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_HARD_MAX_BYTES,
    ),
    wechatOutboundMaxAttachments: parseBoundedIntEnv(
      env,
      'WECHAT_OUTBOUND_MAX_ATTACHMENTS',
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_MAX_ATTACHMENTS,
      1,
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_HARD_MAX_ATTACHMENTS,
    ),
    wechatOutboundUploadTimeoutMs: parseBoundedIntEnv(
      env,
      'WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS',
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS,
      500,
      60_000,
    ),
    wechatOutboundLargeFileThresholdBytes: parseBoundedIntEnv(
      env,
      'WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES',
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES,
      1_024,
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_FILE_HARD_MAX_BYTES,
    ),
    wechatOutboundLargeFileTimeoutMs: parseBoundedIntEnv(
      env,
      'WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS',
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS,
      500,
      45_000,
    ),
    wechatOutboundTotalUploadBudgetMs: parseBoundedIntEnv(
      env,
      'WECHAT_OUTBOUND_TOTAL_UPLOAD_BUDGET_MS',
      EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_TOTAL_UPLOAD_BUDGET_MS,
      1_000,
      75_000,
    ),
    isProduction: runtimeHints.isProduction ?? env.NODE_ENV === 'production',
    authMode: runtimeHints.authMode,
    sessionSecret: runtimeHints.sessionSecret,
  }
}

export interface WechatIlinkRuntimeOptions {
  protocol?: WechatIlinkProtocolClientOptions
  cdnBaseUrl?: string
  cdnDownloadOptions?: WechatCdnDownloadOptions
  cdnUploadOptions?: WechatCdnUploadSecurityOptions
  outboundFileMaxBytes?: number
  outboundMaxAttachments?: number
  outboundUploadTimeoutMs?: number
  outboundLargeFileThresholdBytes?: number
  outboundLargeFileTimeoutMs?: number
  outboundTotalUploadBudgetMs?: number
  decodeSilkToWav?: (silkBytes: Uint8Array) => Promise<Uint8Array>
  getUpdatesTimeoutMs?: number
  typingTicketTtlMs?: number
  typingTimeoutMs?: number
  qrStatusTimeoutMs?: number
  qrSessionTtlMs?: number
  errorBackoffBaseMs?: number
  errorBackoffMaxMs?: number
}

export interface CreateExternalIngestDomainOptions {
  pool: Pool
  store: ContainerStore
  storage: SandboxStorage
  config?: Partial<ExternalIngestConfig> | Pick<RuntimeConfig, 'authMode' | 'sessionSecret' | 'maxUploadBytes' | 'maxProjectStorageBytes'>
  env?: Record<string, string | undefined>
  emitMeshEvent?: EmitExternalMeshEventFn
  leaseOwner?: string
  claimScanIntervalMs?: number
  now?: () => Date
  fetchOptions?: SsrfFetchOptions
  asrConfig?: WechatAsrRuntimeConfig | null
  wechatIlink?: WechatIlinkRuntimeOptions
  replyRateLimiter?: ChannelReplyRateLimiter
  replyExtraSecrets?: readonly string[]
  onWarn?: (message: string) => void
}

export class ExternalIngestDomain {
  readonly config: ExternalIngestConfig
  readonly vault: ExternalCredentialVault
  readonly leaseManager: PollerLeaseManager
  readonly ingestService: ExternalIngestService
  readonly urlIngest: UrlIngestAdapter
  readonly wechatProtocol: WechatIlinkProtocolClient
  readonly wechatIlink: WechatIlinkConnector
  readonly wechatQr: WechatIlinkQrService
  readonly channelReply: ChannelReplyService
  readonly channelAuthority: ChannelAuthority

  constructor(options: CreateExternalIngestDomainOptions) {
    const env = options.env ?? process.env
    const cfgObj = options.config ?? {}
    const loaded = loadExternalIngestConfig(env, {
      authMode: 'authMode' in cfgObj ? cfgObj.authMode : undefined,
      sessionSecret: 'sessionSecret' in cfgObj ? cfgObj.sessionSecret : undefined,
      isProduction: 'isProduction' in cfgObj ? cfgObj.isProduction : undefined,
    })

    const resolvedConfig: ExternalIngestConfig = {
      ...loaded,
      ...('masterKey' in cfgObj && cfgObj.masterKey !== undefined ? { masterKey: cfgObj.masterKey } : {}),
      ...('previousMasterKeys' in cfgObj && cfgObj.previousMasterKeys !== undefined
        ? { previousMasterKeys: cfgObj.previousMasterKeys }
        : {}),
      ...('defaultDebounceWindowMs' in cfgObj && cfgObj.defaultDebounceWindowMs !== undefined
        ? { defaultDebounceWindowMs: cfgObj.defaultDebounceWindowMs }
        : {}),
      ...('batchPollIntervalMs' in cfgObj && cfgObj.batchPollIntervalMs !== undefined
        ? { batchPollIntervalMs: cfgObj.batchPollIntervalMs }
        : {}),
      ...('urlIngestMaxBytes' in cfgObj && cfgObj.urlIngestMaxBytes !== undefined
        ? { urlIngestMaxBytes: cfgObj.urlIngestMaxBytes }
        : {}),
      ...('urlIngestTimeoutMs' in cfgObj && cfgObj.urlIngestTimeoutMs !== undefined
        ? { urlIngestTimeoutMs: cfgObj.urlIngestTimeoutMs }
        : {}),
      ...('urlIngestAllowedPorts' in cfgObj && cfgObj.urlIngestAllowedPorts !== undefined
        ? { urlIngestAllowedPorts: cfgObj.urlIngestAllowedPorts }
        : {}),
      ...('wechatOutboundFileMaxBytes' in cfgObj && cfgObj.wechatOutboundFileMaxBytes !== undefined
        ? { wechatOutboundFileMaxBytes: cfgObj.wechatOutboundFileMaxBytes }
        : {}),
      ...('wechatOutboundMaxAttachments' in cfgObj &&
      cfgObj.wechatOutboundMaxAttachments !== undefined
        ? { wechatOutboundMaxAttachments: cfgObj.wechatOutboundMaxAttachments }
        : {}),
    }
    this.config = resolvedConfig

    this.vault = new ExternalCredentialVault({
      masterKey: resolvedConfig.masterKey,
      previousMasterKeys: resolvedConfig.previousMasterKeys,
      sessionSecret: resolvedConfig.sessionSecret,
      authMode: resolvedConfig.authMode,
      isProduction: resolvedConfig.isProduction,
      onWarn: options.onWarn,
    })

    this.leaseManager = new PollerLeaseManager(options.pool, {
      leaseOwner: options.leaseOwner,
      claimScanIntervalMs: options.claimScanIntervalMs,
      now: options.now,
    })

    const maxUploadBytes =
      'maxUploadBytes' in cfgObj && typeof cfgObj.maxUploadBytes === 'number'
        ? cfgObj.maxUploadBytes
        : undefined
    const maxProjectStorageBytes =
      'maxProjectStorageBytes' in cfgObj && typeof cfgObj.maxProjectStorageBytes === 'number'
        ? cfgObj.maxProjectStorageBytes
        : undefined

    this.ingestService = new ExternalIngestService({
      pool: options.pool,
      store: options.store,
      storage: options.storage,
      vault: this.vault,
      leaseManager: this.leaseManager,
      emitMeshEvent: options.emitMeshEvent,
      maxUploadBytes,
      maxProjectStorageBytes,
      defaultDebounceWindowMs: resolvedConfig.defaultDebounceWindowMs,
      batchPollIntervalMs: resolvedConfig.batchPollIntervalMs,
      now: options.now,
    })

    this.urlIngest = new UrlIngestAdapter({
      ingestService: this.ingestService,
      fetchOptions: {
        maxBytes: resolvedConfig.urlIngestMaxBytes,
        timeoutMs: resolvedConfig.urlIngestTimeoutMs,
        allowedPorts: resolvedConfig.urlIngestAllowedPorts,
        ...options.fetchOptions,
      },
      now: options.now,
    })

    this.ingestService.registerConnector(this.urlIngest)

    const wxOpts = options.wechatIlink ?? {}
    this.wechatProtocol = new WechatIlinkProtocolClient({
      skRouteTag: env.WECHAT_ILINK_SK_ROUTE_TAG?.trim() || null,
      ...wxOpts.protocol,
    })

    const wxConnectorOpts: WechatIlinkConnectorOptions = {
      protocolClient: this.wechatProtocol,
      urlIngest: this.urlIngest,
      maxUploadBytes,
      cdnBaseUrl: wxOpts.cdnBaseUrl,
      asrConfig: options.asrConfig,
      cdnDownloadOptions: wxOpts.cdnDownloadOptions,
      decodeSilkToWav: wxOpts.decodeSilkToWav,
      getUpdatesTimeoutMs: wxOpts.getUpdatesTimeoutMs,
      typingTicketTtlMs: wxOpts.typingTicketTtlMs,
      typingTimeoutMs: wxOpts.typingTimeoutMs,
      errorBackoffBaseMs: wxOpts.errorBackoffBaseMs,
      errorBackoffMaxMs: wxOpts.errorBackoffMaxMs,
      onStaleToken: (ep, code) => this.ingestService.markEndpointReauthRequired(ep, code),
      now: options.now,
    }
    this.wechatIlink = new WechatIlinkConnector(wxConnectorOpts)
    this.ingestService.registerConnector(this.wechatIlink)

    this.wechatQr = new WechatIlinkQrService({
      ingestService: this.ingestService,
      protocolClient: this.wechatProtocol,
      cdnBaseUrl: wxOpts.cdnBaseUrl,
      sessionTtlMs: wxOpts.qrSessionTtlMs,
      qrStatusTimeoutMs: wxOpts.qrStatusTimeoutMs,
      now: options.now,
    })

    const extraSecrets = [
      ...(options.replyExtraSecrets ?? []),
      ...(resolvedConfig.sessionSecret ? [resolvedConfig.sessionSecret] : []),
    ]
    this.channelReply = new ChannelReplyService({
      pool: options.pool,
      store: options.store,
      storage: options.storage,
      vault: this.vault,
      wechatProtocol: this.wechatProtocol,
      getEndpointById: async (endpointId) => this.channelAuthority.getChannelRecordById(endpointId),
      onStaleToken: (ep, code) => this.ingestService.markEndpointReauthRequired(ep, code),
      rateLimiter: options.replyRateLimiter,
      outboundFileMaxBytes: wxOpts.outboundFileMaxBytes ?? resolvedConfig.wechatOutboundFileMaxBytes,
      outboundMaxAttachments:
        wxOpts.outboundMaxAttachments ?? resolvedConfig.wechatOutboundMaxAttachments,
      outboundUploadTimeoutMs:
        wxOpts.outboundUploadTimeoutMs ?? resolvedConfig.wechatOutboundUploadTimeoutMs,
      outboundLargeFileThresholdBytes:
        wxOpts.outboundLargeFileThresholdBytes ??
        resolvedConfig.wechatOutboundLargeFileThresholdBytes,
      outboundLargeFileTimeoutMs:
        wxOpts.outboundLargeFileTimeoutMs ?? resolvedConfig.wechatOutboundLargeFileTimeoutMs,
      outboundTotalUploadBudgetMs:
        wxOpts.outboundTotalUploadBudgetMs ?? resolvedConfig.wechatOutboundTotalUploadBudgetMs,
      cdnBaseUrl: wxOpts.cdnBaseUrl,
      cdnUploadOptions: wxOpts.cdnUploadOptions,
      extraSecrets,
      now: options.now,
    })
    this.channelAuthority = new LocalChannelAuthority({
      pool: options.pool,
      replyService: this.channelReply,
    })
    this.ingestService.setChannelAuthority(this.channelAuthority)
  }

  registerConnector(connector: IngestConnector): void {
    this.ingestService.registerConnector(connector)
  }

  start(): void {
    this.ingestService.start()
  }

  async stop(): Promise<void> {
    this.wechatQr.clearAllSessions()
    await this.ingestService.stop()
  }

  // ---- Convenience Facade Methods -----------------------------------------------------------------------

  startWechatQrSession(
    ownerSubject: string,
    rawBody?: unknown,
    signal?: AbortSignal,
  ): Promise<WechatQrStartResponse> {
    return this.wechatQr.startQrSession(ownerSubject, rawBody, signal)
  }

  pollWechatQrStatus(
    ownerSubject: string,
    sessionId: string,
    options?: { verifyCode?: string; signal?: AbortSignal },
  ): Promise<WechatQrStatusResponse> {
    return this.wechatQr.pollQrStatus(ownerSubject, sessionId, options)
  }

  ingestUrl(
    ownerSubject: string,
    rawInput: unknown,
    fetchOverrides?: SsrfFetchOptions,
  ): Promise<UrlIngestResponse> {
    return this.urlIngest.ingestUrl(ownerSubject, rawInput, fetchOverrides)
  }

  listEndpoints(ownerSubject: string): Promise<ExternalEndpointSummary[]> {
    return this.ingestService.listEndpoints(ownerSubject)
  }

  getEndpoint(ownerSubject: string, endpointId: string): Promise<ExternalEndpointSummary> {
    return this.ingestService.getEndpointSummary(ownerSubject, endpointId)
  }

  createEndpoint(
    ownerSubject: string,
    rawBody: unknown,
    credentials?: Record<string, unknown> | null,
  ): Promise<ExternalEndpointSummary> {
    return this.ingestService.createEndpoint(ownerSubject, rawBody, credentials)
  }

  updateEndpoint(
    ownerSubject: string,
    endpointId: string,
    rawBody: unknown,
  ): Promise<ExternalEndpointSummary> {
    return this.ingestService.updateEndpoint(ownerSubject, endpointId, rawBody)
  }

  revokeEndpoint(
    ownerSubject: string,
    endpointId: string,
  ): Promise<{ ok: true; id: string; status: 'revoked' }> {
    return this.ingestService.revokeEndpoint(ownerSubject, endpointId)
  }

  listBatches(
    ownerSubject: string,
    filters?: { endpointId?: string; targetProjectId?: string; limit?: number },
  ): Promise<ExternalIngestBatchSummary[]> {
    return this.ingestService.listBatches(ownerSubject, filters)
  }

  enqueueItem(item: NormalizedIngestItem): Promise<EnqueueExternalItemResult> {
    return this.ingestService.enqueueItem(item)
  }

  flushDueBatchesOnce(nowOverride?: Date, maxBatches?: number): Promise<FlushBatchResult[]> {
    return this.ingestService.flushDueBatchesOnce(nowOverride, maxBatches)
  }

  replyExternalChannel(
    input: DispatchExternalChannelReplyInput,
  ): Promise<ExternalChannelReplyResponse> {
    return this.channelAuthority.dispatchReply(input)
  }
}

export function createExternalIngestDomain(
  options: CreateExternalIngestDomainOptions,
): ExternalIngestDomain {
  return new ExternalIngestDomain(options)
}
