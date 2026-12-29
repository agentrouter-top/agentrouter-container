// `container_git_workspace` MCP tool engine:
// - Executes git inside the project's bound `ssh_host` remote workspace (or local sandbox fallback).
// - Uses transient `GIT_CONFIG_*` `http.extraHeader` auth (NEVER embeds PAT in URLs/logs/errors!).
// - HARD-BLOCKS direct commit/push/force-push to `main`/`master`/`production` (+ target `protectedBranches`).
// - Strictly requires verified `approvalCardId` before `create_pr`.
import path from 'node:path'
import type { VerifyApprovalOptions } from '../miniprogram-ops/approval-guard.ts'
import { clampUtf8Bytes } from '../miniprogram-ops/safety-and-redaction.ts'
import type { SshExecResult, SshWorkspacePool } from '../ssh-workspace/index.ts'
import {
  buildGitAuthEnv,
  createGitRunner,
  runApprovalGatedCreatePr,
  type GitWorkspaceBridgeClient,
  type LocalGitExecFn,
} from './git-workspace-runner.ts'
import {
  DevopsSafetyError,
  assertNotProtectedBranch,
  assertSafeGitBranchName,
  assertSafeRelativePathEntry,
  assertSafeRelativeSubdir,
  normalizeProtectedBranches,
  redactDevopsSecrets,
  sanitizeGitRepoUrl,
} from './safety.ts'
import {
  collectSecretsForRedaction,
  resolveProjectDevopsTargetByKind,
  type DevopsTargetsRequestOptions,
  type ResolvedDevopsTarget,
} from './targets-client.ts'

export type { GitWorkspaceBridgeClient } from './git-workspace-runner.ts'

export const GIT_WORKSPACE_ACTIONS = [
  'clone_or_sync',
  'status',
  'diff',
  'commit',
  'push_branch',
  'create_pr',
] as const
export type ContainerGitWorkspaceAction = (typeof GIT_WORKSPACE_ACTIONS)[number]

export interface ContainerGitWorkspaceInput {
  projectId: string
  targetId?: string
  sshTargetId?: string
  executionMode?: 'auto' | 'ssh' | 'local_sandbox'
  repoSubdir?: string
  action: ContainerGitWorkspaceAction
  branch?: string
  baseBranch?: string
  paths?: string[]
  stageAll?: boolean
  commitMessage?: string
  authorName?: string
  authorEmail?: string
  staged?: boolean
  prTitle?: string
  prBody?: string
  draft?: boolean
  approvalCardId?: string
  idempotencyKey?: string
  timeoutMs?: number
}

export interface GitWorkspaceToolHooks {
  workDir?: string
  pool?: SshWorkspacePool
  fetchImpl?: typeof fetch
  githubApiBaseUrl?: string
  resolveGitTarget?: (
    projectId: string,
    targetId?: string,
  ) => Promise<ResolvedDevopsTarget<'git_repo'>>
  resolveSshTarget?: (
    projectId: string,
    sshTargetId?: string,
  ) => Promise<ResolvedDevopsTarget<'ssh_host'> | null>
  requestOptions?: DevopsTargetsRequestOptions
  approvalOptions?: VerifyApprovalOptions
  allowInsecureHostKeyForTests?: boolean
  localGitExec?: LocalGitExecFn
}

function assertGitOk(res: SshExecResult, label: string, extraSecrets: readonly string[]): void {
  if (res.exitCode !== 0) {
    const detail = redactDevopsSecrets((res.stderr || res.stdout || `exitCode=${res.exitCode}`).trim(), extraSecrets)
    throw new Error(`git ${label} failed (exit ${res.exitCode}): ${detail.slice(0, 600)}`)
  }
}

function sanitizeWorkingBranch(raw: string, prefix: string, protectedSet: ReadonlySet<string>): string {
  const cleaned = assertSafeGitBranchName(raw, 'branch')
  assertNotProtectedBranch(cleaned, protectedSet, 'work branch selection')
  if (prefix && !cleaned.includes('/') && !cleaned.startsWith(prefix)) {
    const prefixed = assertSafeGitBranchName(`${prefix}${cleaned}`, 'branch')
    assertNotProtectedBranch(prefixed, protectedSet, 'work branch selection')
    return prefixed
  }
  return cleaned
}

export async function runContainerGitWorkspace(
  client: GitWorkspaceBridgeClient,
  input: ContainerGitWorkspaceInput,
  hooks: GitWorkspaceToolHooks = {},
): Promise<Record<string, unknown>> {
  const gitTarget = hooks.resolveGitTarget
    ? await hooks.resolveGitTarget(input.projectId, input.targetId)
    : await resolveProjectDevopsTargetByKind(client, input.projectId, 'git_repo', input.targetId, hooks.requestOptions)

  const { cleanUrl, githubOwnerRepo } = sanitizeGitRepoUrl(gitTarget.config.repoUrl)
  const protectedSet = normalizeProtectedBranches(gitTarget.config.protectedBranches)
  const defaultBranch = assertSafeGitBranchName(gitTarget.config.defaultBranch || 'main', 'defaultBranch')
  const workPrefix = gitTarget.config.workBranchPrefix || 'xgf/'
  const pat = gitTarget.secret?.token
  if (
    (gitTarget.config.authKind === 'ssh_key' || Boolean(gitTarget.secret?.sshPrivateKey)) &&
    !pat &&
    (input.action === 'clone_or_sync' || input.action === 'push_branch' || input.action === 'create_pr')
  ) {
    throw new Error(
      `Bound git_repo target "${gitTarget.id}" uses authKind="ssh_key" without a PAT; configure a PAT (authKind="pat") or pre-configured host SSH agent before running ${input.action}.`,
    )
  }
  const auth = buildGitAuthEnv(pat, gitTarget.secret?.username)
  const extraSecrets = [...collectSecretsForRedaction(gitTarget.secret), ...auth.extraSecrets]
  const timeoutMs = Math.max(5_000, Math.min(input.timeoutMs ?? 90_000, 300_000))

  if (input.action === 'create_pr') {
    return runApprovalGatedCreatePr({
      client,
      projectId: input.projectId,
      gitTargetId: gitTarget.id,
      cleanUrl,
      githubOwnerRepo,
      defaultBranch,
      protectedSet,
      pat,
      extraSecrets,
      branch: input.branch,
      baseBranch: input.baseBranch,
      prTitle: input.prTitle,
      prBody: input.prBody,
      draft: input.draft,
      approvalCardId: input.approvalCardId,
      idempotencyKey: input.idempotencyKey,
      githubApiBaseUrl: hooks.githubApiBaseUrl,
      fetchImpl: hooks.fetchImpl,
      approvalOptions: hooks.approvalOptions,
    })
  }

  const safeSubdir = assertSafeRelativeSubdir(input.repoSubdir) ?? 'repo'
  const runner = await createGitRunner({
    client,
    projectId: input.projectId,
    executionMode: input.executionMode,
    sshTargetId: input.sshTargetId,
    safeSubdir,
    authEnv: auth.env,
    extraSecrets,
    timeoutMs,
    approvalCardId: input.approvalCardId,
    workDir: hooks.workDir,
    pool: hooks.pool,
    resolveSshTarget: hooks.resolveSshTarget,
    requestOptions: hooks.requestOptions,
    approvalOptions: hooks.approvalOptions,
    allowInsecureHostKeyForTests: hooks.allowInsecureHostKeyForTests,
    localGitExec: hooks.localGitExec,
  })

  const targetSummary = {
    id: gitTarget.id,
    label: gitTarget.label,
    repoUrl: cleanUrl,
    defaultBranch,
    protectedBranches: [...protectedSet],
    executionMode: runner.mode,
    repoDir: runner.repoDir,
  }

  if (input.action === 'clone_or_sync') {
    const baseBranch = assertSafeGitBranchName(input.baseBranch ?? defaultBranch, 'baseBranch')
    const workBranch = input.branch?.trim() ? sanitizeWorkingBranch(input.branch, workPrefix, protectedSet) : null
    const check = await runner.run(['rev-parse', '--is-inside-work-tree'])
    let cloned = false
    if (check.exitCode !== 0) {
      const parentCwd = runner.mode === 'ssh' ? '.' : path.dirname(runner.repoDir)
      const destArg = runner.mode === 'ssh' ? safeSubdir : runner.repoDir
      const cl = await runner.run(['clone', '--origin', 'origin', cleanUrl, destArg], {
        withAuth: true,
        cwd: parentCwd,
      })
      assertGitOk(cl, 'clone', extraSecrets)
      cloned = true
    } else {
      const ft = await runner.run(['fetch', '--prune', 'origin'], { withAuth: true })
      assertGitOk(ft, 'fetch', extraSecrets)
    }
    if (workBranch) {
      const co = await runner.run(['checkout', '-B', workBranch, `origin/${baseBranch}`])
      assertGitOk(co, 'checkout', extraSecrets)
    }
    const headRef = await runner.run(['rev-parse', '--abbrev-ref', 'HEAD'])
    const headSha = await runner.run(['rev-parse', '--short', 'HEAD'])
    return {
      ok: true,
      action: 'clone_or_sync',
      cloned,
      branch: headRef.stdout.trim(),
      headSha: headSha.stdout.trim(),
      target: targetSummary,
    }
  }

  if (input.action === 'status') {
    const st = await runner.run(['status', '--porcelain=v2', '--branch'])
    assertGitOk(st, 'status', extraSecrets)
    const bounded = clampUtf8Bytes(redactDevopsSecrets(st.stdout, extraSecrets), 32 * 1024)
    return { ok: true, action: 'status', output: bounded.text, truncated: bounded.truncated, target: targetSummary }
  }

  if (input.action === 'diff') {
    const argv = ['diff', ...(input.staged ? ['--cached'] : [])]
    if (input.paths && input.paths.length > 0) {
      argv.push('--', ...input.paths.map((p) => assertSafeRelativePathEntry(p, 'path')))
    }
    const df = await runner.run(argv)
    assertGitOk(df, 'diff', extraSecrets)
    const bounded = clampUtf8Bytes(redactDevopsSecrets(df.stdout, extraSecrets), 48 * 1024)
    return { ok: true, action: 'diff', diff: bounded.text, truncated: bounded.truncated, target: targetSummary }
  }

  if (input.action === 'commit') {
    const msg = input.commitMessage?.trim() ?? ''
    if (msg.length < 3 || msg.includes('\0') || (msg.split(/\r?\n/)[0] ?? '').trim().length < 3) {
      throw new Error('`commitMessage` (at least 3 chars, no NUL bytes) is required for action="commit".')
    }
    const curRes = await runner.run(['rev-parse', '--abbrev-ref', 'HEAD'])
    assertGitOk(curRes, 'rev-parse', extraSecrets)
    const currentBranch = curRes.stdout.trim()
    if (!currentBranch || currentBranch === 'HEAD') {
      throw new DevopsSafetyError('protected_branch_blocked', 'Refused to commit on detached HEAD; check out a feature branch first.')
    }
    assertNotProtectedBranch(currentBranch, protectedSet, 'git commit')
    if (input.paths && input.paths.length > 0) {
      const addRes = await runner.run(['add', '--', ...input.paths.map((p) => assertSafeRelativePathEntry(p, 'path'))])
      assertGitOk(addRes, 'add', extraSecrets)
    } else if (input.stageAll !== false) {
      const addRes = await runner.run(['add', '-A'])
      assertGitOk(addRes, 'add', extraSecrets)
    }
    const commitArgv: string[] = []
    if (input.authorName !== undefined) {
      const cleanAuthor = input.authorName.trim()
      if (/[\r\n\0]/.test(cleanAuthor)) throw new Error('`authorName` cannot contain newlines or NUL bytes.')
      if (cleanAuthor) commitArgv.push('-c', `user.name=${cleanAuthor}`)
    }
    if (input.authorEmail !== undefined) {
      const cleanEmail = input.authorEmail.trim()
      if (/[\r\n\0]/.test(cleanEmail)) throw new Error('`authorEmail` cannot contain newlines or NUL bytes.')
      if (cleanEmail) commitArgv.push('-c', `user.email=${cleanEmail}`)
    }
    commitArgv.push('commit', '-m', msg.slice(0, 1000))
    const cm = await runner.run(commitArgv)
    assertGitOk(cm, 'commit', extraSecrets)
    const shaRes = await runner.run(['rev-parse', '--short', 'HEAD'])
    return {
      ok: true,
      action: 'commit',
      branch: currentBranch,
      commitSha: shaRes.stdout.trim(),
      output: redactDevopsSecrets(cm.stdout.trim(), extraSecrets).slice(0, 1000),
      target: targetSummary,
    }
  }

  // --- action === 'push_branch' (strictly non-force, strictly non-protected) ---
  const curRes = await runner.run(['rev-parse', '--abbrev-ref', 'HEAD'])
  assertGitOk(curRes, 'rev-parse', extraSecrets)
  const currentBranch = curRes.stdout.trim()
  if (!currentBranch || currentBranch === 'HEAD') {
    throw new DevopsSafetyError('protected_branch_blocked', 'Refused to push from detached HEAD.')
  }
  const targetBranch = input.branch?.trim()
    ? assertSafeGitBranchName(input.branch, 'branch')
    : assertSafeGitBranchName(currentBranch, 'branch')
  assertNotProtectedBranch(currentBranch, protectedSet, 'git push_branch (current branch)')
  assertNotProtectedBranch(targetBranch, protectedSet, 'git push_branch (target branch)')

  const pushRes = await runner.run(['push', '-u', 'origin', `${currentBranch}:${targetBranch}`], { withAuth: true })
  assertGitOk(pushRes, 'push', extraSecrets)
  return {
    ok: true,
    action: 'push_branch',
    branch: targetBranch,
    output: redactDevopsSecrets(`${pushRes.stdout}\n${pushRes.stderr}`.trim(), extraSecrets).slice(0, 1000),
    target: targetSummary,
  }
}
