// Mini-Program Delivery & Customer-Server Ops MCP Tools (5 tools, BRIDGE_MCP_TOOL_COUNT 64 -> 69):
// - `container_mp_preview`: allowlisted build + `miniprogram-ci` preview QR uploaded to deliverables.
// - `container_mp_upload`: approval-gated experience upload + sanitized `meta.mpUploadReceipt`.
// - `container_ops_inspect`: strictly read-only SSH/HTTP/TLS health inspection (`serverHealth`).
// - `container_ops_logs`: bounded secret-redacted log tail (`docker`, `journalctl`, `/var/log/`).
// - `container_ops_execute`: approval-gated & rollback-mandatory ops action + `meta.opsReceipt`.
import { z } from 'zod'
import {
  MP_BUILD_PRESETS,
  MP_FRAMEWORKS,
  MP_PROJECT_TYPES,
  OPS_EXECUTE_ACTIONS,
  OPS_INSPECT_CHECKS,
  OPS_TARGET_KINDS,
  runMiniprogramPreview,
  runMiniprogramUpload,
  runServerOpsExecute,
  runServerOpsInspect,
  runServerOpsLogs,
  type MpBridgeClient,
  type MpRunnerHooks,
  type OpsExecuteHooks,
  type OpsInspectHooks,
} from './miniprogram-ops/index.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import type { BridgeToolDefinition } from './tools/shared.ts'
import { readLeaseContext } from './watch/lease-manager.ts'

export * from './miniprogram-ops/index.ts'

const SshTargetFields = {
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().trim().min(1).max(64).default('deploy'),
  identityFile: z.string().trim().min(1).max(512).optional(),
}

export const ContainerMpPreviewInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  projectType: z.enum(MP_PROJECT_TYPES).default('miniProgram'),
  framework: z.enum(MP_FRAMEWORKS).default('native'),
  projectSubdir: z.string().trim().max(256).optional(),
  distSubdir: z.string().trim().max(256).optional(),
  buildPreset: z.enum(MP_BUILD_PRESETS).default('none'),
  appId: z.string().trim().max(64).optional(),
  privateKeyPath: z.string().trim().max(512).optional(),
  version: z.string().trim().max(40).optional(),
  desc: z.string().trim().max(200).optional(),
  robot: z.number().int().min(1).max(30).default(1),
  deliverablePath: z.string().trim().max(256).optional(),
  timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
})
export type ContainerMpPreviewInput = z.input<typeof ContainerMpPreviewInputSchema>

export const ContainerMpUploadInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  approvalCardId: z.string().min(1).max(128),
  version: z.string().trim().min(1).max(40),
  desc: z.string().trim().min(3).max(200),
  projectType: z.enum(MP_PROJECT_TYPES).default('miniProgram'),
  framework: z.enum(MP_FRAMEWORKS).default('native'),
  projectSubdir: z.string().trim().max(256).optional(),
  distSubdir: z.string().trim().max(256).optional(),
  buildPreset: z.enum(MP_BUILD_PRESETS).default('none'),
  appId: z.string().trim().max(64).optional(),
  privateKeyPath: z.string().trim().max(512).optional(),
  robot: z.number().int().min(1).max(30).default(1),
  timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerMpUploadInput = z.input<typeof ContainerMpUploadInputSchema>

export const ContainerOpsInspectInputSchema = z.object({
  ...SshTargetFields,
  projectId: z.string().trim().min(1).max(128).optional(),
  checks: z.array(z.enum(OPS_INSPECT_CHECKS)).min(1).max(8).optional(),
  serviceUnits: z.array(z.string().trim().min(1).max(128)).max(8).optional(),
  httpHealthUrls: z.array(z.string().trim().min(1).max(1024)).max(5).optional(),
  tlsTargets: z.array(z.object({
    host: z.string().trim().min(1).max(253),
    port: z.number().int().min(1).max(65535).default(443),
  })).max(5).optional(),
  timeoutMs: z.number().int().min(1_000).max(45_000).optional(),
  postHealthEvent: z.boolean().default(false),
})
export type ContainerOpsInspectInput = z.input<typeof ContainerOpsInspectInputSchema>

export const ContainerOpsLogsInputSchema = z.object({
  ...SshTargetFields,
  source: z.enum(['docker', 'journalctl', 'file']),
  container: z.string().trim().min(1).max(128).optional(),
  serviceUnit: z.string().trim().min(1).max(128).optional(),
  filePath: z.string().trim().min(1).max(256).optional(),
  tailLines: z.number().int().min(1).default(100),
  maxBytes: z.number().int().min(1024).default(32_768),
  filter: z.string().trim().max(120).optional(),
  timeoutMs: z.number().int().min(1_000).max(45_000).optional(),
})
export type ContainerOpsLogsInput = z.input<typeof ContainerOpsLogsInputSchema>

export const ContainerOpsExecuteInputSchema = z.object({
  ...SshTargetFields,
  projectId: z.string().trim().min(1).max(128),
  approvalCardId: z.string().min(1).max(128),
  action: z.enum(OPS_EXECUTE_ACTIONS),
  targetKind: z.enum(OPS_TARGET_KINDS),
  target: z.string().trim().min(1).max(128),
  rollbackCommand: z.string().min(1).max(500),
  rollbackNote: z.string().min(1).max(500),
  httpHealthUrl: z.string().trim().min(1).max(1024).optional(),
  timeoutMs: z.number().int().min(2_000).max(180_000).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type ContainerOpsExecuteInput = z.input<typeof ContainerOpsExecuteInputSchema>

export interface MiniprogramOpsToolContext {
  client: MpBridgeClient & { setProjectLeaseEpoch?: (projectId: string, leaseEpoch: number) => void }
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface MiniprogramOpsToolHooks {
  mp?: MpRunnerHooks
  inspect?: OpsInspectHooks
  execute?: OpsExecuteHooks
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createMiniprogramOpsTools(
  ctx: MiniprogramOpsToolContext,
  hooks?: MiniprogramOpsToolHooks,
): BridgeToolDefinition[] {
  const rawStrict = process.env.AR_WATCH_STRICT_ISOLATION?.trim().toLowerCase()
  const envStrict =
    rawStrict === '1' || rawStrict === 'true' || rawStrict === 'yes' || rawStrict === 'on'
  const sandboxOpts = {
    isolationProfileId: ctx.isolationProfileId ?? (process.env.AR_WATCH_ISOLATION_PROFILE || null),
    strictIsolation: ctx.strictIsolation ?? envStrict,
  }

  const syncLease = async (projectId?: string) => {
    if (!projectId || typeof ctx.client.setProjectLeaseEpoch !== 'function') return
    try {
      const leaseCtx = await readLeaseContext(getProjectSandboxDir(ctx.workDir, projectId, sandboxOpts))
      if (leaseCtx && leaseCtx.projectId === projectId) {
        ctx.client.setProjectLeaseEpoch(projectId, leaseCtx.leaseEpoch)
      }
    } catch {
      // Best-effort lease epoch sync
    }
  }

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
      if (parsed && typeof parsed === 'object' && 'projectId' in parsed) {
        await syncLease((parsed as { projectId?: string }).projectId)
      }
      return handler(parsed)
    },
  })

  return [
    define(
      'container_mp_preview',
      'Build (allowlisted Mini-Program/Mini-Game/Web H5 preset, shell:false) and generate a WeChat Mini-Program or Mini-Game (projectType: miniProgram | miniGame) preview QR code via miniprogram-ci, uploading the PNG into project deliverables. Returns an actionable Chinese setup_required checklist if AppID, privateKeyPath file, or miniprogram-ci is not configured. Never accepts or logs raw private key material.',
      ContainerMpPreviewInputSchema,
      (args) => runMiniprogramPreview(ctx, args, hooks?.mp),
    ),
    define(
      'container_mp_upload',
      'Upload a WeChat Mini-Program or Mini-Game (projectType: miniProgram | miniGame) experience version via miniprogram-ci. HARD-BLOCKED unless approvalCardId references a customer-approved approval_gate card in the project timeline. Emits a sanitized meta.mpUploadReceipt audit event.',
      ContainerMpUploadInputSchema,
      (args) => runMiniprogramUpload(ctx, args, hooks?.mp),
    ),
    define(
      'container_ops_inspect',
      'Strictly read-only customer-server health inspection (uptime, df_h, free_m, docker_ps, systemctl_status, http_health, tls_cert_expiry, nginx_test) over allowlisted shell:false SSH and native HTTP/TLS probes with secret redaction. Returns a structured serverHealth snapshot.',
      ContainerOpsInspectInputSchema,
      (args) => runServerOpsInspect(args, ctx.client, hooks?.inspect),
    ),
    define(
      'container_ops_logs',
      'Bounded read-only customer-server log tailing for docker containers, systemd journalctl units, or files strictly inside /var/log/ (clamped to 1..500 lines and <=64 KiB) with automatic PEM/token/password redaction.',
      ContainerOpsLogsInputSchema,
      (args) => runServerOpsLogs(args, hooks?.inspect),
    ),
    define(
      'container_ops_execute',
      'Controlled mutating customer-server action (deploy/restart/rollback for allowlisted systemd, docker, compose, nginx, or caddy static/reverse-proxy targets). HARD-BLOCKED unless BOTH approvalCardId is customer-approved AND non-empty rollbackCommand + rollbackNote are provided. Runs pre-health -> action -> post-health and posts a sanitized meta.opsReceipt audit event.',
      ContainerOpsExecuteInputSchema,
      (args) => runServerOpsExecute(ctx.client, args, hooks?.execute),
    ),
  ]
}
