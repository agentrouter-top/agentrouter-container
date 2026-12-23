// The 10 MCP tools exposed by `@agentrouter-top/agent-bridge` for any local AI Agent
// (Antigravity, Claude Code, Codex, Cursor, OpenClaw).
// Strictly generic Product 1 primitives — works with ANY Business Container consumer app.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  DeliverableMatrixSchema,
  InteractiveCardSchema,
  MilestoneStatusSchema,
  ProjectStatusSchema,
  VaultProposalItemSchema,
  estimateContainerPricing,
  validateContainerManifest,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from './client.ts'
import type { HeartbeatManager } from './heartbeat.ts'
import { sanitizeSegment } from './path-safety.ts'
import { readProjectCursor, syncProjectSandbox, writeProjectCursor } from './sandbox.ts'

export interface BridgeToolContext {
  client: AgentBridgeClient
  heartbeats: HeartbeatManager
  workDir: string
}

export interface BridgeToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // Zod v4 native JSON Schema generator — zero external dependencies.
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
  return json
}

function inferMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  switch (ext) {
    case '.pdf':
      return 'application/pdf'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.md':
      return 'text/markdown; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.zip':
      return 'application/zip'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    default:
      return 'application/octet-stream'
  }
}

export function createBridgeTools(ctx: BridgeToolContext): BridgeToolDefinition[] {
  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): BridgeToolDefinition => ({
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
      'container_catalog',
      'Inspect the connected Business Container platform capability catalog (5 modular primitives & credit pricing), active container manifest, dependency validation, and estimated credit cost.',
      z.object({}),
      async () => {
        const res = await ctx.client.getCatalog()
        return {
          protocolVersion: res.protocolVersion,
          catalog: res.catalog,
          container: res.container,
          validation: validateContainerManifest(res.container, res.catalog),
          pricingEstimate: estimateContainerPricing(res.container, res.catalog),
        }
      },
    ),

    defineTool(
      'container_list_projects',
      'List open or active projects in the connected Business Container, optionally filtered by status.',
      z.object({
        status: z.array(ProjectStatusSchema).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      async (args) => {
        return ctx.client.listProjects({ status: args.status, limit: args.limit })
      },
    ),

    defineTool(
      'container_claim_project',
      'Claim a project for this Agent and automatically start a background lease heartbeat.',
      z.object({
        projectId: z.string().min(1),
        leaseTtlSeconds: z.number().int().min(30).max(3600).default(300),
      }),
      async (args) => {
        const claimed = await ctx.client.claimProject(args.projectId, args.leaseTtlSeconds)
        const lease = ctx.heartbeats.start(
          args.projectId,
          claimed.leaseTtlSeconds,
          claimed.leaseExpiresAt,
        )
        return {
          project: claimed.project,
          lease,
        }
      },
    ),

    defineTool(
      'container_release_project',
      'Release the active lease on a claimed project and stop its local background heartbeat so another Platform or Local AI Agent can take over.',
      z.object({
        projectId: z.string().min(1),
        reason: z.string().max(500).optional(),
      }),
      async (args) => {
        const released = await ctx.client.releaseProject(args.projectId, args.reason)
        ctx.heartbeats.stop(args.projectId)
        return released
      },
    ),

    defineTool(
      'container_sync_sandbox',
      'Download project space files (inputs/, working/, deliverables/), mounted Customer Vault profile & items, and Dual-Layer Shared Space files (shared/studio/ + shared/customer/) into an isolated local folder (<workDir>/prj_<id>/) with safe filename sanitization, SHA-256 skip, and deleted shared-file pruning.',
      z.object({
        projectId: z.string().min(1),
      }),
      async (args) => {
        return syncProjectSandbox(ctx.client, args.projectId, ctx.workDir)
      },
    ),

    defineTool(
      'container_get_spaces',
      'Inspect unified Dual-Layer Spaces for a project: studio shared reference files (shared_studio), customer cross-project shared files (shared_customer), and current project files (project).',
      z.object({
        projectId: z.string().min(1),
      }),
      async (args) => {
        return ctx.client.getProjectSpaces(args.projectId)
      },
    ),

    defineTool(
      'container_get_events',
      'Fetch ordered project timeline events after a cursor (`afterSeq`). Defaults to the locally persisted cursor so PC sleep or restarts never lose messages.',
      z.object({
        projectId: z.string().min(1),
        afterSeq: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(200).default(100),
        advanceCursor: z.boolean().default(true),
      }),
      async (args) => {
        const afterSeq =
          args.afterSeq ?? (await readProjectCursor(ctx.workDir, args.projectId))
        const res = await ctx.client.getEvents(args.projectId, {
          afterSeq,
          limit: args.limit,
        })
        if (args.advanceCursor && res.lastSeq > afterSeq) {
          await writeProjectCursor(ctx.workDir, args.projectId, res.lastSeq)
        }
        return res
      },
    ),

    defineTool(
      'container_wait_reply',
      'Wait for the next customer message or card_response (clarification_form submissions, approval_gate decisions, and deliverable_bundle revision requests via request_changes including any revision creditHoldId) using SSE with automatic cursor catch-up fallback so local PC sleep/reconnects never lose replies.',
      z.object({
        projectId: z.string().min(1),
        afterSeq: z.number().int().nonnegative().optional(),
        cardId: z.string().min(1).optional(),
        timeoutMs: z.number().int().min(100).max(600_000).default(60_000),
        pollIntervalMs: z.number().int().min(50).max(10_000).default(500),
        useSse: z.boolean().default(true),
      }),
      async (args) => {
        const afterSeq =
          args.afterSeq ?? (await readProjectCursor(ctx.workDir, args.projectId))
        const res = await ctx.client.waitForEvent(args.projectId, {
          afterSeq,
          timeoutMs: args.timeoutMs,
          pollIntervalMs: args.pollIntervalMs,
          useSse: args.useSse,
          predicate: (evt) => {
            if (args.cardId) {
              return (
                evt.payload.kind === 'card_response' && evt.payload.cardId === args.cardId
              )
            }
            return (
              evt.actor.role === 'customer' &&
              (evt.payload.kind === 'text' || evt.payload.kind === 'card_response')
            )
          },
        })
        if (res.lastSeq > afterSeq) {
          await writeProjectCursor(ctx.workDir, args.projectId, res.lastSeq)
        }
        return res
      },
    ),

    defineTool(
      'container_post_message',
      'Send a proactive text message or workflow milestone update into the customer project timeline.',
      z.object({
        projectId: z.string().min(1),
        kind: z.enum(['text', 'milestone']).default('text'),
        body: z.string().min(1).optional(),
        format: z.enum(['plain', 'markdown']).default('markdown'),
        stageId: z.string().min(1).optional(),
        label: z.string().min(1).optional(),
        status: MilestoneStatusSchema.optional(),
        progress: z.number().int().min(0).max(100).optional(),
        summary: z.string().optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const rawLane = process.env.AR_WATCH_LANE?.trim()
        const lane = rawLane === 'frontdesk' || rawLane === 'worker' ? rawLane : undefined

        if (args.kind === 'milestone') {
          if (!args.stageId || !args.label || !args.status) {
            throw new Error(
              'Milestone messages require stageId, label, and status.',
            )
          }
          return ctx.client.postEvent(args.projectId, {
            idempotencyKey: args.idempotencyKey,
            payload: {
              kind: 'milestone',
              stageId: args.stageId,
              label: args.label,
              status: args.status,
              progress: args.progress,
              summary: args.summary,
              ...(lane ? { lane } : {}),
            },
          })
        }

        if (!args.body) {
          throw new Error('Text messages require a non-empty body.')
        }
        return ctx.client.postEvent(args.projectId, {
          idempotencyKey: args.idempotencyKey,
          payload: {
            kind: 'text',
            body: args.body,
            format: args.format,
            attachments: [],
            ...(lane ? { lane } : {}),
          },
        })
      },
    ),

    defineTool(
      'container_post_card',
      'Post one of the 5 structured interactive cards (analysis_report, clarification_form, approval_gate, deliverable_bundle, vault_proposal) directly into the customer timeline.',
      z.object({
        projectId: z.string().min(1),
        cardId: z.string().min(1).optional(),
        card: InteractiveCardSchema,
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.postEvent(args.projectId, {
          idempotencyKey: args.idempotencyKey,
          payload: {
            kind: 'card',
            cardId: args.cardId,
            card: args.card,
          },
        })
      },
    ),

    defineTool(
      'container_publish_deliverables',
      'Upload local versioned deliverable files to the project sandbox and atomically publish a deliverable_bundle card (with optional verification matrix and atomic credit hold settlement).',
      z.object({
        projectId: z.string().min(1),
        version: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
        files: z
          .array(
            z.object({
              localPath: z.string().min(1),
              filename: z.string().min(1).optional(),
              mimeType: z.string().min(1).optional(),
              role: z.string().optional(),
              description: z.string().optional(),
            }),
          )
          .min(1),
        matrix: DeliverableMatrixSchema.optional(),
        revisionNumber: z.number().int().nonnegative().optional(),
        includedRevisionsRemaining: z.number().int().nonnegative().optional(),
        nextRevisionFeeCredits: z.number().int().nonnegative().optional(),
        settleHoldId: z.string().min(1).optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        const uploadedRefs: Array<{
          fileId: string
          role?: string
          description?: string
        }> = []
        const safeVersion = sanitizeSegment(args.version)

        for (const item of args.files) {
          const resolvedLocal = path.resolve(item.localPath)
          const data = await readFile(resolvedLocal)
          const filename = sanitizeSegment(item.filename ?? path.basename(resolvedLocal))
          const remotePath = `${safeVersion}/${filename}`
          const uploaded = await ctx.client.uploadFile(args.projectId, {
            area: 'deliverables',
            path: remotePath,
            filename,
            mimeType: item.mimeType ?? inferMimeType(filename),
            version: args.version,
            data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          })
          uploadedRefs.push({
            fileId: uploaded.file.id,
            role: item.role,
            description: item.description,
          })
        }

        return ctx.client.publishDeliverables(args.projectId, {
          version: args.version,
          title: args.title,
          summary: args.summary,
          files: uploadedRefs,
          matrix: args.matrix,
          revisionNumber: args.revisionNumber,
          includedRevisionsRemaining: args.includedRevisionsRemaining,
          nextRevisionFeeCredits: args.nextRevisionFeeCredits,
          settleHoldId: args.settleHoldId,
          idempotencyKey: args.idempotencyKey,
        })
      },
    ),

    defineTool(
      'container_propose_vault',
      'Propose structured reusable assets extracted during the project as a vault_proposal card for 1-click customer approval into their Vault.',
      z.object({
        projectId: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
        targetProfileId: z.string().min(1).optional(),
        items: z.array(VaultProposalItemSchema).min(1),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }),
      async (args) => {
        return ctx.client.proposeVault(args.projectId, {
          title: args.title,
          summary: args.summary,
          targetProfileId: args.targetProfileId,
          items: args.items,
          idempotencyKey: args.idempotencyKey,
        })
      },
    ),
  ]
}
