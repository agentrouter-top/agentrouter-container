// `container_ssh_workspace` MCP tool engine:
// Wraps Phase 1 `SshWorkspacePool` + `SshWorkspace` + Track 1 encrypted `ssh_host` target resolution,
// wiring mutating operations under `approval_gated` directly to `verifyApprovalGateCard` and
// unconditionally blocking force/direct pushes to protected branches.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  verifyApprovalGateCard,
  type ApprovalEventsClient,
  type VerifyApprovalOptions,
} from '../miniprogram-ops/approval-guard.ts'
import {
  SshWorkspace,
  SshWorkspacePool,
  createOpenSshMuxTransportDriver,
  type SshApprovalVerifier,
  type SshPolicyMode,
  type SshTransportDriver,
  type SshWorkspaceTarget,
} from '../ssh-workspace/index.ts'
import { assertSshCommandNotProtectedGitPush } from './git-push-guard.ts'
import { normalizeProtectedBranches, redactDevopsSecrets } from './safety.ts'
import {
  collectSecretsForRedaction,
  resolveProjectDevopsTargetByKind,
  type DevopsTargetsClientTarget,
  type DevopsTargetsRequestOptions,
  type ResolvedDevopsTarget,
} from './targets-client.ts'

export const SSH_WORKSPACE_ACTIONS = [
  'read_file',
  'list_dir',
  'search',
  'edit_file',
  'write_file',
  'exec',
] as const
export type ContainerSshWorkspaceAction = (typeof SSH_WORKSPACE_ACTIONS)[number]

export interface ContainerSshWorkspaceInput {
  projectId: string
  targetId?: string
  action: ContainerSshWorkspaceAction
  path?: string
  startLine?: number
  endLine?: number
  maxBytes?: number
  includeHidden?: boolean
  maxEntries?: number
  query?: string
  glob?: string
  regex?: boolean
  caseSensitive?: boolean
  maxMatches?: number
  target?: string
  replacement?: string
  expectedSha256?: string | null
  replaceAll?: boolean
  content?: string
  createParents?: boolean
  mode?: number
  dryRun?: boolean
  command?: string
  argv?: string[]
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  maxOutputBytes?: number
  approvalCardId?: string
  rollbackCommand?: string
  protectedBranches?: string[]
}

export type DevopsBridgeClient = DevopsTargetsClientTarget & ApprovalEventsClient

export interface SshWorkspaceToolHooks {
  pool?: SshWorkspacePool
  resolveTarget?: (
    projectId: string,
    targetId?: string,
  ) => Promise<ResolvedDevopsTarget<'ssh_host'>>
  requestOptions?: DevopsTargetsRequestOptions
  approvalOptions?: VerifyApprovalOptions
  allowInsecureHostKeyForTests?: boolean
}

export function createDefaultDevopsSshDriver(
  innerDriver?: SshTransportDriver,
): SshTransportDriver {
  const inner = innerDriver ?? createOpenSshMuxTransportDriver()
  return {
    name: inner.name,
    async connect(target, targetKey) {
      if (target.privateKey && !target.privateKeyPath) {
        if (target.passphrase) {
          throw new Error(
            'Encrypted passphrase-protected SSH private keys require an ssh2 transport driver or pre-loaded ssh-agent.',
          )
        }
        const keyDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ssh-key-'))
        const keyFile = path.join(keyDir, 'id_key')
        const rawKey = Buffer.isBuffer(target.privateKey)
          ? target.privateKey.toString('utf8')
          : target.privateKey
        const normalizedKey = rawKey.endsWith('\n') ? rawKey : `${rawKey}\n`
        let cleaned = false
        const cleanupKeyDir = async () => {
          if (cleaned) return
          cleaned = true
          await rm(keyDir, { recursive: true, force: true }).catch(() => {})
        }
        try {
          await writeFile(keyFile, normalizedKey, { mode: 0o600 })
          const session = await inner.connect(
            { ...target, privateKey: undefined, privateKeyPath: keyFile },
            targetKey,
          )
          session.onClose(() => {
            void cleanupKeyDir()
          })
          const origClose = session.close.bind(session)
          session.close = async () => {
            try {
              await origClose()
            } finally {
              await cleanupKeyDir()
            }
          }
          return session
        } catch (err) {
          await cleanupKeyDir()
          throw err
        }
      }
      return inner.connect(target, targetKey)
    },
  }
}

let sharedDefaultPool: SshWorkspacePool | null = null

export function getSharedSshWorkspacePool(): SshWorkspacePool {
  if (!sharedDefaultPool) {
    sharedDefaultPool = new SshWorkspacePool({
      driver: createDefaultDevopsSshDriver(),
      maxConnections: 8,
      idleTimeoutMs: 120_000,
    })
  }
  return sharedDefaultPool
}

export function buildSshWorkspaceTargetFromResolved(
  resolved: ResolvedDevopsTarget<'ssh_host'>,
  options: { allowInsecureHostKeyForTests?: boolean } = {},
): { target: SshWorkspaceTarget; policyMode: SshPolicyMode; extraSecrets: string[] } {
  const cfg = resolved.config
  const sec = resolved.secret
  const extraSecrets = collectSecretsForRedaction(sec)
  const target: SshWorkspaceTarget = {
    id: resolved.id,
    host: cfg.host,
    port: cfg.port,
    username: cfg.user,
    workspaceRoot: cfg.workspaceRoot,
    ...(sec?.privateKey ? { privateKey: sec.privateKey } : {}),
    ...(sec?.passphrase ? { passphrase: sec.passphrase } : {}),
    ...(sec?.privateKeyPath ? { privateKeyPath: sec.privateKeyPath } : {}),
    strictHostKeyChecking: options.allowInsecureHostKeyForTests ? 'off_test_only' : 'strict',
    ...(cfg.pinnedFingerprints.length > 0
      ? { pinnedHostKeyFingerprints: cfg.pinnedFingerprints }
      : {}),
    ...(cfg.knownHostsEntries.length > 0
      ? { knownHostsEntries: cfg.knownHostsEntries }
      : {}),
  }
  return { target, policyMode: cfg.policyMode, extraSecrets }
}

export function createCardApprovalVerifier(
  client: ApprovalEventsClient,
  projectId: string,
  approvalOptions?: VerifyApprovalOptions,
): SshApprovalVerifier {
  return async (req) => {
    const cardId = req.approval.approvalCardId || req.approval.token
    try {
      const verified = await verifyApprovalGateCard(client, projectId, cardId, approvalOptions)
      return { approved: true, approvedBy: verified.approvedBy }
    } catch (err) {
      return {
        approved: false,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }
}

export async function runContainerSshWorkspace(
  client: DevopsBridgeClient,
  input: ContainerSshWorkspaceInput,
  hooks: SshWorkspaceToolHooks = {},
): Promise<Record<string, unknown>> {
  const resolved = hooks.resolveTarget
    ? await hooks.resolveTarget(input.projectId, input.targetId)
    : await resolveProjectDevopsTargetByKind(
        client,
        input.projectId,
        'ssh_host',
        input.targetId,
        hooks.requestOptions,
      )

  const { target, policyMode, extraSecrets } = buildSshWorkspaceTargetFromResolved(resolved, {
    allowInsecureHostKeyForTests: hooks.allowInsecureHostKeyForTests,
  })
  const pool = hooks.pool ?? getSharedSshWorkspacePool()
  const approvalVerifier = createCardApprovalVerifier(client, input.projectId, hooks.approvalOptions)
  const ws = new SshWorkspace({ pool, target, policyMode, approvalVerifier, extraSecrets })

  const approval = input.approvalCardId?.trim()
    ? {
        token: input.approvalCardId.trim(),
        approvalCardId: input.approvalCardId.trim(),
        ...(input.rollbackCommand ? { rollbackCommand: input.rollbackCommand } : {}),
      }
    : undefined

  try {
    let result: unknown
    switch (input.action) {
      case 'read_file': {
        if (!input.path?.trim()) throw new Error('`path` is required for action="read_file".')
        result = await ws.readFile({
          path: input.path,
          startLine: input.startLine,
          endLine: input.endLine,
          maxBytes: input.maxBytes,
        })
        break
      }
      case 'list_dir': {
        result = await ws.listDir({
          path: input.path,
          includeHidden: input.includeHidden,
          maxEntries: input.maxEntries,
        })
        break
      }
      case 'search': {
        if (!input.query?.trim()) throw new Error('`query` is required for action="search".')
        result = await ws.search({
          query: input.query,
          path: input.path,
          glob: input.glob,
          regex: input.regex,
          caseSensitive: input.caseSensitive,
          maxMatches: input.maxMatches,
        })
        break
      }
      case 'edit_file': {
        if (!input.path?.trim()) throw new Error('`path` is required for action="edit_file".')
        if (input.target === undefined || input.replacement === undefined || !input.expectedSha256) {
          throw new Error('`target`, `replacement`, and `expectedSha256` are required for action="edit_file".')
        }
        result = await ws.editFile({
          path: input.path,
          target: input.target,
          replacement: input.replacement,
          expectedSha256: input.expectedSha256,
          replaceAll: input.replaceAll,
          dryRun: input.dryRun,
          approval,
        })
        break
      }
      case 'write_file': {
        if (!input.path?.trim()) throw new Error('`path` is required for action="write_file".')
        if (input.content === undefined) throw new Error('`content` is required for action="write_file".')
        result = await ws.writeFile({
          path: input.path,
          content: input.content,
          expectedSha256: input.expectedSha256,
          createParents: input.createParents,
          mode: input.mode,
          dryRun: input.dryRun,
          approval,
        })
        break
      }
      case 'exec': {
        if (!input.command?.trim() && (!input.argv || input.argv.length === 0)) {
          throw new Error('Either `command` or `argv` is required for action="exec".')
        }
        const protectedSet = normalizeProtectedBranches(input.protectedBranches)
        assertSshCommandNotProtectedGitPush({ command: input.command, argv: input.argv }, protectedSet)
        result = await ws.exec({
          command: input.command,
          argv: input.argv,
          cwd: input.cwd,
          env: input.env,
          timeoutMs: input.timeoutMs,
          maxOutputBytes: input.maxOutputBytes,
          approval,
        })
        break
      }
    }

    return {
      ok: true,
      action: input.action,
      target: {
        id: resolved.id,
        label: resolved.label,
        host: resolved.config.host,
        port: resolved.config.port,
        user: resolved.config.user,
        workspaceRoot: resolved.config.workspaceRoot,
        policyMode,
      },
      result,
    }
  } catch (err) {
    if (err instanceof Error) {
      const safeMsg = redactDevopsSecrets(err.message, extraSecrets)
      if (safeMsg !== err.message) {
        const sanitized = new Error(safeMsg)
        sanitized.name = err.name
        if ('code' in err) (sanitized as unknown as Record<string, unknown>).code = (err as { code?: unknown }).code
        throw sanitized
      }
    }
    throw err
  }
}
