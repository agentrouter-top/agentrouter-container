// Domain-agnostic artifact anchoring, preset markers, and project annotation schemas.
// Shared identically across any container type (text artifacts, tables, media timelines, spatial regions).
import { z } from 'zod'
import { EventActorSchema } from './actors.ts'

export const ANNOTATION_LOCATOR_KINDS = [
  'text_quote',
  'block',
  'page_region',
  'cell_range',
  'time_range',
  'custom',
] as const

export const ArtifactLocatorSchema = z.object({
  kind: z.enum(ANNOTATION_LOCATOR_KINDS),
  exact: z.string().min(1).max(2000).optional(),
  prefix: z.string().max(200).optional(),
  suffix: z.string().max(200).optional(),
  blockPath: z.string().max(256).optional(),
  sectionTitle: z.string().max(300).optional(),
  page: z.number().int().positive().optional(),
  rect: z
    .object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      w: z.number().min(0).max(1),
      h: z.number().min(0).max(1),
    })
    .optional(),
  cellRef: z.string().max(64).optional(),
  startMs: z.number().int().nonnegative().optional(),
  endMs: z.number().int().nonnegative().optional(),
  custom: z.record(z.string(), z.unknown()).optional(),
})
export type ArtifactLocator = z.infer<typeof ArtifactLocatorSchema>

export const ANNOTATION_TARGET_KINDS = ['file', 'space_file', 'timeline_event'] as const
export const AnnotationTargetKindSchema = z.enum(ANNOTATION_TARGET_KINDS)
export type AnnotationTargetKind = z.infer<typeof AnnotationTargetKindSchema>

export const ArtifactAnchorSchema = z.object({
  targetKind: AnnotationTargetKindSchema.default('file'),
  targetId: z.string().min(1).max(128),
  version: z.string().max(64).optional(),
  locator: ArtifactLocatorSchema,
})
export type ArtifactAnchor = z.infer<typeof ArtifactAnchorSchema>

export const ANNOTATION_INTENTS = [
  'revise',
  'clarify',
  'verify',
  'flag_risk',
  'approve',
  'custom',
] as const
export type AnnotationIntent = (typeof ANNOTATION_INTENTS)[number]

export const AnnotationPresetSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,48}$/),
  label: z.string().min(1).max(32),
  intent: z.enum(ANNOTATION_INTENTS).default('revise'),
  tone: z.enum(['neutral', 'accent', 'warn', 'danger', 'success']).default('accent'),
  requiresComment: z.boolean().default(false),
  description: z.string().max(200).optional(),
})
export type AnnotationPreset = z.infer<typeof AnnotationPresetSchema>

export const DEFAULT_FALLBACK_ANNOTATION_PRESETS: AnnotationPreset[] = [
  AnnotationPresetSchema.parse({
    id: 'revise',
    label: '需修订',
    intent: 'revise',
    tone: 'accent',
    requiresComment: false,
  }),
  AnnotationPresetSchema.parse({
    id: 'verify',
    label: '待核实',
    intent: 'verify',
    tone: 'warn',
    requiresComment: false,
  }),
  AnnotationPresetSchema.parse({
    id: 'flag_risk',
    label: '风险标记',
    intent: 'flag_risk',
    tone: 'danger',
    requiresComment: false,
  }),
  AnnotationPresetSchema.parse({
    id: 'approve',
    label: '已确认',
    intent: 'approve',
    tone: 'success',
    requiresComment: false,
  }),
]

export const ANNOTATION_STATUSES = [
  'open',
  'triaged',
  'in_progress',
  'resolved',
  'dismissed',
] as const
export type AnnotationStatus = (typeof ANNOTATION_STATUSES)[number]

export const TRIAGE_DECISIONS = [
  'clarify',
  'batch',
  'parallel_dispatch',
  'auto_ack',
] as const
export type TriageDecision = (typeof TRIAGE_DECISIONS)[number]

export const ProjectAnnotationSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  targetKind: AnnotationTargetKindSchema,
  targetId: z.string().min(1),
  anchor: ArtifactAnchorSchema,
  presetId: z.string().min(1),
  presetLabel: z.string().min(1),
  intent: z.enum(ANNOTATION_INTENTS),
  comment: z.string().max(4000).nullable().default(null),
  status: z.enum(ANNOTATION_STATUSES).default('open'),
  batchId: z.string().min(1).nullable().default(null),
  triageDecision: z.enum(TRIAGE_DECISIONS).nullable().default(null),
  specialistRole: z.string().max(64).nullable().default(null),
  createdBy: EventActorSchema,
  eventSeq: z.number().int().nonnegative(),
  resolutionSeq: z.number().int().nonnegative().nullable().default(null),
  resolutionNote: z.string().max(2000).nullable().default(null),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ProjectAnnotation = z.infer<typeof ProjectAnnotationSchema>
