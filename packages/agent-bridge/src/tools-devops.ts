// Phase 2 DevOps MCP Tools (3 tools, BRIDGE_MCP_TOOL_COUNT: 69 -> 72):
// - `container_ssh_workspace`: SSH remote workspace file/search/exec with policy & approval_gate + protected-branch block.
// - `container_web_deploy`: AgentRouter Web Deployment Base (`agentdeploy`) inspect/logs/deploy + webPreviews sync + approval gate.
// - `container_git_workspace`: Credential-safe Git workflow (clone/sync/status/diff/commit/push_branch/create_pr) with protected-branch hard-blocks.
import { z } from 'zod'
import {
  GIT_WORKSPACE_ACTIONS,
  SSH_WORKSPACE_ACTIONS,
  WEB_DEPLOY_ACTIONS,
  runContainerGitWorkspace,
  runContainerSshWorkspace,
  runContainerWebDeploy,
  type GitWorkspaceToolHooks,
  type SshWorkspaceToolHooks,
  type WebDeployToolHooks,
} from './devops/index.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import type { BridgeToolContext, BridgeToolDefinition } from './tools/shared.ts'
import { readLeaseContext } from './watch/lease-manager.ts'

export * from './devops/index.ts'

export const ContainerSshWorkspaceInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  targetId: z.string().trim().min(1).max(128).optional(),
  action: z.enum(SSH_WORKSPACE_ACTIONS),
  path: z.string().trim().max(512).optional(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  maxBytes: z.number().int().min(1024).max(1024 * 1024).optional(),
  includeHidden: z.boolean().optional(),
  maxEntries: z.number().int().min(1).max(1000).optional(),
  query: z.string().min(1).max(500).optional(),
  glob: z.string().trim().max(200).optional(),
  regex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  maxMatches: z.number().int().min(1).max(500).optional(),
  target: z.string().max(200_000).optional(),
  replacement: z.string().max(200_000).optional(),
  expectedSha256: z.string().trim().max(128).nullable().optional(),
  replaceAll: z.boolean().optional(),
  content: z.string().max(1_000_000).optional(),
  createParents: z.boolean().optional(),
  mode: z.number().int().min(0).max(0o7777).optional(),
  dryRun: z.boolean().optional(),
  command: z.string().max(8000).optional(),
  argv: z.array(z.string().max(2000)).max(64).optional(),
  cwd: z.string().trim().max(512).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).optional(),
  maxOutputBytes: z.number().int().min(1024).max(1024 * 1024).optional(),
  approvalCardId: z.string().trim().min(1).max(128).optional(),
  rollbackCommand: z.string().trim().min(1).max(500).optional(),
  protectedBranches: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
})
export type ContainerSshWorkspaceToolInput = z.input<typeof ContainerSshWorkspaceInputSchema>

export const ContainerWebDeployInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  targetId: z.string().trim().min(1).max(128).optional(),
  action: z.enum(WEB_DEPLOY_ACTIONS),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().trim().min(1).max(256).optional(),
  lines: z.number().int().min(1).max(1000).optional(),
  image: z.string().trim().min(1).max(300).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  health: z.string().trim().max(256).optional(),
  command: z.array(z.string().max(1000)).max(64).optional(),
  args: z.array(z.string().max(1000)).max(64).optional(),
  environment: z.record(z.string(), z.string()).optional(),
  registry: z
    .object({
      address: z.string().trim().min(1).max(253),
      username: z.string().min(1).max(256),
      password: z.string().min(1).max(4096),
    })
    .nullable()
    .optional(),
  useBoundRegistrySecret: z.boolean().optional(),
  volume: z.object({ path: z.string().trim().min(1).max(256) }).nullable().optional(),
  expectedDeployment: z.string().trim().min(1).max(128).nullable().optional(),
  requestId: z.string().trim().min(8).max(128).optional(),
  approvalCardId: z.string().trim().min(1).max(128).optional(),
  rollbackImage: z.string().trim().min(1).max(300).optional(),
  previewLabel: z.string().trim().min(1).max(120).optional(),
  updateWebPreview: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerWebDeployToolInput = z.input<typeof ContainerWebDeployInputSchema>

export const ContainerGitWorkspaceInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  targetId: z.string().trim().min(1).max(128).optional(),
  sshTargetId: z.string().trim().min(1).max(128).optional(),
  executionMode: z.enum(['auto', 'ssh', 'local_sandbox']).default('auto'),
  repoSubdir: z.string().trim().max(256).optional(),
  action: z.enum(GIT_WORKSPACE_ACTIONS),
  branch: z.string().trim().min(1).max(128).optional(),
  baseBranch: z.string().trim().min(1).max(128).optional(),
  paths: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
  stageAll: z.boolean().optional(),
  commitMessage: z.string().min(3).max(1000).optional(),
  authorName: z.string().trim().min(1).max(128).optional(),
  authorEmail: z.string().trim().min(3).max(256).optional(),
  staged: z.boolean().optional(),
  prTitle: z.string().trim().min(3).max(200).optional(),
  prBody: z.string().max(16_000).optional(),
  draft: z.boolean().optional(),
  approvalCardId: z.string().trim().min(1).max(128).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  timeoutMs: z.number().int().min(5000).max(300_000).optional(),
})
export type ContainerGitWorkspaceToolInput = z.input<typeof ContainerGitWorkspaceInputSchema>

export interface DevopsToolsHooks {
  ssh?: SshWorkspaceToolHooks
  webDeploy?: WebDeployToolHooks
  git?: GitWorkspaceToolHooks
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createDevopsTools(
  ctx: Pick<BridgeToolContext, 'client' | 'workDir'>,
  hooks?: DevopsToolsHooks,
): BridgeToolDefinition[] {
  const define = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): BridgeToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: toJsonSchema(inputSchema),
    execute: async (rawArgs: unknown) => {
      const parsed = inputSchema.parse(rawArgs ?? {})
      const pid = (parsed as { projectId?: string }).projectId
      if (pid && typeof ctx.client.setProjectLeaseEpoch === 'function') {
        try {
          const leaseCtx = await readLeaseContext(getProjectSandboxDir(ctx.workDir, pid))
          if (leaseCtx && leaseCtx.projectId === pid) {
            ctx.client.setProjectLeaseEpoch(pid, leaseCtx.leaseEpoch)
          }
        } catch {
          // Best-effort lease context sync
        }
      }
      return handler(parsed)
    },
  })

  return [
    define(
      'container_ssh_workspace',
      'Operate inside a project-bound remote SSH workspace (read_file, list_dir, search, edit_file, write_file, exec) via SshWorkspacePool with strict host-key verification and encrypted ssh_host target resolution. Read-only operations run directly; mutating operations require verified approvalCardId under approval_gated policy; force/direct git pushes to protected branches are unconditionally hard-blocked.',
      ContainerSshWorkspaceInputSchema,
      (args) => runContainerSshWorkspace(ctx.client, args, hooks?.ssh),
    ),
    define(
      'container_web_deploy',
      'Interact with AgentRouter Web Deployment Base (`agentdeploy`: availability, inspect, deployments, logs, deploy) for a project-bound agentdeploy_app target. Read actions run directly with redacted logs; `deploy` sends strict AgentRouter-Request-Id & optional expectedDeployment, auto-refreshes project webPreviews[] on preview deploys, and STRICTLY requires verified approvalCardId + rollbackImage for staging/production.',
      ContainerWebDeployInputSchema,
      (args) => runContainerWebDeploy(ctx.client, args, hooks?.webDeploy),
    ),
    define(
      'container_git_workspace',
      'Execute credential-safe Git workflows (clone_or_sync, status, diff, commit, push_branch, create_pr) inside the project-bound remote SSH workspace or local sandbox. Passes PAT strictly via transient GIT_CONFIG http.extraHeader (never in URLs or logs), HARD-BLOCKS direct commit/push/force-push to main/master/production, and requires verified approvalCardId for create_pr.',
      ContainerGitWorkspaceInputSchema,
      (args) => runContainerGitWorkspace(ctx.client, args, { workDir: ctx.workDir, ...hooks?.git }),
    ),
  ]
}
