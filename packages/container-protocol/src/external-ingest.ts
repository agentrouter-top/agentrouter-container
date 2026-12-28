// Universal External Information Source Endpoint Substrate & Built-In `url_ingest` Protocol Schemas.
// All exported symbols use `EXTERNAL_*` / `External*` / `URL_INGEST_*` / `UrlIngest*` prefixes so
// barrel re-export alongside `./agent-mesh.ts` is strictly collision-free.
import { z } from 'zod'

// ---- Constants & Enums -----------------------------------------------------------------------------------

export const EXTERNAL_ENDPOINT_KINDS = [
  'url_ingest',
  'wechat_ilink',
  'meeting_asr',
  'wecom_app',
  'email_drop',
  'webhook',
] as const
export const ExternalEndpointKindSchema = z.enum(EXTERNAL_ENDPOINT_KINDS)
export type ExternalEndpointKind = z.infer<typeof ExternalEndpointKindSchema>

export const EXTERNAL_ENDPOINT_STATUSES = [
  'pending_bind',
  'active',
  'paused',
  'reauth_required',
  'error',
  'revoked',
] as const
export const ExternalEndpointStatusSchema = z.enum(EXTERNAL_ENDPOINT_STATUSES)
export type ExternalEndpointStatus = z.infer<typeof ExternalEndpointStatusSchema>

export const EXTERNAL_ENDPOINT_APP_SCOPES = ['platform_shared', 'app_local'] as const
export const ExternalEndpointAppScopeSchema = z.enum(EXTERNAL_ENDPOINT_APP_SCOPES)
export type ExternalEndpointAppScope = z.infer<typeof ExternalEndpointAppScopeSchema>

export const EXTERNAL_INGEST_WAKEUP_POLICIES = [
  'passive_index',
  'when_idle',
  'urgent',
] as const
export const ExternalIngestWakeupPolicySchema = z.enum(EXTERNAL_INGEST_WAKEUP_POLICIES)
export type ExternalIngestWakeupPolicy = z.infer<typeof ExternalIngestWakeupPolicySchema>

export const EXTERNAL_INGEST_BATCH_STATUSES = [
  'collecting',
  'flushing',
  'completed',
  'failed',
] as const
export const ExternalIngestBatchStatusSchema = z.enum(EXTERNAL_INGEST_BATCH_STATUSES)
export type ExternalIngestBatchStatus = z.infer<typeof ExternalIngestBatchStatusSchema>

export const EXTERNAL_INGEST_ITEM_STATUSES = [
  'staged',
  'archived',
  'deduped',
  'failed',
] as const
export const ExternalIngestItemStatusSchema = z.enum(EXTERNAL_INGEST_ITEM_STATUSES)
export type ExternalIngestItemStatus = z.infer<typeof ExternalIngestItemStatusSchema>

export const EXTERNAL_INGEST_CONTENT_KINDS = [
  'text',
  'image',
  'voice',
  'file',
  'video',
  'url_article',
  'meeting_transcript',
] as const
export const ExternalIngestContentKindSchema = z.enum(EXTERNAL_INGEST_CONTENT_KINDS)
export type ExternalIngestContentKind = z.infer<typeof ExternalIngestContentKindSchema>

export const EXTERNAL_INGEST_TARGET_KINDS = ['project', 'personal_space'] as const
export const ExternalIngestTargetKindSchema = z.enum(EXTERNAL_INGEST_TARGET_KINDS)
export type ExternalIngestTargetKind = z.infer<typeof ExternalIngestTargetKindSchema>

export const URL_INGEST_EXTRACTION_STATUSES = [
  'extracted',
  'pdf_passthrough',
  'text_passthrough',
  'gated_metadata_only',
] as const
export const UrlIngestExtractionStatusSchema = z.enum(URL_INGEST_EXTRACTION_STATUSES)
export type UrlIngestExtractionStatus = z.infer<typeof UrlIngestExtractionStatusSchema>

export const EXTERNAL_INGEST_DEFAULTS = Object.freeze({
  DEBOUNCE_WINDOW_MS: 5_000,
  DEBOUNCE_MAX_WINDOW_MS: 300_000,
  DEBOUNCE_MAX_CAP_MS: 90_000,
  BATCH_MAX_ITEMS_EARLY_FLUSH: 20,
  BATCH_POLL_INTERVAL_MS: 2_000,
  LEASE_TTL_MS: 45_000,
  LEASE_RENEW_INTERVAL_MS: 15_000,
  CLAIM_SCAN_INTERVAL_MS: 5_000,
  URL_INGEST_MAX_BYTES: 5 * 1024 * 1024, // 5 MiB
  URL_INGEST_TIMEOUT_MS: 15_000,
  URL_INGEST_MAX_REDIRECTS: 3,
  URL_INGEST_RATE_LIMIT_PER_MIN: 10,
  WECHAT_CONTEXT_TOKEN_TTL_MS: 24 * 60 * 60 * 1000, // 24h WeChat reply window
  EXTERNAL_REPLY_RATE_LIMIT_PER_MIN: 10,
  EXTERNAL_REPLY_RATE_LIMIT_PER_DAY: 100,
  EXTERNAL_REPLY_IDEMPOTENCY_TTL_MS: 5 * 60 * 1000, // 5 min dedupe TTL
  WECHAT_OUTBOUND_FILE_MAX_BYTES: 20 * 1024 * 1024, // 20 MiB default single-file attachment cap
  WECHAT_OUTBOUND_FILE_HARD_MAX_BYTES: 50 * 1024 * 1024, // 50 MiB hard ceiling
  WECHAT_OUTBOUND_MAX_ATTACHMENTS: 3, // default max attachments per reply
  WECHAT_OUTBOUND_HARD_MAX_ATTACHMENTS: 5, // hard max attachments per reply
  WECHAT_OUTBOUND_UPLOAD_TIMEOUT_MS: 45_000, // 45s per-file upload deadline (<1 MiB native delivery)
  WECHAT_OUTBOUND_LARGE_FILE_THRESHOLD_BYTES: 1024 * 1024, // 1 MiB threshold for fast-fallback budget
  WECHAT_OUTBOUND_LARGE_FILE_TIMEOUT_MS: 12_000, // 12s fast-fallback deadline for >=1 MiB uploads
  WECHAT_OUTBOUND_TOTAL_UPLOAD_BUDGET_MS: 60_000, // 60s total multi-file upload budget (< 90s Bridge timeout)
})

// ---- External Endpoint DTOs (Zero Secret Material Ever Exposed) -----------------------------------------

export const ExternalEndpointSummarySchema = z.object({
  id: z.string().min(1).max(64),
  ownerSubject: z.string().min(1).max(256),
  kind: ExternalEndpointKindSchema,
  displayName: z.string().min(1).max(160),
  status: ExternalEndpointStatusSchema,
  appScope: ExternalEndpointAppScopeSchema.default('platform_shared'),
  hasCredentials: z.boolean(),
  credentialKid: z.string().min(1).max(64).nullable().default(null),
  config: z.record(z.string(), z.unknown()).default({}),
  defaultTargetUri: z.string().min(1).max(256).nullable().default(null),
  defaultProjectId: z.string().min(1).max(128).nullable().default(null),
  wakeupPolicy: ExternalIngestWakeupPolicySchema.default('passive_index'),
  debounceWindowMs: z.number().int().min(0).max(300_000).default(5_000),
  leaseOwner: z.string().min(1).max(160).nullable().default(null),
  leaseExpiresAt: z.string().datetime().nullable().default(null),
  lastHeartbeatAt: z.string().datetime().nullable().default(null),
  lastErrorCode: z.string().min(1).max(128).nullable().default(null),
  lastErrorAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ExternalEndpointSummary = z.infer<typeof ExternalEndpointSummarySchema>

export const CreateExternalEndpointRequestSchema = z.object({
  kind: ExternalEndpointKindSchema,
  displayName: z.string().trim().min(1).max(160),
  status: z.enum(['pending_bind', 'active', 'paused']).optional(),
  appScope: ExternalEndpointAppScopeSchema.optional(),
  defaultProjectId: z.string().trim().min(1).max(128).nullable().optional(),
  defaultTargetUri: z.string().trim().min(1).max(256).nullable().optional(),
  wakeupPolicy: ExternalIngestWakeupPolicySchema.default('passive_index'),
  debounceWindowMs: z.number().int().min(0).max(300_000).default(5_000),
  config: z.record(z.string(), z.unknown()).default({}),
})
export type CreateExternalEndpointRequest = z.input<typeof CreateExternalEndpointRequestSchema>

export const UpdateExternalEndpointRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(160).optional(),
  status: z.enum(['active', 'paused', 'revoked']).optional(),
  appScope: ExternalEndpointAppScopeSchema.optional(),
  defaultProjectId: z.string().trim().min(1).max(128).nullable().optional(),
  defaultTargetUri: z.string().trim().min(1).max(256).nullable().optional(),
  wakeupPolicy: ExternalIngestWakeupPolicySchema.optional(),
  debounceWindowMs: z.number().int().min(0).max(300_000).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
})
export type UpdateExternalEndpointRequest = z.input<typeof UpdateExternalEndpointRequestSchema>

export const ListExternalEndpointsResponseSchema = z.object({
  endpoints: z.array(ExternalEndpointSummarySchema),
})
export type ListExternalEndpointsResponse = z.infer<typeof ListExternalEndpointsResponseSchema>

export const RevokeExternalEndpointResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().min(1).max(64),
  status: z.literal('revoked'),
})
export type RevokeExternalEndpointResponse = z.infer<typeof RevokeExternalEndpointResponseSchema>

// ---- External Ingest Batch & Item DTOs -------------------------------------------------------------------

export const ExternalIngestBatchSummarySchema = z.object({
  id: z.string().min(1).max(64),
  endpointId: z.string().min(1).max(64),
  ownerSubject: z.string().min(1).max(256),
  targetKind: ExternalIngestTargetKindSchema,
  targetProjectId: z.string().min(1).max(128).nullable().default(null),
  batchKey: z.string().min(1).max(256),
  status: ExternalIngestBatchStatusSchema,
  itemCount: z.number().int().nonnegative(),
  flushAfterAt: z.string().datetime(),
  archivedPaths: z.array(z.string()).default([]),
  meshSignalId: z.string().min(1).max(64).nullable().default(null),
  receiptSentAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ExternalIngestBatchSummary = z.infer<typeof ExternalIngestBatchSummarySchema>

export const ExternalIngestItemSummarySchema = z.object({
  id: z.string().min(1).max(64),
  batchId: z.string().min(1).max(64).nullable().default(null),
  endpointId: z.string().min(1).max(64),
  ownerSubject: z.string().min(1).max(256),
  externalMsgId: z.string().min(1).max(256),
  contentKind: ExternalIngestContentKindSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  mimeType: z.string().min(1).max(200),
  bytes: z.number().int().nonnegative(),
  storageRelPath: z.string().nullable().default(null),
  archivedFileId: z.string().nullable().default(null),
  status: ExternalIngestItemStatusSchema,
  errorCode: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
})
export type ExternalIngestItemSummary = z.infer<typeof ExternalIngestItemSummarySchema>

export const ListExternalIngestBatchesResponseSchema = z.object({
  batches: z.array(ExternalIngestBatchSummarySchema),
})
export type ListExternalIngestBatchesResponse = z.infer<typeof ListExternalIngestBatchesResponseSchema>

// ---- Built-In SSRF-Hardened `url_ingest` DTOs ------------------------------------------------------------

export const UrlIngestRequestSchema = z.object({
  url: z.string().trim().min(1, 'url is required').max(2048),
  projectId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  // Raw URL ingest NEVER permits 'urgent' wakeup
  wakeupPolicy: z.enum(['passive_index', 'when_idle']).default('passive_index'),
})
export type UrlIngestRequest = z.input<typeof UrlIngestRequestSchema>

export const UrlIngestResponseSchema = z.object({
  ok: z.literal(true),
  endpointId: z.string().min(1).max(64),
  batchId: z.string().min(1).max(64),
  itemId: z.string().min(1).max(64),
  targetKind: ExternalIngestTargetKindSchema,
  targetProjectId: z.string().min(1).max(128).nullable(),
  archivedFileId: z.string().min(1).max(128),
  archivedPath: z.string().min(1).max(512),
  title: z.string().min(1).max(200),
  sourceUrl: z.string().min(1).max(2048),
  finalUrl: z.string().min(1).max(2048),
  extractionStatus: UrlIngestExtractionStatusSchema,
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  meshSignalId: z.string().min(1).max(64).nullable().default(null),
  deduplicated: z.boolean().default(false),
  directoryIndexSignature: z.string().min(1).max(64).nullable().optional(),
})
export type UrlIngestResponse = z.infer<typeof UrlIngestResponseSchema>

// ---- WeChat ClawBot iLink QR Bind & Endpoint Summary DTOs (ZERO Secret/Token Fields!) --------------------

/** All 8 empirical QR status values returned by Tencent `/ilink/bot/get_qrcode_status`. */
export const WECHAT_ILINK_QR_RAW_STATUSES = [
  'wait',
  'scaned',
  'scaned_but_redirect',
  'need_verifycode',
  'verify_code_blocked',
  'binded_redirect',
  'expired',
  'confirmed',
] as const
export const WechatIlinkQrRawStatusSchema = z.enum(WECHAT_ILINK_QR_RAW_STATUSES)
export type WechatIlinkQrRawStatus = z.infer<typeof WechatIlinkQrRawStatusSchema>

/** Normalized customer-facing UX status derived from the 8 empirical iLink states. */
export const WECHAT_QR_UX_STATUSES = [
  'waiting',
  'scanned',
  'needs_verify_code',
  'blocked',
  'expired',
  'confirmed',
] as const
export const WechatQrUxStatusSchema = z.enum(WECHAT_QR_UX_STATUSES)
export type WechatQrUxStatus = z.infer<typeof WechatQrUxStatusSchema>

export const WechatQrStartRequestSchema = z
  .object({
    defaultProjectId: z.string().trim().min(1).max(128).nullable().optional(),
    defaultTargetUri: z.string().trim().min(1).max(256).nullable().optional(),
    displayName: z.string().trim().min(1).max(160).optional(),
    appScope: ExternalEndpointAppScopeSchema.optional(),
    wakeupPolicy: z.enum(['passive_index', 'when_idle']).optional(),
    debounceWindowMs: z.number().int().min(0).max(300_000).optional(),
    rebindEndpointId: z.string().trim().min(1).max(64).optional(),
  })
  .default({})
export type WechatQrStartRequest = z.input<typeof WechatQrStartRequestSchema>

export const WechatQrStartResponseSchema = z.object({
  sessionId: z.string().min(1).max(64),
  qrUrl: z.string().min(1).max(2048),
  expiresAt: z.string().datetime(),
})
export type WechatQrStartResponse = z.infer<typeof WechatQrStartResponseSchema>

/** Sanitized WeChat endpoint summary strictly inheriting ZERO secret/token exposure guarantees. */
export const WechatEndpointSummarySchema = ExternalEndpointSummarySchema.extend({
  kind: z.literal('wechat_ilink'),
})
export type WechatEndpointSummary = z.infer<typeof WechatEndpointSummarySchema>

export const WechatQrStatusResponseSchema = z.object({
  sessionId: z.string().min(1).max(64),
  status: WechatQrUxStatusSchema,
  rawStatus: WechatIlinkQrRawStatusSchema,
  expiresAt: z.string().datetime(),
  endpoint: WechatEndpointSummarySchema.nullable().default(null),
  alreadyBound: z.boolean().optional(),
})
export type WechatQrStatusResponse = z.infer<typeof WechatQrStatusResponseSchema>

// ---- Bidirectional Outbound External Channel Reply DTOs (ZERO Secret/Token Exposure!) -------------------

export const ExternalChannelReplyRequestBaseSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  text: z.string().trim().max(2000).optional().default(''),
  shareArtifactIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  shareFileIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  attachFileIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  attachArtifactIds: z.array(z.string().trim().min(1).max(128)).max(5).optional(),
  fallbackToShareLink: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})

export const hasExternalChannelReplyContent = (data: {
  text?: string
  attachFileIds?: readonly string[]
  attachArtifactIds?: readonly string[]
}): boolean =>
  Boolean(
    (data.text && data.text.trim().length > 0) ||
      (data.attachFileIds && data.attachFileIds.length > 0) ||
      (data.attachArtifactIds && data.attachArtifactIds.length > 0),
  )

export const ExternalChannelReplyRequestSchema = ExternalChannelReplyRequestBaseSchema.refine(
  hasExternalChannelReplyContent,
  {
    message: 'Either non-empty text or at least one attachFileIds / attachArtifactIds entry is required',
    path: ['text'],
  },
)
export type ExternalChannelReplyRequest = z.input<typeof ExternalChannelReplyRequestSchema>

export const ExternalChannelSharedLinkSchema = z.object({
  kind: z.enum(['artifact', 'file']),
  sourceId: z.string().min(1).max(128),
  artifactId: z.string().min(1).max(128),
  shareId: z.string().min(1).max(128),
  title: z.string().min(1).max(260),
  sharePath: z.string().min(1).max(512),
  url: z.string().min(1).max(2048),
  reused: z.boolean().default(false),
})
export type ExternalChannelSharedLink = z.infer<typeof ExternalChannelSharedLinkSchema>

export const EXTERNAL_CHANNEL_ATTACHMENT_DELIVERY_MODES = [
  'native_attachment',
  'share_link_fallback',
  'skipped',
] as const
export const ExternalChannelAttachmentDeliveryModeSchema = z.enum(
  EXTERNAL_CHANNEL_ATTACHMENT_DELIVERY_MODES,
)
export type ExternalChannelAttachmentDeliveryMode = z.infer<
  typeof ExternalChannelAttachmentDeliveryModeSchema
>

export const ExternalChannelAttachmentResultSchema = z.object({
  fileId: z.string().min(1).max(128),
  artifactId: z.string().min(1).max(128).optional(),
  filename: z.string().min(1).max(260),
  bytes: z.number().int().nonnegative().optional(),
  mode: ExternalChannelAttachmentDeliveryModeSchema,
  mediaKind: z.enum(['image', 'file']).optional(),
  reason: z.string().min(1).max(200).optional(),
  shareUrl: z.string().min(1).max(2048).optional(),
  shareId: z.string().min(1).max(128).optional(),
})
export type ExternalChannelAttachmentResult = z.infer<
  typeof ExternalChannelAttachmentResultSchema
>

export const ExternalChannelReplyResponseSchema = z.object({
  ok: z.literal(true),
  endpointId: z.string().min(1).max(64),
  channelKind: ExternalEndpointKindSchema,
  deliveredAt: z.string().datetime(),
  deduplicated: z.boolean().default(false),
  scrubApplied: z.boolean().default(false),
  sharedLinks: z.array(ExternalChannelSharedLinkSchema).default([]),
  attachments: z.array(ExternalChannelAttachmentResultSchema).default([]),
  textPreviewLength: z.number().int().nonnegative(),
})
export type ExternalChannelReplyResponse = z.infer<typeof ExternalChannelReplyResponseSchema>
