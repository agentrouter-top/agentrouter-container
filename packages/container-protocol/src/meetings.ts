// Multi-App Declarative Audio & Meeting Capture Substrate (`会议长时录音 & 音频导入转写底座`)
// Protocol contracts shared across container-runtime server, agent-bridge, and web clients.
// Dependency-free (zod only) so `catalog.ts` imports it with ZERO ESM cycles.
import { z } from 'zod'

// ---- 1. Core Enums ---------------------------------------------------------------------------------------

export const MEETING_SOURCE_KINDS = ['live_recording', 'file_import', 'external_drop'] as const
export const MeetingSourceKindSchema = z.enum(MEETING_SOURCE_KINDS)
export type MeetingSourceKind = z.infer<typeof MeetingSourceKindSchema>

export const MEETING_SESSION_STATUSES = [
  'recording',
  'paused',
  'uploading',
  'finalizing',
  'completed',
  'handed_off',
  'failed',
  'cancelled',
] as const
export const MeetingSessionStatusSchema = z.enum(MEETING_SESSION_STATUSES)
export type MeetingSessionStatus = z.infer<typeof MeetingSessionStatusSchema>

export const MEETING_CHUNK_STATUSES = [
  'uploaded',
  'queued',
  'transcribing',
  'transcribed',
  'failed',
] as const
export const MeetingChunkStatusSchema = z.enum(MEETING_CHUNK_STATUSES)
export type MeetingChunkStatus = z.infer<typeof MeetingChunkStatusSchema>

export const MEETING_DIARIZATION_MODES = ['rolling_overlap', 'global_pass'] as const
export const MeetingDiarizationModeSchema = z.enum(MEETING_DIARIZATION_MODES)
export type MeetingDiarizationMode = z.infer<typeof MeetingDiarizationModeSchema>

export const MEETING_ASR_PAUSE_REASONS = [
  'budget_ceiling',
  'reserve_only',
  'quota_exhausted',
  'upstream_backoff',
  'entitlement_duration_cap',
] as const
export const MeetingAsrPauseReasonSchema = z.enum(MEETING_ASR_PAUSE_REASONS)
export type MeetingAsrPauseReason = z.infer<typeof MeetingAsrPauseReasonSchema>

export const MEETING_BOOKMARK_TAGS = [
  'highlight',
  'added',
  'modified',
  'removed',
  'excluded',
  'open_question',
] as const
export const MeetingBookmarkTagSchema = z.enum(MEETING_BOOKMARK_TAGS)
export type MeetingBookmarkTag = z.infer<typeof MeetingBookmarkTagSchema>

export const MEETING_BOOKMARK_TAG_LABELS: Readonly<Record<MeetingBookmarkTag, string>> = Object.freeze({
  highlight: '★ 重点',
  added: '★ 新增需求',
  modified: '✎ 修改变更',
  removed: '− 删减',
  excluded: '✕ 明确排除',
  open_question: '? 待确认',
})

// ---- 2. Declarative Recipe Substrate Config (`ContainerDefinition.audioIngest`) --------------------------

export const AudioIngestLiveCaptureConfigSchema = z.object({
  enabled: z.boolean().default(true),
  chunkDurationSec: z.number().int().min(15).max(60).default(45),
  overlapSec: z.number().int().min(0).max(15).default(5),
  maxSessionDurationSec: z.number().int().min(60).max(7200).default(7200),
  maxChunkBytes: z.number().int().min(262_144).max(20_971_520).default(10_485_760),
  defaultDiarizationMode: MeetingDiarizationModeSchema.default('rolling_overlap'),
  silenceAlertSeconds: z.number().int().min(5).max(60).default(10),
})
export type AudioIngestLiveCaptureConfig = z.infer<typeof AudioIngestLiveCaptureConfigSchema>

export const AudioIngestFileImportConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxFileBytes: z.number().int().min(1_048_576).max(524_288_000).default(209_715_200),
  maxDurationSecWithoutFfmpeg: z.number().int().min(60).max(3600).default(3600),
  maxDurationSecWithFfmpeg: z.number().int().min(60).max(14_400).default(7200),
  acceptedExtensions: z
    .array(z.string().regex(/^\.[a-z0-9]{1,10}$/))
    .min(1)
    .max(16)
    .default(['.m4a', '.mp3', '.wav', '.webm', '.ogg', '.aac', '.flac', '.mp4']),
})
export type AudioIngestFileImportConfig = z.infer<typeof AudioIngestFileImportConfigSchema>

export const AudioIngestBillingConfigSchema = z.object({
  lane: z.string().trim().min(1).max(64).default('meeting_asr'),
  defaultSessionBudgetCredits: z.number().int().min(100).max(50_000).default(1500),
  maxSessionBudgetCredits: z.number().int().min(500).max(100_000).default(5000),
  estimatedTokensPerMinute: z.number().int().min(300).max(5000).default(1200),
})
export type AudioIngestBillingConfig = z.infer<typeof AudioIngestBillingConfigSchema>

export const AudioIngestHandoffConfigSchema = z.object({
  defaultAutoHandoffOnFinalize: z.boolean().default(false),
  requireProposalBeforeEdit: z.boolean().default(true),
})
export type AudioIngestHandoffConfig = z.infer<typeof AudioIngestHandoffConfigSchema>

export const DEFAULT_AUDIO_INGEST_LIVE_CAPTURE_CONFIG: AudioIngestLiveCaptureConfig =
  AudioIngestLiveCaptureConfigSchema.parse({})
export const DEFAULT_AUDIO_INGEST_FILE_IMPORT_CONFIG: AudioIngestFileImportConfig =
  AudioIngestFileImportConfigSchema.parse({})
export const DEFAULT_AUDIO_INGEST_BILLING_CONFIG: AudioIngestBillingConfig =
  AudioIngestBillingConfigSchema.parse({})
export const DEFAULT_AUDIO_INGEST_HANDOFF_CONFIG: AudioIngestHandoffConfig =
  AudioIngestHandoffConfigSchema.parse({})

export const AudioIngestSubstrateConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    archiveFolderPath: z.string().trim().min(1).max(160).default('01-原始资料/会议记录'),
    archiveFilenameTemplate: z.string().trim().min(1).max(160).default('{date}_{title}_会议纪要.md'),
    retainSourceAudio: z.boolean().default(true),
    registerSourceAudioArtifact: z.boolean().default(true),
    rawChunkRetentionDays: z.number().int().min(1).max(30).default(7),
    liveCapture: AudioIngestLiveCaptureConfigSchema.default(
      DEFAULT_AUDIO_INGEST_LIVE_CAPTURE_CONFIG,
    ),
    fileImport: AudioIngestFileImportConfigSchema.default(DEFAULT_AUDIO_INGEST_FILE_IMPORT_CONFIG),
    billing: AudioIngestBillingConfigSchema.default(DEFAULT_AUDIO_INGEST_BILLING_CONFIG),
    handoff: AudioIngestHandoffConfigSchema.default(DEFAULT_AUDIO_INGEST_HANDOFF_CONFIG),
  })
  .superRefine((val, ctx) => {
    if (val.billing.maxSessionBudgetCredits < val.billing.defaultSessionBudgetCredits) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['billing', 'maxSessionBudgetCredits'],
        message: 'maxSessionBudgetCredits must be >= defaultSessionBudgetCredits',
      })
    }
  })
export type AudioIngestSubstrateConfig = z.infer<typeof AudioIngestSubstrateConfigSchema>
export type AudioIngestSubstrateConfigInput = z.input<typeof AudioIngestSubstrateConfigSchema>

export const DEFAULT_AUDIO_INGEST_SUBSTRATE_CONFIG: AudioIngestSubstrateConfig =
  AudioIngestSubstrateConfigSchema.parse({})

export function resolveAudioIngestSubstrateConfig(
  configured?: AudioIngestSubstrateConfigInput | AudioIngestSubstrateConfig | null,
): AudioIngestSubstrateConfig {
  if (!configured) return DEFAULT_AUDIO_INGEST_SUBSTRATE_CONFIG
  return AudioIngestSubstrateConfigSchema.parse(configured)
}

// ---- 3. Domain DTO Schemas -------------------------------------------------------------------------------

export const MeetingSpeakerProfileSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
  colorTone: z.string().trim().min(1).max(32).optional(),
})
export type MeetingSpeakerProfile = z.infer<typeof MeetingSpeakerProfileSchema>

export const MeetingSpeakerMapSchema = z.record(
  z.string().trim().min(1).max(32),
  MeetingSpeakerProfileSchema,
)
export type MeetingSpeakerMap = z.infer<typeof MeetingSpeakerMapSchema>

export const MeetingSegmentSchema = z.object({
  id: z.string().min(1).max(64),
  chunkSeq: z.number().int().nonnegative(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  speaker: z.string().min(1).max(32),
  speakerLabel: z.string().min(1).max(80),
  text: z.string(),
})
export type MeetingSegment = z.infer<typeof MeetingSegmentSchema>

export const MeetingBookmarkSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  offsetMs: z.number().int().nonnegative(),
  tag: MeetingBookmarkTagSchema,
  note: z.string().max(1000),
  createdBy: z.string().min(1),
  createdAt: z.string().datetime(),
})
export type MeetingBookmark = z.infer<typeof MeetingBookmarkSchema>

export const MeetingChunkSummarySchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  status: MeetingChunkStatusSchema,
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  offsetMs: z.number().int().nonnegative(),
  isSilent: z.boolean(),
  errorCode: z.string().nullable().default(null),
})
export type MeetingChunkSummary = z.infer<typeof MeetingChunkSummarySchema>

export const MeetingSessionSummarySchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  sourceKind: MeetingSourceKindSchema,
  title: z.string().min(1).max(200),
  status: MeetingSessionStatusSchema,
  diarizationMode: MeetingDiarizationModeSchema,
  asrPausedReason: MeetingAsrPauseReasonSchema.nullable().default(null),
  sourceFilename: z.string().nullable().default(null),
  sourceMimeType: z.string().nullable().default(null),
  targetDeliverableFileId: z.string().nullable().default(null),
  expectedDurationSec: z.number().nonnegative(),
  actualAudioSeconds: z.number().nonnegative(),
  chunkCount: z.number().int().nonnegative(),
  transcribedChunkCount: z.number().int().nonnegative(),
  failedChunkCount: z.number().int().nonnegative(),
  speakerMap: MeetingSpeakerMapSchema,
  budgetCeilingCredits: z.number().int().positive(),
  estimatedCredits: z.number().int().nonnegative(),
  chargedCredits: z.number().int().nonnegative(),
  billableTokensTotal: z.number().int().nonnegative(),
  transcriptFileId: z.string().nullable().default(null),
  transcriptPath: z.string().nullable().default(null),
  audioFileId: z.string().nullable().default(null),
  audioArtifactId: z.string().nullable().default(null),
  handoffEventSeq: z.number().int().positive().nullable().default(null),
  autoHandoffOnFinalize: z.boolean(),
  errorCode: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable().default(null),
  finalizedAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type MeetingSessionSummary = z.infer<typeof MeetingSessionSummarySchema>

export const MeetingSessionDetailSchema = MeetingSessionSummarySchema.extend({
  segments: z.array(MeetingSegmentSchema),
  bookmarks: z.array(MeetingBookmarkSchema),
  chunks: z.array(MeetingChunkSummarySchema),
})
export type MeetingSessionDetail = z.infer<typeof MeetingSessionDetailSchema>

export const MeetingEstimateResponseSchema = z.object({
  enabled: z.boolean(),
  asrConfigured: z.boolean(),
  rateTokensPerMin: z.number().int().positive(),
  estimatedCreditsPerMin: z.number().int().nonnegative(),
  estimatedYuanPerMin: z.number().nonnegative(),
  estimatedDurationSec: z.number().nonnegative(),
  estimatedTotalCredits: z.number().int().nonnegative(),
  estimatedTotalYuan: z.number().nonnegative(),
  workerQuotaState: z.enum(['available', 'reserve_only', 'exhausted']),
  maxAffordableMinutes: z.number().int().nonnegative().nullable(),
  defaultBudgetCeilingCredits: z.number().int().positive(),
  maxBudgetCeilingCredits: z.number().int().positive(),
  chunkDurationSec: z.number().int().positive(),
  overlapSec: z.number().int().nonnegative(),
  maxSessionDurationSec: z.number().int().positive(),
  maxChunkBytes: z.number().int().positive(),
  maxFileBytes: z.number().int().positive(),
  maxDurationSecWithoutFfmpeg: z.number().int().positive(),
  silenceAlertSeconds: z.number().int().positive(),
  acceptedExtensions: z.array(z.string()),
  supportsPresignedDirectUpload: z.boolean(),
})
export type MeetingEstimateResponse = z.infer<typeof MeetingEstimateResponseSchema>

// ---- 4. REST API Request Schemas -------------------------------------------------------------------------

export const CreateMeetingSessionRequestSchema = z.object({
  sourceKind: MeetingSourceKindSchema.default('live_recording'),
  title: z.string().trim().min(1).max(200).optional(),
  diarizationMode: MeetingDiarizationModeSchema.optional(),
  budgetCeilingCredits: z.number().int().min(100).max(100_000).optional(),
  expectedDurationSec: z.number().nonnegative().max(14_400).optional(),
  sourceFilename: z.string().trim().min(1).max(260).optional(),
  sourceMimeType: z.string().trim().min(1).max(160).optional(),
  targetDeliverableFileId: z.string().trim().min(1).max(128).optional(),
  autoHandoffOnFinalize: z.boolean().optional(),
})
export type CreateMeetingSessionRequest = z.input<typeof CreateMeetingSessionRequestSchema>

export const PatchMeetingSessionRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  action: z.enum(['pause', 'resume']).optional(),
  speakerMap: z
    .record(
      z.string().trim().min(1).max(32),
      z.union([z.string().trim().min(1).max(80), MeetingSpeakerProfileSchema]),
    )
    .optional(),
  budgetCeilingCredits: z.number().int().min(100).max(100_000).optional(),
  targetDeliverableFileId: z.string().trim().min(1).max(128).nullable().optional(),
})
export type PatchMeetingSessionRequest = z.input<typeof PatchMeetingSessionRequestSchema>

export const CreateMeetingBookmarkRequestSchema = z.object({
  offsetMs: z.number().int().nonnegative().max(86_400_000),
  tag: MeetingBookmarkTagSchema.default('highlight'),
  note: z.string().trim().max(1000).default(''),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type CreateMeetingBookmarkRequest = z.input<typeof CreateMeetingBookmarkRequestSchema>

export const FinalizeMeetingRequestSchema = z.object({
  expectedChunkCount: z.number().int().min(0).max(1000).optional(),
  autoHandoff: z.boolean().optional(),
  targetDeliverableFileId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(200).optional(),
})
export type FinalizeMeetingRequest = z.input<typeof FinalizeMeetingRequestSchema>

export const HandoffMeetingRequestSchema = z.object({
  targetDeliverableFileId: z.string().trim().min(1).max(128).optional(),
  selectedBookmarkIds: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
  userInstruction: z.string().trim().max(2000).optional(),
})
export type HandoffMeetingRequest = z.input<typeof HandoffMeetingRequestSchema>

export const RetryMeetingRequestSchema = z.object({
  budgetCeilingCredits: z.number().int().min(100).max(100_000).optional(),
})
export type RetryMeetingRequest = z.input<typeof RetryMeetingRequestSchema>

export const ImportPresignMeetingRequestSchema = z.object({
  filename: z.string().trim().min(1).max(260),
  mimeType: z.string().trim().min(1).max(160).optional(),
  bytes: z.number().int().positive(),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((s) => s.toLowerCase())
    .optional(),
  durationMs: z.number().int().nonnegative().max(86_400_000).optional(),
})
export type ImportPresignMeetingRequest = z.input<typeof ImportPresignMeetingRequestSchema>

export const ImportCompleteMeetingRequestSchema = z.object({
  uploadToken: z.string().trim().min(1).max(8192),
  sha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'sha256 must be a 64-character hex string')
    .transform((s) => s.toLowerCase())
    .optional(),
  durationMs: z.number().int().nonnegative().max(86_400_000).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  autoHandoff: z.boolean().optional(),
})
export type ImportCompleteMeetingRequest = z.input<typeof ImportCompleteMeetingRequestSchema>

// ---- 5. SSE Frame Payloads -------------------------------------------------------------------------------

export const MeetingSseSessionUpdatedPayloadSchema = z.object({
  projectId: z.string().min(1),
  session: MeetingSessionSummarySchema,
})
export type MeetingSseSessionUpdatedPayload = z.infer<typeof MeetingSseSessionUpdatedPayloadSchema>

export const MeetingSseChunkTranscribedPayloadSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  offsetMs: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  isSilent: z.boolean(),
  segments: z.array(MeetingSegmentSchema),
  transcribedChunkCount: z.number().int().nonnegative(),
  chunkCount: z.number().int().nonnegative(),
})
export type MeetingSseChunkTranscribedPayload = z.infer<
  typeof MeetingSseChunkTranscribedPayloadSchema
>

export const MeetingSseSessionFinalizedPayloadSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  transcriptFileId: z.string().min(1),
  transcriptPath: z.string().min(1),
  audioFileId: z.string().nullable(),
  audioArtifactId: z.string().nullable(),
  durationSeconds: z.number().nonnegative(),
  speakerCount: z.number().int().nonnegative(),
  bookmarkCount: z.number().int().nonnegative(),
  status: z.enum(['completed', 'handed_off']),
})
export type MeetingSseSessionFinalizedPayload = z.infer<
  typeof MeetingSseSessionFinalizedPayloadSchema
>
