// Async Office Document Render & Visual Verify MCP protocol contracts (PR #107).
// Strictly non-PII, aggregate structural layout metrics — ZERO raw document prose!
import { z } from 'zod'

export const OFFICE_VERIFY_JOB_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
] as const
export const OfficeVerifyJobStatusSchema = z.enum(OFFICE_VERIFY_JOB_STATUSES)
export type OfficeVerifyJobStatus = z.infer<typeof OfficeVerifyJobStatusSchema>

export const OFFICE_VERIFY_SUPPORTED_EXTENSIONS = [
  '.docx',
  '.pptx',
  '.xlsx',
  '.doc',
  '.ppt',
  '.xls',
  '.odt',
  '.ods',
  '.odp',
] as const
export type OfficeVerifySupportedExtension = (typeof OFFICE_VERIFY_SUPPORTED_EXTENSIONS)[number]

export const OFFICE_VERIFY_MAX_ACTIVE_JOBS_PER_PROJECT = 5 as const
export const OFFICE_VERIFY_CACHE_TTL_MS = 600_000 as const

export const CreateOfficeVerifyJobRequestSchema = z
  .object({
    fileId: z.string().trim().min(1).max(128).optional(),
    path: z.string().trim().min(1).max(1024).optional(),
    notifyOnComplete: z.boolean().default(true),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .refine((v) => Boolean(v.fileId || v.path), {
    message: 'Either fileId or path is required',
  })
export type CreateOfficeVerifyJobRequest = z.input<typeof CreateOfficeVerifyJobRequestSchema>

export const OfficeVerifyOrientationSummarySchema = z.enum([
  'portrait',
  'landscape',
  'square',
  'mixed',
  'unknown',
])
export type OfficeVerifyOrientationSummary = z.infer<typeof OfficeVerifyOrientationSummarySchema>

export const OfficeVerifyMetricsSchema = z.object({
  pageCount: z.number().int().nonnegative(),
  pdfBytes: z.number().int().nonnegative(),
  sourceBytes: z.number().int().nonnegative(),
  conversionMs: z.number().int().nonnegative(),
  emptyPageCount: z.number().int().nonnegative(),
  suspectedOverflowPages: z.array(z.number().int().positive()).max(200).default([]),
  previewPdfUrl: z.string().trim().min(1).max(512).optional(),
  warnings: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
  cacheHit: z.boolean().optional(),
  orientationSummary: OfficeVerifyOrientationSummarySchema.optional(),
})
export type OfficeVerifyMetrics = z.infer<typeof OfficeVerifyMetricsSchema>

export const OfficeVerifyJobDtoSchema = z.object({
  id: z.string().min(1).max(64),
  projectId: z.string().min(1).max(128),
  ownerSubject: z.string().min(1).max(256),
  fileId: z.string().min(1).max(128),
  filePath: z.string().min(1).max(1024),
  fileSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  mimeType: z.string().min(1).max(200),
  status: OfficeVerifyJobStatusSchema,
  notifyOnComplete: z.boolean(),
  idempotencyKey: z.string().min(1).max(128).nullable().default(null),
  attempts: z.number().int().nonnegative(),
  metrics: OfficeVerifyMetricsSchema.nullable().default(null),
  errorCode: z.string().max(128).nullable().default(null),
  errorMessage: z.string().max(500).nullable().default(null),
  meshSignalId: z.string().max(64).nullable().default(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().default(null),
})
export type OfficeVerifyJobDto = z.infer<typeof OfficeVerifyJobDtoSchema>

export const CreateOfficeVerifyJobResponseSchema = z.object({
  ok: z.literal(true),
  job: OfficeVerifyJobDtoSchema,
  deduplicated: z.boolean().default(false),
  cached: z.boolean().default(false),
})
export type CreateOfficeVerifyJobResponse = z.infer<typeof CreateOfficeVerifyJobResponseSchema>

export const GetOfficeVerifyJobResponseSchema = z.object({
  ok: z.literal(true),
  job: OfficeVerifyJobDtoSchema,
})
export type GetOfficeVerifyJobResponse = z.infer<typeof GetOfficeVerifyJobResponseSchema>

export const ListOfficeVerifyJobsResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.string().min(1).max(128),
  jobs: z.array(OfficeVerifyJobDtoSchema),
})
export type ListOfficeVerifyJobsResponse = z.infer<typeof ListOfficeVerifyJobsResponseSchema>
