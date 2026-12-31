// Shared runtime primitives, context types, MIME inference, and lease-aware tool factory
// used by all cohesive bridge tool submodules under `./tools/`.
import path from 'node:path'
import { z } from 'zod'
import {
  resolveCliStreamProfile,
  type CliStreamProfile,
} from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import {
  TurnEdgeBudget,
  resolveCliStreamProfileFromEnv,
} from '../edge-filter.ts'
import type { HeartbeatManager } from '../heartbeat.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import type { BridgeToolProfile } from '../tool-profiles.ts'
import { readLeaseContext } from '../watch/lease-manager.ts'

export interface BridgeToolContext {
  client: AgentBridgeClient
  heartbeats: HeartbeatManager
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
  fetchCacheDir?: string
  fetchCacheMaxBytes?: number
  toolProfile?: BridgeToolProfile | string | null
}

export interface BridgeToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

export interface BridgeSandboxOpts {
  isolationProfileId: string | null
  strictIsolation: boolean
}

export interface BridgeToolRuntime {
  ctx: BridgeToolContext
  sandboxOpts: BridgeSandboxOpts
  getProfileAndBudget: () => Promise<{
    profile: CliStreamProfile
    budget: TurnEdgeBudget
  }>
  defineTool: <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ) => BridgeToolDefinition
}

export function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // Zod v4 native JSON Schema generator — zero external dependencies.
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>
  return json
}

export function inferMimeType(filename: string): string {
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
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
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

export function createBridgeToolRuntime(ctx: BridgeToolContext): BridgeToolRuntime {
  const rawStrict = process.env.AR_WATCH_STRICT_ISOLATION?.trim().toLowerCase()
  const envStrict =
    rawStrict === '1' || rawStrict === 'true' || rawStrict === 'yes' || rawStrict === 'on'
  const sandboxOpts: BridgeSandboxOpts = {
    isolationProfileId: ctx.isolationProfileId ?? (process.env.AR_WATCH_ISOLATION_PROFILE || null),
    strictIsolation: ctx.strictIsolation ?? envStrict,
  }

  let cachedProfile: CliStreamProfile | null = process.env.AR_CLI_STREAM_PROFILE_JSON?.trim()
    ? resolveCliStreamProfileFromEnv(process.env)
    : null
  let profileFetchPromise: Promise<CliStreamProfile> | null = null
  let turnBudget: TurnEdgeBudget | null = cachedProfile
    ? new TurnEdgeBudget(cachedProfile.maxPayloadBytesPerTurn)
    : null

  const getProfileAndBudget = async (): Promise<{
    profile: CliStreamProfile
    budget: TurnEdgeBudget
  }> => {
    if (!cachedProfile) {
      if (!profileFetchPromise) {
        profileFetchPromise = (async () => {
          try {
            if (typeof ctx.client.getAgentProfile === 'function') {
              const remote = await ctx.client.getAgentProfile()
              const resolved = resolveCliStreamProfile(remote?.cliStreamProfile ?? null)
              cachedProfile = resolved
              if (!turnBudget) {
                turnBudget = new TurnEdgeBudget(resolved.maxPayloadBytesPerTurn)
              }
              return resolved
            }
          } catch {
            // ignore profile fetch error and fall back to default L1
          }
          const fallback = resolveCliStreamProfile(null)
          cachedProfile = fallback
          if (!turnBudget) {
            turnBudget = new TurnEdgeBudget(fallback.maxPayloadBytesPerTurn)
          }
          return fallback
        })()
      }
      await profileFetchPromise
    }
    const profile = cachedProfile!
    if (!turnBudget) {
      turnBudget = new TurnEdgeBudget(profile.maxPayloadBytesPerTurn)
    }
    return { profile, budget: turnBudget }
  }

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
      // Propagate fresh Watch daemon lease epoch to fenced MCP bridge writes (even in warm sessions)
      if (
        name !== 'container_claim_project' &&
        name !== 'container_release_project' &&
        parsed &&
        typeof parsed === 'object' &&
        'projectId' in parsed &&
        typeof (parsed as { projectId?: unknown }).projectId === 'string' &&
        typeof ctx.client.setProjectLeaseEpoch === 'function'
      ) {
        const pid = (parsed as { projectId: string }).projectId
        try {
          const leaseCtx = await readLeaseContext(
            getProjectSandboxDir(ctx.workDir, pid, sandboxOpts),
          )
          if (leaseCtx && leaseCtx.projectId === pid) {
            ctx.client.setProjectLeaseEpoch(pid, leaseCtx.leaseEpoch)
          }
        } catch {
          // Best-effort lease context sync; never block MCP tool execution on invalid local path
        }
      }
      return handler(parsed)
    },
  })

  return {
    ctx,
    sandboxOpts,
    getProfileAndBudget,
    defineTool,
  }
}
