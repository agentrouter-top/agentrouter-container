// Git transport runner (bound SSH workspace OR local sandbox), transient `http.extraHeader` auth
// builder, and approval-gated GitHub Pull Request API helper for `container_git_workspace`.
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { PostAgentEventInput, PostEventResponse } from '@agentrouter-top/container-protocol'
import {
  verifyApprovalGateCard,
  type ApprovalEventsClient,
  type VerifyApprovalOptions,
} from '../miniprogram-ops/approval-guard.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import { SshWorkspace, type SshExecResult, type SshWorkspacePool } from '../ssh-workspace/index.ts'
import {
  DevopsSafetyError,
  assertNotProtectedBranch,
  assertSafeGitBranchName,
  redactDevopsSecrets,
} from './safety.ts'
import {
  buildSshWorkspaceTargetFromResolved,
  createCardApprovalVerifier,
  getSharedSshWorkspacePool,
} from './ssh-workspace-tool.ts'
import {
  listBridgeDevopsTargets,
  resolveBridgeDevopsTarget,
  resolveProjectDevopsTargetByKind,
  type DevopsTargetsClientTarget,
  type DevopsTargetsRequestOptions,
  type ResolvedDevopsTarget,
} from './targets-client.ts'

const execFileAsync = promisify(execFile)

export type GitWorkspaceBridgeClient = DevopsTargetsClientTarget &
  ApprovalEventsClient & {
    postEvent?: (projectId: string, input: PostAgentEventInput) => Promise<PostEventResponse>
  }

export interface GitRunner {
  mode: 'ssh' | 'local_sandbox'
  repoDir: string
  run: (argv: string[], opts?: { withAuth?: boolean; cwd?: string }) => Promise<SshExecResult>
}

export type LocalGitExecFn = (
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<SshExecResult>

export function buildGitAuthEnv(
  pat: string | undefined,
  username: string | undefined,
): { env: Record<string, string>; extraSecrets: string[] } {
  const baseEnv: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' }
  if (!pat) return { env: baseEnv, extraSecrets: [] }
  const user = username?.trim() || 'x-access-token'
  const b64 = Buffer.from(`${user}:${pat}`, 'utf8').toString('base64')
  return {
    env: {
      ...baseEnv,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${b64}`,
    },
    extraSecrets: [pat, b64],
  }
}

export async function defaultLocalGitExec(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<SshExecResult> {
  const started = Date.now()
  try {
    const res = await execFileAsync('git', argv, {
      cwd,
      env: { ...process.env, ...env },
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    return {
      exitCode: 0,
      stdout: String(res.stdout ?? ''),
      stderr: String(res.stderr ?? ''),
      truncated: false,
      timedOut: false,
      durationMs: Date.now() - started,
    }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; message?: string }
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
      truncated: false,
      timedOut: Boolean(e.killed),
      durationMs: Date.now() - started,
    }
  }
}

export async function createGitRunner(opts: {
  client: GitWorkspaceBridgeClient
  projectId: string
  executionMode?: 'auto' | 'ssh' | 'local_sandbox'
  sshTargetId?: string
  safeSubdir: string
  authEnv: Record<string, string>
  extraSecrets: readonly string[]
  timeoutMs: number
  approvalCardId?: string
  workDir?: string
  pool?: SshWorkspacePool
  resolveSshTarget?: (projectId: string, sshTargetId?: string) => Promise<ResolvedDevopsTarget<'ssh_host'> | null>
  requestOptions?: DevopsTargetsRequestOptions
  approvalOptions?: VerifyApprovalOptions
  allowInsecureHostKeyForTests?: boolean
  localGitExec?: LocalGitExecFn
}): Promise<GitRunner> {
  let sshResolved: ResolvedDevopsTarget<'ssh_host'> | null = null
  if (opts.executionMode !== 'local_sandbox') {
    if (opts.resolveSshTarget) {
      sshResolved = await opts.resolveSshTarget(opts.projectId, opts.sshTargetId)
    } else if (opts.sshTargetId?.trim()) {
      sshResolved = await resolveBridgeDevopsTarget(
        opts.client, opts.projectId, opts.sshTargetId.trim(), 'ssh_host', opts.requestOptions,
      )
    } else if (opts.executionMode === 'ssh') {
      sshResolved = await resolveProjectDevopsTargetByKind(
        opts.client, opts.projectId, 'ssh_host', undefined, opts.requestOptions,
      )
    } else {
      try {
        const sshList = (await listBridgeDevopsTargets(opts.client, opts.projectId, 'ssh_host', opts.requestOptions))
          .filter((t) => t.kind === 'ssh_host')
        if (sshList.length === 1) {
          sshResolved = await resolveBridgeDevopsTarget(
            opts.client, opts.projectId, sshList[0]!.id, 'ssh_host', opts.requestOptions,
          )
        }
      } catch {
        sshResolved = null
      }
    }
  }

  if (sshResolved) {
    const built = buildSshWorkspaceTargetFromResolved(sshResolved, {
      allowInsecureHostKeyForTests: opts.allowInsecureHostKeyForTests,
    })
    const ws = new SshWorkspace({
      pool: opts.pool ?? getSharedSshWorkspacePool(),
      target: built.target,
      policyMode: built.policyMode,
      approvalVerifier: createCardApprovalVerifier(opts.client, opts.projectId, opts.approvalOptions),
      extraSecrets: [...opts.extraSecrets, ...built.extraSecrets],
    })
    const approval = opts.approvalCardId?.trim()
      ? { token: opts.approvalCardId.trim(), approvalCardId: opts.approvalCardId.trim() }
      : undefined
    return {
      mode: 'ssh',
      repoDir: path.posix.join(built.target.workspaceRoot, opts.safeSubdir),
      run: (argv, runOpts) =>
        ws.exec({
          argv: ['git', ...argv],
          cwd: runOpts?.cwd ?? opts.safeSubdir,
          env: runOpts?.withAuth ? opts.authEnv : { GIT_TERMINAL_PROMPT: '0' },
          timeoutMs: opts.timeoutMs,
          approval,
        }),
    }
  }

  const sandboxDir = getProjectSandboxDir(opts.workDir ?? process.cwd(), opts.projectId)
  const repoDir = path.join(sandboxDir, opts.safeSubdir)
  const execFn = opts.localGitExec ?? defaultLocalGitExec
  return {
    mode: 'local_sandbox',
    repoDir,
    run: async (argv, runOpts) => {
      const cwd = runOpts?.cwd ?? repoDir
      await mkdir(cwd, { recursive: true })
      return execFn(argv, cwd, runOpts?.withAuth ? opts.authEnv : { GIT_TERMINAL_PROMPT: '0' }, opts.timeoutMs)
    },
  }
}

export async function runApprovalGatedCreatePr(opts: {
  client: GitWorkspaceBridgeClient
  projectId: string
  gitTargetId: string
  cleanUrl: string
  githubOwnerRepo: { owner: string; repo: string } | null
  defaultBranch: string
  protectedSet: ReadonlySet<string>
  pat: string | undefined
  extraSecrets: readonly string[]
  branch?: string
  baseBranch?: string
  prTitle?: string
  prBody?: string
  draft?: boolean
  approvalCardId?: string
  idempotencyKey?: string
  githubApiBaseUrl?: string
  fetchImpl?: typeof fetch
  approvalOptions?: VerifyApprovalOptions
}): Promise<Record<string, unknown>> {
  const headBranch = assertSafeGitBranchName(opts.branch ?? '', 'branch')
  assertNotProtectedBranch(headBranch, opts.protectedSet, 'create_pr head branch')
  const baseBranch = assertSafeGitBranchName(opts.baseBranch ?? opts.defaultBranch, 'baseBranch')
  if (headBranch.toLowerCase() === baseBranch.toLowerCase()) {
    throw new DevopsSafetyError(
      'protected_branch_blocked',
      `PR head branch "${headBranch}" cannot equal base branch "${baseBranch}".`,
    )
  }
  const prTitle = opts.prTitle?.trim() ?? ''
  if (prTitle.length < 3) throw new Error('`prTitle` (at least 3 chars) is required for action="create_pr".')
  if (!opts.githubOwnerRepo) {
    throw new Error(`PR creation currently requires a GitHub repository URL; bound repoUrl is "${opts.cleanUrl}".`)
  }
  if (!opts.pat) {
    throw new Error(`Bound git_repo target "${opts.gitTargetId}" is missing its encrypted PAT/token required to open a PR.`)
  }

  // FAIL-CLOSED: customer approval card MUST be verified BEFORE opening any PR.
  const approval = await verifyApprovalGateCard(opts.client, opts.projectId, opts.approvalCardId, opts.approvalOptions)
  const apiBase = (opts.githubApiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  timer.unref?.()
  let res: Response
  let text = ''
  try {
    res = await fetchFn(
      `${apiBase}/repos/${encodeURIComponent(opts.githubOwnerRepo.owner)}/${encodeURIComponent(opts.githubOwnerRepo.repo)}/pulls`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.pat}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'agentrouter-container-bridge',
        },
        body: JSON.stringify({
          title: prTitle.slice(0, 200),
          head: headBranch,
          base: baseBranch,
          body: (opts.prBody ?? '').slice(0, 16_000),
          draft: Boolean(opts.draft),
        }),
        signal: controller.signal,
      },
    )
    text = await res.text()
  } finally {
    clearTimeout(timer)
  }
  let parsed: Record<string, unknown> = {}
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    parsed = {}
  }
  if (!res.ok) {
    throw new Error(
      `GitHub create_pr failed (HTTP ${res.status}): ${redactDevopsSecrets(String(parsed.message ?? text.slice(0, 300)), opts.extraSecrets)}`,
    )
  }
  const prNumber = typeof parsed.number === 'number' ? parsed.number : null
  const prUrl = typeof parsed.html_url === 'string' ? parsed.html_url : ''
  const gitPrReceipt = {
    projectId: opts.projectId,
    targetId: opts.gitTargetId,
    repo: `${opts.githubOwnerRepo.owner}/${opts.githubOwnerRepo.repo}`,
    headBranch,
    baseBranch,
    prNumber,
    prUrl,
    title: prTitle,
    draft: Boolean(opts.draft),
    approvalCardId: approval.approvalCardId,
    approvedBy: approval.approvedBy,
    createdAt: new Date().toISOString(),
  }
  let eventSeq: number | null = null
  if (opts.client.postEvent) {
    const posted = await opts.client.postEvent(opts.projectId, {
      ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      payload: {
        kind: 'text',
        body: `### Git Pull Request 已创建\n- **仓库与分支**: \`${gitPrReceipt.repo}\` (\`${headBranch}\` -> \`${baseBranch}\`)\n- **PR**: #${prNumber ?? '?'} ${prUrl}\n- **审批单**: \`${approval.approvalCardId}\`（${approval.approvedBy}）`,
        format: 'markdown',
        attachments: [],
        meta: { gitPrReceipt },
      },
    })
    eventSeq = posted.event.seq
  }
  return { ok: true, action: 'create_pr', receipt: gitPrReceipt, eventSeq }
}
