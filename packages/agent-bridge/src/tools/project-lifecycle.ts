// Project catalog, listing, lease lifecycle, sandbox sync, and dual-layer space overview tools.
import { z } from 'zod'
import {
  BridgeCreateSpaceRequestSchema,
  ProjectStatusSchema,
  estimateContainerPricing,
  validateContainerManifest,
} from '@agentrouter-top/container-protocol'
import { syncProjectSandbox } from '../sandbox.ts'
import type { BridgeToolDefinition, BridgeToolRuntime } from './shared.ts'

export function createProjectLifecycleTools(rt: BridgeToolRuntime): BridgeToolDefinition[] {
  const { ctx, sandboxOpts, defineTool } = rt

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
      'container_create_space',
      'Create a space for the owner of the source project, optionally copying project or personal files into its inputs. Post a link to the new space on the source timeline.',
      BridgeCreateSpaceRequestSchema.extend({ projectId: z.string().min(1) }),
      async ({ projectId, ...input }) => ctx.client.createSpaceFromProject(projectId, input),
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
          claimed.leaseEpoch,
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
        return syncProjectSandbox(ctx.client, args.projectId, ctx.workDir, sandboxOpts)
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
  ]
}
