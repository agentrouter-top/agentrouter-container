// `AgentPulse` v1.0 Atomic MCP Tools (`container_pulse_schedule`, `container_pulse_list`,
// `container_pulse_cancel`). Modular extension spread into `createBridgeTools` (`36 -> 39`).
import { z } from 'zod'
import {
  AGENT_PULSE_DEFAULTS,
  AgentPulseSourceSchema,
  AgentPulseStatusSchema,
  CreateBridgePulseRequestBaseSchema,
  isForbiddenAgentPulseFactKey,
  stripInternalXmlTags,
  validateBridgePulseScheduleInput,
  type AgentPulseFacts,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import {
  cancelBridgePulse,
  listBridgePulses,
  scheduleBridgePulse,
} from './client-pulse.ts'
import { collectRuntimeSecrets, scrubSignalText } from './tools-signals.ts'

export const ContainerPulseScheduleInputSchema = CreateBridgePulseRequestBaseSchema.extend({
  projectId: z.string().trim().min(1).max(128),
}).superRefine(validateBridgePulseScheduleInput)
export type ContainerPulseScheduleInput = z.input<typeof ContainerPulseScheduleInputSchema>

export const ContainerPulseListInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  status: z.array(AgentPulseStatusSchema).max(6).optional(),
  source: z.array(AgentPulseSourceSchema).max(3).optional(),
  limit: z.number().int().min(1).max(100).default(30),
})
export type ContainerPulseListInput = z.input<typeof ContainerPulseListInputSchema>

export const ContainerPulseCancelInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  pulseId: z
    .string()
    .trim()
    .regex(/^pls_[a-f0-9]{8,32}$/i, 'pulseId must be a valid pls_* identifier'),
  reason: z.string().trim().max(200).optional(),
})
export type ContainerPulseCancelInput = z.input<typeof ContainerPulseCancelInputSchema>

export interface PulseToolContext {
  client: AgentBridgeClient
}

export interface PulseToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

function scrubPulseNoteForTransport(raw: string, secrets: readonly string[]): string {
  const xmlClean = stripInternalXmlTags(raw)
  return (
    scrubSignalText(xmlClean, secrets)
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH) || '[REDACTED]'
  )
}

function scrubPulseFactsForTransport(
  rawFacts: AgentPulseFacts | undefined,
  secrets: readonly string[],
): AgentPulseFacts | undefined {
  if (!rawFacts) return undefined
  const out: AgentPulseFacts = {}
  for (const [k, v] of Object.entries(rawFacts)) {
    if (!k || isForbiddenAgentPulseFactKey(k)) continue
    if (typeof v === 'string') {
      out[k] = scrubSignalText(stripInternalXmlTags(v), secrets).trim().slice(0, 500)
    } else {
      out[k] = v
    }
  }
  return out
}

export function createPulseTools(ctx: PulseToolContext): PulseToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): PulseToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: toToolJsonSchema(inputSchema),
    execute: async (rawArgs: unknown) => {
      const parsed = inputSchema.parse(rawArgs ?? {})
      return handler(parsed)
    },
  })

  return [
    defineTool(
      'container_pulse_schedule',
      'Schedule a future one-shot (`fireAt`) or recurring (`daily`, `weekly`, or 5-field `cron`) self-reminder pulse for this project (POST /api/bridge/v1/projects/:projectId/pulses). Server enforces <=20 active pulses/project, >=60m minimum recurring interval, Quiet Hours (22:30-08:30 unless overrideQuietHours=true), Dual-Pool reserve protection (auto-downgrades to 0-token passive_index), and <=10 proactive wakeups/24h. Never include secrets in `note`.',
      ContainerPulseScheduleInputSchema,
      async (args) => {
        const secrets = collectRuntimeSecrets([ctx.client.token])
        const cleanNote = scrubPulseNoteForTransport(args.note, secrets)
        const cleanFacts = scrubPulseFactsForTransport(args.facts, secrets)
        return scheduleBridgePulse(ctx.client, args.projectId, {
          ...(args.fireAt ? { fireAt: args.fireAt } : {}),
          ...(args.cron ? { cron: args.cron } : {}),
          ...(args.scheduleKind ? { scheduleKind: args.scheduleKind } : {}),
          ...(args.timeOfDay ? { timeOfDay: args.timeOfDay } : {}),
          ...(args.dayOfWeek !== undefined ? { dayOfWeek: args.dayOfWeek } : {}),
          timezone: args.timezone,
          note: cleanNote,
          ...(cleanFacts ? { facts: cleanFacts } : {}),
          wakeupPolicy: args.wakeupPolicy,
          overrideQuietHours: args.overrideQuietHours,
          ...(args.maxFires !== undefined ? { maxFires: args.maxFires } : {}),
          targetRole: args.targetRole,
          ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        })
      },
    ),

    defineTool(
      'container_pulse_list',
      'List scheduled or deferred AgentPulse reminders and situational cues for projectId (GET /api/bridge/v1/projects/:projectId/pulses), along with active pulse count and 24h proactive wakeup cap utilization.',
      ContainerPulseListInputSchema,
      async (args) => {
        return listBridgePulses(ctx.client, args.projectId, {
          ...(args.status ? { status: args.status } : {}),
          ...(args.source ? { source: args.source } : {}),
          limit: args.limit,
        })
      },
    ),

    defineTool(
      'container_pulse_cancel',
      'Idempotently cancel an active or deferred AgentPulse reminder belonging to projectId (DELETE /api/bridge/v1/projects/:projectId/pulses/:pulseId).',
      ContainerPulseCancelInputSchema,
      async (args) => {
        return cancelBridgePulse(ctx.client, args.projectId, args.pulseId)
      },
    ),
  ]
}
