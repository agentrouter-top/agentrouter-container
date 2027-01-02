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
import { CliStreamTierSchema } from './catalog.ts'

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
  kind: z.enum(['file', 'voice', 'audio', 'image']).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  url: z.string().max(2048).optional(),
})
export type EventAttachment = z.infer<typeof EventAttachmentSchema>

export const FILE_RECEIPT_ACTIONS = ['read', 'write', 'archive'] as const
export const FileReceiptActionSchema = z.enum(FILE_RECEIPT_ACTIONS)
export type FileReceiptAction = z.infer<typeof FileReceiptActionSchema>

export const FileReceiptSchema = z.object({
  action: FileReceiptActionSchema,
  filename: z.string().trim().min(1).max(260),
  section: z.string().trim().min(1).max(200).optional(),
  fileId: z.string().trim().min(1).max(128).optional(),
})
export type FileReceipt = z.infer<typeof FileReceiptSchema>

export const SourceCitationSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    fileId: z.string().trim().min(1).max(128),
    filename: z.string().trim().min(1).max(260).optional(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    headerLine: z.number().int().positive().optional(),
    excerpt: z.string().max(1200).optional(),
    label: z.string().trim().min(1).max(80).optional(),
  })
  .refine((c) => c.endLine >= c.startLine, {
    message: 'endLine must be >= startLine',
  })
export type SourceCitation = z.infer<typeof SourceCitationSchema>

export const TextEventBodySchema = z.object({
  kind: z.literal('text'),
  body: z.string().min(1),
  format: z.enum(['plain', 'markdown']).default('markdown'),
  attachments: z.array(EventAttachmentSchema).default([]),
  lane: EventLaneSchema.optional(),
  replyToSeq: z.number().int().positive().optional(),
  replyToExcerpt: z.string().max(240).optional(),
  fileReceipts: z.array(FileReceiptSchema).max(12).optional(),
  citations: z.array(SourceCitationSchema).max(32).optional(),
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

export const UI_COMPONENT_TYPES = [
  'choice',
  'form',
  'comparison',
  'material_request',
  'artifact',
  'vault_proposal',
  'report',
  'space_entry',
  'remix_welcome',
] as const
export const UiComponentTypeSchema = z.enum(UI_COMPONENT_TYPES)
export type UiComponentType = z.infer<typeof UiComponentTypeSchema>

export const UI_COMPONENT_STATUSES = ['open', 'resolved', 'dismissed', 'superseded'] as const
export const UiComponentStatusSchema = z.enum(UI_COMPONENT_STATUSES)
export type UiComponentStatus = z.infer<typeof UiComponentStatusSchema>

export const UiComponentEventBodySchema = z.object({
  kind: z.literal('ui_component'),
  componentId: z.string().min(1).max(128),
  componentType: UiComponentTypeSchema,
  title: z.string().max(300).optional(),
  summary: z.string().max(4000).optional(),
  interactive: z.boolean(),
  requiresBell: z.boolean().optional(),
  status: UiComponentStatusSchema.default('open'),
  supersedesComponentId: z.string().min(1).max(128).optional(),
  props: z.record(z.string(), z.unknown()).default({}),
  lane: EventLaneSchema.optional(),
})
export type UiComponentEventBody = z.infer<typeof UiComponentEventBodySchema>

export const UiInteractionEventBodySchema = z.object({
  kind: z.literal('ui_interaction'),
  componentId: z.string().min(1).max(128),
  componentType: UiComponentTypeSchema,
  action: z.string().min(1).max(64),
  values: z.record(z.string(), z.unknown()).optional(),
  selectedIds: z.array(z.string().min(1).max(128)).max(200).optional(),
  comment: z.string().max(4000).optional(),
})
export type UiInteractionEventBody = z.infer<typeof UiInteractionEventBodySchema>

export const MaterialsLandedFileSchema = z.object({
  fileId: z.string().min(1).max(128).optional(),
  filename: z.string().min(1).max(260),
  relativePath: z.string().max(512).optional(),
  bytes: z.number().int().nonnegative().optional(),
  mimeType: z.string().max(160).optional(),
  area: z.enum(['inputs', 'working', 'deliverables', 'personal']).optional(),
})
export type MaterialsLandedFile = z.infer<typeof MaterialsLandedFileSchema>

export const MaterialsLandedEventBodySchema = z.object({
  kind: z.literal('materials_landed'),
  batchId: z.string().min(1).max(128),
  destination: z.enum(['project', 'personal_space']),
  destinationLabel: z.string().min(1).max(120),
  fileCount: z.number().int().nonnegative(),
  folderNames: z.array(z.string().min(1).max(120)).max(32).optional(),
  files: z.array(MaterialsLandedFileSchema).max(200),
})
export type MaterialsLandedEventBody = z.infer<typeof MaterialsLandedEventBodySchema>

export const TURN_STATUS_STATES = ['running', 'done', 'failed'] as const
export const TurnStatusStateSchema = z.enum(TURN_STATUS_STATES)
export type TurnStatusState = z.infer<typeof TurnStatusStateSchema>

export const TurnStatusEventBodySchema = z.object({
  kind: z.literal('turn_status'),
  turnId: z.string().min(1).max(128),
  status: TurnStatusStateSchema,
  label: z.string().min(1).max(120),
  detail: z.string().max(240).optional(),
  replyToSeq: z.number().int().positive().optional(),
  lane: EventLaneSchema.optional(),
})
export type TurnStatusEventBody = z.infer<typeof TurnStatusEventBodySchema>

export const SystemNoticeActionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  action: z.string().min(1).max(64),
  variant: z.enum(['primary', 'secondary', 'danger']).optional(),
  url: z.string().max(2048).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
})
export type SystemNoticeAction = z.infer<typeof SystemNoticeActionSchema>

export const SystemNoticeEventBodySchema = z.object({
  kind: z.literal('system_notice'),
  noticeId: z.string().min(1).max(128),
  noticeType: z.enum([
    'quota_paused',
    'turn_stalled',
    'manual_release_hold',
    'external_signal',
    'delivery_error',
    'info',
  ]),
  tone: z.enum(['info', 'warn', 'error']),
  title: z.string().min(1).max(300),
  detail: z.string().max(4000).optional(),
  actions: z.array(SystemNoticeActionSchema).max(8).optional(),
  supersedesNoticeId: z.string().min(1).max(128).optional(),
  resolved: z.boolean().optional(),
  lane: EventLaneSchema.optional(),
})
export type SystemNoticeEventBody = z.infer<typeof SystemNoticeEventBodySchema>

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

export const CoordinatorReceiptStageSchema = z.enum([
  'received',
  'triaging',
  'dispatching',
  'replying',
])
export type CoordinatorReceiptStage = z.infer<typeof CoordinatorReceiptStageSchema>

export const CoordinatorReceiptEventBodySchema = z.object({
  kind: z.literal('coordinator_receipt'),
  stage: CoordinatorReceiptStageSchema,
  replyToSeq: z.number().int().positive().optional(),
  summary: z.string().max(1000).optional(),
  specialistCount: z.number().int().nonnegative().optional(),
  waveId: z.string().min(1).max(128).optional(),
  lane: EventLaneSchema.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
})
export type CoordinatorReceiptEventBody = z.infer<typeof CoordinatorReceiptEventBodySchema>

export const SpecialistActivityStatusSchema = z.enum([
  'queued',
  'working',
  'reviewing',
  'rejected',
  'revising',
  'done',
  'error',
])
export type SpecialistActivityStatus = z.infer<typeof SpecialistActivityStatusSchema>

export const TeamActivityEventBodySchema = z.object({
  kind: z.literal('team_activity'),
  agentRole: z.string().min(1).max(64),
  agentLabel: z.string().min(1).max(120).optional(),
  status: SpecialistActivityStatusSchema,
  waveId: z.string().min(1).max(128).optional(),
  dispatchId: z.string().min(1).max(128).optional(),
  taskType: z.string().min(1).max(64).optional(),
  targetScope: z.string().max(256).optional(),
  targetFileId: z.string().min(1).max(128).optional(),
  targetSection: z.string().max(256).optional(),
  annotationIds: z.array(z.string().min(1)).max(100).optional(),
  summary: z.string().min(1).max(2000),
  progress: z.number().int().min(0).max(100).optional(),
  lane: EventLaneSchema.optional(),
})
export type TeamActivityEventBody = z.infer<typeof TeamActivityEventBodySchema>

export const AgentHandoffEventBodySchema = z.object({
  kind: z.literal('agent_handoff'),
  fromRole: z.string().min(1).max(64),
  fromLabel: z.string().min(1).max(120).optional(),
  toRole: z.string().min(1).max(64),
  toLabel: z.string().min(1).max(120).optional(),
  waveId: z.string().min(1).max(128).optional(),
  dispatchId: z.string().min(1).max(128).optional(),
  reason: z.string().min(1).max(2000),
  targetSection: z.string().max(256).optional(),
  artifactIds: z.array(z.string().min(1)).max(50).optional(),
  annotationIds: z.array(z.string().min(1)).max(100).optional(),
  lane: EventLaneSchema.optional(),
})
export type AgentHandoffEventBody = z.infer<typeof AgentHandoffEventBodySchema>

export const AgentChallengeOutcomeSchema = z.enum([
  'rejected',
  'rewrite_requested',
  'verified',
  'resolved',
])
export type AgentChallengeOutcome = z.infer<typeof AgentChallengeOutcomeSchema>

export const AgentChallengeEventBodySchema = z.object({
  kind: z.literal('agent_challenge'),
  challengerRole: z.string().min(1).max(64),
  challengerLabel: z.string().min(1).max(120).optional(),
  targetRole: z.string().min(1).max(64),
  targetLabel: z.string().min(1).max(120).optional(),
  outcome: AgentChallengeOutcomeSchema,
  severity: z.enum(['minor', 'major', 'blocking']).default('major'),
  waveId: z.string().min(1).max(128).optional(),
  dispatchId: z.string().min(1).max(128).optional(),
  targetFileId: z.string().min(1).max(128).optional(),
  targetSection: z.string().max(256).optional(),
  annotationIds: z.array(z.string().min(1)).max(100).optional(),
  issueSummary: z.string().min(1).max(2000),
  rewriteInstruction: z.string().max(2000).optional(),
  round: z.number().int().positive().default(1),
  lane: EventLaneSchema.optional(),
})
export type AgentChallengeEventBody = z.infer<typeof AgentChallengeEventBodySchema>

export const CanvasActivityEventBodySchema = z.object({
  kind: z.literal('canvas_activity'),
  agentRole: z.string().min(1).max(64),
  agentLabel: z.string().min(1).max(120).optional(),
  action: z.enum(['reading', 'editing', 'reviewing', 'diff_ready', 'idle']),
  targetKind: z.enum(['file', 'space_file']).default('file'),
  targetId: z.string().min(1).max(128).optional(),
  filename: z.string().min(1).max(260).optional(),
  sectionTitle: z.string().max(300).optional(),
  annotationIds: z.array(z.string().min(1)).max(100).optional(),
  waveId: z.string().min(1).max(128).optional(),
  dispatchId: z.string().min(1).max(128).optional(),
  summary: z.string().max(1000).optional(),
  lane: EventLaneSchema.optional(),
})
export type CanvasActivityEventBody = z.infer<typeof CanvasActivityEventBodySchema>

export const LIFECYCLE_BUCKETS = ['input', 'process', 'output', 'final'] as const
export const LifecycleBucketSchema = z.enum(LIFECYCLE_BUCKETS)
export type LifecycleBucket = z.infer<typeof LifecycleBucketSchema>

export const FILE_UPDATED_OPERATIONS = [
  'uploaded',
  'replaced',
  'rolled_back',
  'renamed',
  'moved',
  'trashed',
  'restored',
  'external_mounted',
  'external_unmounted',
] as const
export const FileUpdatedOperationSchema = z.enum(FILE_UPDATED_OPERATIONS)
export type FileUpdatedOperation = z.infer<typeof FileUpdatedOperationSchema>

export const FileUpdatedEventBodySchema = z.object({
  kind: z.literal('file_updated'),
  fileId: z.string().min(1).max(128),
  filename: z.string().min(1).max(260),
  area: z.enum(['inputs', 'working', 'deliverables']).optional(),
  version: z.string().max(64).optional(),
  previousFileId: z.string().min(1).max(128).optional(),
  previousVersion: z.string().max(64).optional(),
  agentRole: z.string().min(1).max(64).optional(),
  agentLabel: z.string().min(1).max(120).optional(),
  summary: z.string().max(1000).optional(),
  waveId: z.string().min(1).max(128).optional(),
  lane: EventLaneSchema.optional(),
  operation: FileUpdatedOperationSchema.optional(),
  lifecycleBucket: LifecycleBucketSchema.optional(),
  versionNum: z.number().int().positive().optional(),
  affectedFileIds: z.array(z.string().min(1)).max(200).optional(),
})
export type FileUpdatedEventBody = z.infer<typeof FileUpdatedEventBodySchema>

export const SIGNAL_EVENT_TYPE_REGEX = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}\.v1$/

export const SIGNAL_SEVERITIES = ['info', 'warn', 'critical'] as const
export const SignalSeveritySchema = z.enum(SIGNAL_SEVERITIES)
export type SignalSeverity = z.infer<typeof SignalSeveritySchema>

export const SignalEnvelopeSchema = z.object({
  event_id: z.string().min(1).max(128),
  event_type: z.string().regex(SIGNAL_EVENT_TYPE_REGEX),
  schema_version: z.literal('v1'),
  occurred_at: z.string().datetime({ offset: true }),
  source: z.string().min(1).max(128),
  severity: SignalSeveritySchema,
  subject: z.string().min(1).max(256),
  dedupe_key: z.string().min(1).max(256),
  trace_id: z.string().min(1).max(128),
  payload: z.record(z.string(), z.unknown()).default({}),
})
export type SignalEnvelope = z.infer<typeof SignalEnvelopeSchema>

export const SignalReceivedEventBodySchema = z.object({
  kind: z.literal('signal_received'),
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  source: z.string().min(1),
  severity: SignalSeveritySchema,
  subject: z.string().min(1),
  dedupeKey: z.string().min(1),
  traceId: z.string().min(1),
  occurredAt: z.string().min(1),
  caseId: z.string().min(1),
  coalesced: z.boolean().default(false),
  occurrenceCount: z.number().int().positive().default(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  lane: EventLaneSchema.optional(),
})
export type SignalReceivedEventBody = z.infer<typeof SignalReceivedEventBodySchema>

export const SubagentTreeNodeSchema = z.object({
  conversationId: z.string().min(1).max(160),
  parentConversationId: z.string().min(1).max(160).nullable().default(null),
  role: z.string().min(1).max(120),
  typeName: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(128).optional(),
  depth: z.number().int().nonnegative().max(16),
  status: z.enum(['running', 'done', 'error']).default('running'),
  stepCount: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  toolNames: z.array(z.string().min(1).max(128)).max(64).optional(),
  toolSummaries: z.array(z.string().min(1).max(300)).max(32).optional(),
  thinkingSummary: z.string().max(500).optional(),
})
export type SubagentTreeNode = z.infer<typeof SubagentTreeNodeSchema>

export const SubagentTreeEventBodySchema = z.object({
  kind: z.literal('subagent_tree'),
  rootConversationId: z.string().min(1).max(160),
  tier: CliStreamTierSchema,
  totalNodes: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
  nodes: z.array(SubagentTreeNodeSchema).max(128),
  summary: z.string().max(1000).optional(),
  waveId: z.string().min(1).max(128).optional(),
  lane: EventLaneSchema.optional(),
})
export type SubagentTreeEventBody = z.infer<typeof SubagentTreeEventBodySchema>

export const EventPayloadSchema = z.discriminatedUnion('kind', [
  TextEventBodySchema,
  MilestoneEventBodySchema,
  CardEventBodySchema,
  CardResponseEventBodySchema,
  UiComponentEventBodySchema,
  UiInteractionEventBodySchema,
  MaterialsLandedEventBodySchema,
  SystemNoticeEventBodySchema,
  TurnStatusEventBodySchema,
  AnnotationEventBodySchema,
  AnnotationBatchEventBodySchema,
  AnnotationResolutionEventBodySchema,
  CoordinatorReceiptEventBodySchema,
  TeamActivityEventBodySchema,
  AgentHandoffEventBodySchema,
  AgentChallengeEventBodySchema,
  CanvasActivityEventBodySchema,
  FileUpdatedEventBodySchema,
  SignalReceivedEventBodySchema,
  SubagentTreeEventBodySchema,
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

export const PostAgentEventActorInputSchema = z.object({
  name: z.string().max(120).optional(),
  agentRole: z.string().min(1).max(64).optional(),
  agentLabel: z.string().min(1).max(120).optional(),
  waveId: z.string().min(1).max(128).optional(),
  dispatchId: z.string().min(1).max(128).optional(),
})
export type PostAgentEventActorInput = z.infer<typeof PostAgentEventActorInputSchema>

/** Input accepted by POST /api/bridge/v1/projects/:projectId/events */
export const PostAgentEventInputSchema = z.object({
  idempotencyKey: z.string().min(1).max(128).optional(),
  actor: PostAgentEventActorInputSchema.optional(),
  payload: z.discriminatedUnion('kind', [
    TextEventBodySchema,
    MilestoneEventBodySchema,
    z.object({
      kind: z.literal('card'),
      cardId: z.string().min(1).optional(),
      card: InteractiveCardSchema,
    }),
    UiComponentEventBodySchema.extend({
      componentId: UiComponentEventBodySchema.shape.componentId.default(() => `uic_${crypto.randomUUID().slice(0, 12)}`),
    }),
    SystemNoticeEventBodySchema,
    TurnStatusEventBodySchema,
    CoordinatorReceiptEventBodySchema,
    TeamActivityEventBodySchema,
    AgentHandoffEventBodySchema,
    AgentChallengeEventBodySchema,
    CanvasActivityEventBodySchema,
    FileUpdatedEventBodySchema,
    SubagentTreeEventBodySchema,
  ]),
})
export type PostAgentEventInput = z.input<typeof PostAgentEventInputSchema>
