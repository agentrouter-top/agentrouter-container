// Unified append-only project timeline events.
// Every event carries a monotonic per-project `seq` integer so clients and local Agents
// can catch up losslessly via `afterSeq` after PC sleep, network drops, or restarts.
import { z } from 'zod'
import {
  CardResponseActionSchema,
  CardStatusSchema,
  CardTypeSchema,
  InteractiveCardSchema,
} from './cards.ts'

export const EventActorRoleSchema = z.enum(['customer', 'agent', 'system'])
export type EventActorRole = z.infer<typeof EventActorRoleSchema>

export const EventActorSchema = z.object({
  role: EventActorRoleSchema,
  id: z.string().min(1),
  name: z.string().optional(),
})
export type EventActor = z.infer<typeof EventActorSchema>

export const EventLaneSchema = z.enum(['frontdesk', 'worker', 'system'])
export type EventLane = z.infer<typeof EventLaneSchema>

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

export const EventPayloadSchema = z.discriminatedUnion('kind', [
  TextEventBodySchema,
  MilestoneEventBodySchema,
  CardEventBodySchema,
  CardResponseEventBodySchema,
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
