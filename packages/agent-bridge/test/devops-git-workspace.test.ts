import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { GetEventsResponse, PostEventResponse, ProjectEvent } from '@agentrouter-top/container-protocol'
import {
  runContainerGitWorkspace,
  type GitWorkspaceBridgeClient,
  type ResolvedDevopsTarget,
} from '../src/index.ts'

const FAKE_GIT_PAT = 'ghp_secret_git_pat_token_77777777777'

function approvedPrEvents(cardId: string): ProjectEvent[] {
  return [
    {
      id: 'evt_1',
      seq: 1,
      projectId: 'prj_git_1',
      createdAt: '2026-12-29T10:00:00.000Z',
      actor: { role: 'agent', id: 'agent_1', name: 'ops' },
      payload: {
        kind: 'card',
        cardId,
        status: 'responded',
        card: {
          type: 'approval_gate',
          title: 'PR 创建审批',
          summary: '允许向 main 提交 Pull Request',
          riskLevel: 'medium',
          approvalStatus: 'pending',
        },
      },
    } as unknown as ProjectEvent,
    {
      id: 'evt_2',
      seq: 2,
      projectId: 'prj_git_1',
      createdAt: '2026-12-29T10:01:00.000Z',
      actor: { role: 'customer', id: 'usr_owner', name: 'Owner' },
      payload: { kind: 'card_response',
        cardType: 'approval_gate', cardId, action: 'approve', comment: '批准提 PR' },
    } as unknown as ProjectEvent,
  ]
}

describe('Phase 2 DevOps MCP Tools: container_git_workspace (branch protection, zero-leak PAT & PR approval)', () => {
  let mockGhServer: http.Server
  let mockGhUrl = ''
  const prBodies: Array<{ auth: string; body: Record<string, unknown> }> = []

  beforeAll(async () => {
    mockGhServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/repos/agentrouter-top/agentrouter-apps/pulls') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
          prBodies.push({ auth: String(req.headers.authorization ?? ''), body: parsed })
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              number: 42,
              html_url: 'https://github.com/agentrouter-top/agentrouter-apps/pull/42',
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => mockGhServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockGhServer.address() as { port: number }
    mockGhUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => mockGhServer.close(() => resolve()))
  })

  it('hard-blocks protected branches, keeps PAT out of URLs/logs via http.extraHeader, and requires approvalCardId for create_pr', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ar-git-ws-test-'))
    try {
      const bareRepo = path.join(tmpRoot, 'origin.git')
      const seedRepo = path.join(tmpRoot, 'seed')
      const workDir = path.join(tmpRoot, 'work')
      execFileSync('git', ['init', '--bare', '--initial-branch=main', bareRepo])
      execFileSync('git', ['clone', bareRepo, seedRepo])
      execFileSync('git', ['-C', seedRepo, 'config', 'user.email', 'test@agentrouter.top'])
      execFileSync('git', ['-C', seedRepo, 'config', 'user.name', 'Test'])
      writeFileSync(path.join(seedRepo, 'README.md'), 'hello\n', 'utf8')
      execFileSync('git', ['-C', seedRepo, 'add', 'README.md'])
      execFileSync('git', ['-C', seedRepo, 'commit', '-m', 'init'])
      execFileSync('git', ['-C', seedRepo, 'push', '-u', 'origin', 'main'])

      const observedEnvs: Array<Record<string, string>> = []
      const postedEvents: Array<Record<string, unknown>> = []
      const client: GitWorkspaceBridgeClient = {
        baseUrl: mockGhUrl,
        token: 'ar_brg_tok',
        agentId: 'ops_1',
        getEvents: async (): Promise<GetEventsResponse> => ({
          projectId: 'prj_git_1',
          events: approvedPrEvents('card_pr_ok'),
          lastSeq: 2,
          hasMore: false,
        }),
        postEvent: async (_pid, input): Promise<PostEventResponse> => {
          postedEvents.push(input.payload as unknown as Record<string, unknown>)
          return { event: { seq: postedEvents.length } } as PostEventResponse
        },
      }

      const gitTargetBase: ResolvedDevopsTarget<'git_repo'> = {
        id: 'tgt_git_1',
        projectId: 'prj_git_1',
        kind: 'git_repo',
        label: 'agentrouter-apps',
        config: {
          repoUrl: 'https://github.com/agentrouter-top/agentrouter-apps.git',
          defaultBranch: 'main',
          workBranchPrefix: 'xgf/',
          protectedBranches: ['main', 'master', 'production', 'release'],
          authKind: 'pat',
        },
        hasSecret: true,
        secretHint: 'ghp_***7777',
        secret: { token: FAKE_GIT_PAT, username: 'x-access-token' },
      }

      // 1. Rejects repoUrl with inline credentials
      await expect(
        runContainerGitWorkspace(
          client,
          { projectId: 'prj_git_1', action: 'status', executionMode: 'local_sandbox' },
          {
            workDir,
            resolveGitTarget: async () => ({
              ...gitTargetBase,
              config: { ...gitTargetBase.config, repoUrl: `https://u:${FAKE_GIT_PAT}@github.com/agentrouter-top/agentrouter-apps.git` },
            }),
          },
        ),
      ).rejects.toThrow(/must NOT embed inline/i)

      const localGitExec = async (argv: string[], cwd: string, env: Record<string, string>) => {
        observedEnvs.push({ ...env })
        const rewritten = argv.map((a) => (a === gitTargetBase.config.repoUrl ? bareRepo : a))
        try {
          const stdout = execFileSync('git', rewritten, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' })
          return { exitCode: 0, stdout, stderr: '', truncated: false, timedOut: false, durationMs: 5 }
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string }
          return { exitCode: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? ''), truncated: false, timedOut: false, durationMs: 5 }
        }
      }

      const hooks = {
        workDir,
        resolveGitTarget: async () => gitTargetBase,
        resolveSshTarget: async () => null,
        localGitExec,
        githubApiBaseUrl: mockGhUrl,
      }

      // 2. Rejects clone_or_sync onto protected branch
      await expect(
        runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'clone_or_sync', branch: 'main', executionMode: 'local_sandbox' }, hooks),
      ).rejects.toThrow(/protected/i)

      // 3. Clone onto main first -> commit & push_branch MUST hard-block on main!
      await runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'clone_or_sync', executionMode: 'local_sandbox' }, hooks)
      expect(
        observedEnvs.some(
          (e) => e.GIT_CONFIG_KEY_0 === 'http.extraHeader' && String(e.GIT_CONFIG_VALUE_0).startsWith('Authorization: Basic '),
        ),
      ).toBe(true)

      await expect(
        runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'commit', commitMessage: 'bad commit on main', executionMode: 'local_sandbox' }, hooks),
      ).rejects.toThrow(/protected/i)
      await expect(
        runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'push_branch', executionMode: 'local_sandbox' }, hooks),
      ).rejects.toThrow(/protected/i)

      // 4. Auto-prefixed work branch `xgf/feat-health`: edit, diff, commit, push_branch
      const syncRes = await runContainerGitWorkspace(
        client,
        { projectId: 'prj_git_1', action: 'clone_or_sync', branch: 'feat-health', executionMode: 'local_sandbox' },
        hooks,
      )
      expect(syncRes.branch).toBe('xgf/feat-health')
      const repoDir = (syncRes.target as { repoDir: string }).repoDir
      const remoteUrl = execFileSync('git', ['-C', repoDir, 'remote', 'get-url', 'origin'], { encoding: 'utf8' })
      expect(remoteUrl).not.toContain(FAKE_GIT_PAT)

      writeFileSync(path.join(repoDir, 'README.md'), 'hello v2\n', 'utf8')
      const diffRes = await runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'diff', executionMode: 'local_sandbox' }, hooks)
      expect(String(diffRes.diff)).toContain('+hello v2')

      const commitRes = await runContainerGitWorkspace(
        client,
        {
          projectId: 'prj_git_1',
          action: 'commit',
          commitMessage: 'feat: add health endpoint',
          authorName: 'Agent',
          authorEmail: 'agent@agentrouter.top',
          executionMode: 'local_sandbox',
        },
        hooks,
      )
      expect(commitRes.ok).toBe(true)
      expect(commitRes.branch).toBe('xgf/feat-health')

      await expect(
        runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'push_branch', branch: 'release', executionMode: 'local_sandbox' }, hooks),
      ).rejects.toThrow(/protected/i)

      const pushRes = await runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'push_branch', executionMode: 'local_sandbox' }, hooks)
      expect(pushRes.ok).toBe(true)
      expect(pushRes.branch).toBe('xgf/feat-health')
      expect(JSON.stringify(pushRes)).not.toContain(FAKE_GIT_PAT)

      // 5. create_pr strictly requires approvalCardId & non-protected headBranch
      await expect(
        runContainerGitWorkspace(client, { projectId: 'prj_git_1', action: 'create_pr', branch: 'xgf/feat-health', prTitle: 'Add health check' }, hooks),
      ).rejects.toThrow(/approval_gate/i)

      await expect(
        runContainerGitWorkspace(
          client,
          { projectId: 'prj_git_1', action: 'create_pr', branch: 'main', prTitle: 'Bad PR', approvalCardId: 'card_pr_ok' },
          hooks,
        ),
      ).rejects.toThrow(/protected/i)

      const prRes = await runContainerGitWorkspace(
        client,
        {
          projectId: 'prj_git_1',
          action: 'create_pr',
          branch: 'xgf/feat-health',
          prTitle: 'Add health check endpoint',
          prBody: 'Verified preview on agentdeploy',
          approvalCardId: 'card_pr_ok',
        },
        hooks,
      )
      expect(prRes.ok).toBe(true)
      expect(prBodies[0]?.auth).toBe(`Bearer ${FAKE_GIT_PAT}`)
      expect(prBodies[0]?.body).toMatchObject({ head: 'xgf/feat-health', base: 'main', title: 'Add health check endpoint' })
      expect((prRes.receipt as { prNumber: number; approvalCardId: string })).toMatchObject({
        prNumber: 42,
        approvalCardId: 'card_pr_ok',
      })
      expect(JSON.stringify(prRes)).not.toContain(FAKE_GIT_PAT)
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
