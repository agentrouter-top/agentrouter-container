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
  DEBOUNCE_WINDOW_MS: 20_000,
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
})

// ---- External Endpoint DTOs (Zero Secret Material Ever Exposed) -----------------------------------------

export const ExternalEndpointSummarySchema = z.object({
  id: z.string().min(1).max(64),
  ownerSubject: z.string().min(1).max(256),
  kind: ExternalEndpointKindSchema,
  displayName: z.string().min(1).max(160),
  status: ExternalEndpointStatusSchema,
  hasCredentials: z.boolean(),
  credentialKid: z.string().min(1).max(64).nullable().default(null),
  config: z.record(z.string(), z.unknown()).default({}),
  defaultTargetUri: z.string().min(1).max(256).nullable().default(null),
  defaultProjectId: z.string().min(1).max(128).nullable().default(null),
  wakeupPolicy: ExternalIngestWakeupPolicySchema.default('passive_index'),
  debounceWindowMs: z.number().int().min(0).max(300_000).default(20_000),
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
  defaultProjectId: z.string().trim().min(1).max(128).nullable().optional(),
  defaultTargetUri: z.string().trim().min(1).max(256).nullable().optional(),
  wakeupPolicy: ExternalIngestWakeupPolicySchema.default('passive_index'),
  debounceWindowMs: z.number().int().min(0).max(300_000).default(20_000),
  config: z.record(z.string(), z.unknown()).default({}),
})
export type CreateExternalEndpointRequest = z.input<typeof CreateExternalEndpointRequestSchema>

export const UpdateExternalEndpointRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(160).optional(),
  status: z.enum(['active', 'paused', 'revoked']).optional(),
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
    displayName: z.string().trim().min(1).max(160).optional(),
    wakeupPolicy: z.enum(['passive_index', 'when_idle']).optional(),
    debounceWindowMs: z.number().int().min(0).max(300_000).optional(),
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
