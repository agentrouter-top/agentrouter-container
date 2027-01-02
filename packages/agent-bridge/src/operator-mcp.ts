// Isolated Operator Control Plane v1 MCP Server (`agentrouter-bridge op-mcp`).
// SECURITY INVARIANT:
//   - `operator_*` tools are NEVER registered inside Project Agent MCP (`createBridgeTools()`).
//   - Strictly speaks `/api/operator/v1/*` using `AR_OPERATOR_TOKEN` / `AR_ADMIN_TOKEN`.
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import {
  OPERATOR_AUDIT_ACTIONS,
  OPERATOR_AUDIT_TARGET_TYPES,
  OperatorGrantCreditsRequestSchema,
  OperatorPatchProjectControlRequestSchema,
  OperatorPatchUserOverridesRequestSchema,
} from '@agentrouter-top/container-protocol'
import { McpStdioServer } from './mcp-server.ts'
import type { OperatorControlPlaneClient } from './operator-client.ts'
import type { BridgeToolDefinition } from './tools.ts'

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

const UserPulseToolInputSchema = z
  .object({
    subject: z.string().trim().min(1).max(128),
    projectLimit: z.number().int().min(1).max(100).optional(),
    includeArchived: z.boolean().optional(),
    gateWindowHours: z.number().int().min(1).max(168).optional(),
    signalLimit: z.number().int().min(1).max(50).optional(),
    deliverableLimit: z.number().int().min(1).max(50).optional(),
  })
  .strict()

const FleetLiveToolInputSchema = z
  .object({
    activeWindowMinutes: z.number().int().min(1).max(1440).optional(),
    windowMinutes: z.number().int().min(5).max(1440).optional(),
  })
  .strict()

const ActivityDigestToolInputSchema = z
  .object({
    hours: z.number().int().min(1).max(168).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    subject: z.string().trim().min(1).max(128).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    maxMessagesPerProject: z.number().int().min(1).max(50).optional(),
  })
  .strict()

const AuditListToolInputSchema = z
  .object({
    limit: z.number().int().min(1).max(200).optional(),
    beforeSeq: z.number().int().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    actor: z.string().trim().min(1).max(128).optional(),
    action: z.enum(OPERATOR_AUDIT_ACTIONS).optional(),
    targetType: z.enum(OPERATOR_AUDIT_TARGET_TYPES).optional(),
    targetId: z.string().trim().min(1).max(256).optional(),
    since: z.string().trim().min(1).optional(),
    until: z.string().trim().min(1).optional(),
  })
  .strict()

const GrantCreditsToolInputSchema = OperatorGrantCreditsRequestSchema.extend({
  subject: z.string().trim().min(1).max(128),
})

const PatchOverridesToolInputSchema = z
  .object({
    subject: z.string().trim().min(1).max(128),
    maxActiveProjects: z.number().int().nonnegative().max(10_000).nullable().optional(),
    dailyTokenCapExempt: z.boolean().nullable().optional(),
    autoRelease: z.boolean().nullable().optional(),
    laneQuotaOverride: z.record(z.string(), z.unknown()).nullable().optional(),
    billingAccountId: z.string().trim().min(1).max(128).optional(),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const ControlProjectToolInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    deliveryReleaseMode: z.enum(['auto', 'manual_release']).optional(),
    status: z.enum(['in_progress', 'archived']).optional(),
    releaseStaleLease: z.literal(true).optional(),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

export function createOperatorTools(client: OperatorControlPlaneClient): BridgeToolDefinition[] {
  return [
    {
      name: 'operator_user_pulse',
      description:
        'Single-call tenant operational pulse (wallet, Dual-Pool laneQuota, Frontdesk vs. Worker token & cache hit ratio, active projects, 24h access gate rejections, pending signals/threads, recent deliverables). Read-only.',
      inputSchema: UserPulseToolInputSchema,
      jsonSchema: toToolJsonSchema(UserPulseToolInputSchema),
      execute: async (raw) => {
        const parsed = UserPulseToolInputSchema.parse(raw ?? {})
        const { subject, ...query } = parsed
        return client.getUserPulse(subject, query)
      },
    },
    {
      name: 'operator_fleet_live',
      description:
        'Single-call live container fleet health: runtime status, active users/projects, Watch executor PID/runner/liveness table, recent 429/403/402/503/5xx counters, and pending signal counts. Read-only.',
      inputSchema: FleetLiveToolInputSchema,
      jsonSchema: toToolJsonSchema(FleetLiveToolInputSchema),
      execute: async (raw) => {
        const parsed = FleetLiveToolInputSchema.parse(raw ?? {})
        return client.getFleetLive(parsed)
      },
    },
    {
      name: 'operator_activity_digest',
      description:
        'Single-call customer activity digest over a time window (1..168h): readable accountName, noise-filtered customer turns & card/UI interactions, deliverables, WeChat/external ingest & mesh delivery status, usage runs/tokens, watchWorkers liveness, and friction hints. Read-only.',
      inputSchema: ActivityDigestToolInputSchema,
      jsonSchema: toToolJsonSchema(ActivityDigestToolInputSchema),
      execute: async (raw) => {
        const parsed = ActivityDigestToolInputSchema.parse(raw ?? {})
        return client.getActivityDigest(parsed)
      },
    },
    {
      name: 'operator_audit_list',
      description:
        'List reverse-chronological immutable Operator Control Plane audit ledger entries with optional filters and keyset pagination (`beforeSeq`). Read-only.',
      inputSchema: AuditListToolInputSchema,
      jsonSchema: toToolJsonSchema(AuditListToolInputSchema),
      execute: async (raw) => {
        const parsed = AuditListToolInputSchema.parse(raw ?? {})
        return client.listAuditLogs(parsed)
      },
    },
    {
      name: 'operator_grant_credits',
      description:
        'Atomically grant or debit wallet credits for a user (or org billing account) with mandatory audit reason and idempotency key support.',
      inputSchema: GrantCreditsToolInputSchema,
      jsonSchema: toToolJsonSchema(GrantCreditsToolInputSchema),
      execute: async (raw) => {
        const parsed = GrantCreditsToolInputSchema.parse(raw ?? {})
        const { subject, ...payload } = parsed
        return client.grantOrAdjustCredits(subject, OperatorGrantCreditsRequestSchema.parse(payload))
      },
    },
    {
      name: 'operator_patch_user_overrides',
      description:
        'Hot-tune per-tenant operational overrides (maxActiveProjects, dailyTokenCapExempt, autoRelease, laneQuotaOverride -> billing_accounts.lane_quota_override) with zero pod restart and atomic audit logging. Pass null to clear an override.',
      inputSchema: PatchOverridesToolInputSchema,
      jsonSchema: toToolJsonSchema(PatchOverridesToolInputSchema),
      execute: async (raw) => {
        const parsed = PatchOverridesToolInputSchema.parse(raw ?? {})
        const { subject, ...payload } = parsed
        return client.patchUserOverrides(subject, OperatorPatchUserOverridesRequestSchema.parse(payload))
      },
    },
    {
      name: 'operator_control_project',
      description:
        'Atomically control a project deliveryReleaseMode (auto|manual_release), lifecycle status (in_progress|archived), or release a stale Watch/worker lease with mandatory audit reason.',
      inputSchema: ControlProjectToolInputSchema,
      jsonSchema: toToolJsonSchema(ControlProjectToolInputSchema),
      execute: async (raw) => {
        const parsed = ControlProjectToolInputSchema.parse(raw ?? {})
        const { projectId, ...payload } = parsed
        return client.controlProject(projectId, OperatorPatchProjectControlRequestSchema.parse(payload))
      },
    },
  ]
}

export function createOperatorMcpServer(options: {
  client: OperatorControlPlaneClient
  input?: Readable
  output?: Writable
}): McpStdioServer {
  return new McpStdioServer({
    name: 'agentrouter-operator-control-plane',
    version: '0.1.0',
    instructions:
      'Isolated Substrate Operator Control Plane v1 MCP server. Speaks /api/operator/v1/* with AR_OPERATOR_TOKEN. Every mutating tool requires a concise audit reason. For A2A platform signal replies, use signal-reply / signal-ack.',
    tools: createOperatorTools(options.client),
    input: options.input,
    output: options.output,
  })
}
