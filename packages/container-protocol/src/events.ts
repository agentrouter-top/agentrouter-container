// Unified append-only project timeline events.
// Every event carries a monotonic per-project `seq` integer so clients and local Agents
// can catch up losslessly via `afterSeq` after PC sleep, network drops, or restarts.
import { z } from 'zod'
import {
  EventActorRoleSchema,
  EventActorSchema,
  EventLaneSchema,
  type EventActor,
  type EventActorRole,
  type EventLane,
} from './actors.ts'
import {
  ANNOTATION_INTENTS,
  ANNOTATION_STATUSES,
  ArtifactAnchorSchema,
  TRIAGE_DECISIONS,
} from './annotations.ts'
import {
  CardResponseActionSchema,
  CardStatusSchema,
  CardTypeSchema,
  InteractiveCardSchema,
} from './cards.ts'

export {
  EventActorRoleSchema,
  EventActorSchema,
  EventLaneSchema,
  type EventActor,
  type EventActorRole,
  type EventLane,
}

export const EventAttachmentSchema = z.object({
  fileId: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  kind: z.enum(['file', 'voice']).optional(),
  durationMs: z.number().int().nonnegative().optional(),
})
export type EventAttachment = z.infer<typeof EventAttachmentSchema>

export const TextEventBodySchema = z.object({
  kind: z.literal('text'),
  body: z.string().min(1),
  format: z.enum(['plain', 'markdown']).default('markdown'),
  attachments: z.array(EventAttachmentSchema).default([]),
  lane: EventLaneSchema.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
})
export type TextEventBody = z.infer<typeof TextEventBodySchema>

export const MilestoneStatusSchema = z.enum(['started', 'in_progress', 'completed', 'blocked'])
export type MilestoneStatus = z.infer<typeof MilestoneStatusSchema>

export const MilestoneEventBodySchema = z.object({
  kind: z.literal('milestone'),
  stageId: z.string().min(1),
  label: z.string().min(1),
  status: MilestoneStatusSchema,
  progress: z.number().int().min(0).max(100).optional(),
  summary: z.string().optional(),
  lane: EventLaneSchema.optional(),
})
export type MilestoneEventBody = z.infer<typeof MilestoneEventBodySchema>

export const CardEventBodySchema = z.object({
  kind: z.literal('card'),
  cardId: z.string().min(1),
  card: InteractiveCardSchema,
  status: CardStatusSchema.default('open'),
})
export type CardEventBody = z.infer<typeof CardEventBodySchema>

export const CardResponseEventBodySchema = z.object({
  kind: z.literal('card_response'),
  cardId: z.string().min(1),
  cardType: CardTypeSchema,
  action: CardResponseActionSchema,
  values: z.record(z.string(), z.unknown()).optional(),
  approvedItemIds: z.array(z.string().min(1)).optional(),
  attachmentFileIds: z.array(z.string().min(1)).optional(),
  chargedCredits: z.number().int().nonnegative().optional(),
  comment: z.string().optional(),
  creditHoldId: z.string().min(1).optional(),
  vaultCommitIds: z.array(z.string().min(1)).optional(),
})
export type CardResponseEventBody = z.infer<typeof CardResponseEventBodySchema>

export const AnnotationEventBodySchema = z.object({
  kind: z.literal('annotation'),
  annotationId: z.string().min(1),
  presetId: z.string().min(1),
  presetLabel: z.string().min(1),
  intent: z.enum(ANNOTATION_INTENTS),
  status: z.enum(ANNOTATION_STATUSES).default('open'),
  anchor: ArtifactAnchorSchema,
  comment: z.string().max(4000).nullable().optional(),
  lane: EventLaneSchema.optional(),
})
export type AnnotationEventBody = z.infer<typeof AnnotationEventBodySchema>

export const AnnotationBatchEventBodySchema = z.object({
  kind: z.literal('annotation_batch'),
  batchId: z.string().min(1),
  annotationIds: z.array(z.string().min(1)).min(1).max(100),
  summary: z.string().max(2000).optional(),
  triageDecision: z.enum(TRIAGE_DECISIONS).optional(),
  lane: EventLaneSchema.optional(),
})
export type AnnotationBatchEventBody = z.infer<typeof AnnotationBatchEventBodySchema>

export const AnnotationResolutionEventBodySchema = z.object({
  kind: z.literal('annotation_resolution'),
  annotationIds: z.array(z.string().min(1)).min(1).max(100),
  status: z.enum(['triaged', 'in_progress', 'resolved', 'dismissed']),
  triageDecision: z.enum(TRIAGE_DECISIONS).optional(),
  specialistRole: z.string().max(64).optional(),
  note: z.string().max(2000).optional(),
  targetAnchor: ArtifactAnchorSchema.optional(),
  lane: EventLaneSchema.optional(),
})
export type AnnotationResolutionEventBody = z.infer<typeof AnnotationResolutionEventBodySchema>

export const EventPayloadSchema = z.discriminatedUnion('kind', [
  TextEventBodySchema,
  MilestoneEventBodySchema,
  CardEventBodySchema,
  CardResponseEventBodySchema,
  AnnotationEventBodySchema,
  AnnotationBatchEventBodySchema,
  AnnotationResolutionEventBodySchema,
])
export type EventPayload = z.infer<typeof EventPayloadSchema>

export const ProjectEventSchema = z.object({
  seq: z.number().int().positive(),
  id: z.string().min(1),
  projectId: z.string().min(1),
  actor: EventActorSchema,
  createdAt: z.string().datetime(),
  payload: EventPayloadSchema,
})
export type ProjectEvent = z.infer<typeof ProjectEventSchema>

/** Input accepted by POST /api/bridge/v1/projects/:projectId/events */
export const PostAgentEventInputSchema = z.object({
  idempotencyKey: z.string().min(1).max(128).optional(),
  payload: z.discriminatedUnion('kind', [
    TextEventBodySchema,
    MilestoneEventBodySchema,
    z.object({
      kind: z.literal('card'),
      cardId: z.string().min(1).optional(),
      card: InteractiveCardSchema,
    }),
  ]),
})
export type PostAgentEventInput = z.input<typeof PostAgentEventInputSchema>
