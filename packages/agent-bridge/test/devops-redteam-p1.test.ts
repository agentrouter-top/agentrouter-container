import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertSafeAgentDeployBaseUrl,
  assertSafeContainerImageRef,
  assertSafeRegistryAddress,
  assertSafeRelativePathEntry,
  assertSafeRelativeSubdir,
  assertSshCommandNotProtectedGitPush,
  createDefaultDevopsSshDriver,
  runContainerGitWorkspace,
  runContainerWebDeploy,
  type GitWorkspaceBridgeClient,
  type ResolvedDevopsTarget,
  type WebDeployBridgeClient,
} from '../src/index.ts'
import type { SshSession, SshTransportDriver } from '../src/ssh-workspace/index.ts'

describe('PR #270 Red-Team P0/P1 Regressions (#1740)', () => {
  it('P0: blocks --repo, wrapper flags, git global flags, --all/--mirror, and $()/backtick subshell push bypasses', () => {
    const blockedCommands = [
      'git push --repo origin main feature',
      'git push --repo=origin main feature',
      'env -u FOO git push origin main',
      'env -C /tmp FOO=1 git push origin master',
      'sudo -u deploy git push origin main',
      'command git push origin main',
      'nice -n 5 git push origin main',
      'nohup git push origin production',
      'timeout 30 git push origin main',
      'git --namespace foo push origin main',
      'git --exec-path /usr/lib/git-core push origin main',
      'git --config-env user.name=FOO push origin main',
      'git push --all origin',
      'git push --mirror origin',
      'echo $(git push origin main)',
      'echo `git push origin main`',
      '(git push origin main)',
      'git push -- origin main',
    ]
    for (const cmd of blockedCommands) {
      expect(
        () => assertSshCommandNotProtectedGitPush({ command: cmd }),
        `Expected blocked: ${cmd}`,
      ).toThrow(/Blocked|Force pushes/i)
    }
    // Also blocks argv form with command substitution inside an arg
    expect(() =>
      assertSshCommandNotProtectedGitPush({ argv: ['echo', '$(git push origin main)'] }),
    ).toThrow(/Blocked/i)
    // Legitimate explicit feature branch push remains allowed
    expect(() =>
      assertSshCommandNotProtectedGitPush({ command: 'git push origin xgf/feature-123' }),
    ).not.toThrow()
    expect(() =>
      assertSshCommandNotProtectedGitPush({ command: 'git push --repo origin xgf/feature-123' }),
    ).not.toThrow()
  })

  it('P1-2: cleans up ephemeral SSH private key dir on unexpected disconnect via session.onClose', async () => {
    let capturedKeyPath = ''
    let triggerUnexpectedDisconnect: (() => void) | null = null
    const fakeInnerDriver: SshTransportDriver = {
      name: 'openssh_mux',
      async connect(target) {
        capturedKeyPath = target.privateKeyPath ?? ''
        expect(capturedKeyPath).toBeTruthy()
        expect(existsSync(capturedKeyPath)).toBe(true)
        const session: SshSession = {
          id: 'sess_drop_1',
          targetKey: 'u@h:22',
          isAlive: () => triggerUnexpectedDisconnect !== null,
          exec: async () => ({ exitCode: 0, stdout: '', stderr: '', truncated: false, timedOut: false, durationMs: 1 }),
          getSftp: async () => { throw new Error('unused') },
          close: async () => {},
          onClose(listener) {
            triggerUnexpectedDisconnect = () => {
              triggerUnexpectedDisconnect = null
              listener()
            }
          },
        }
        return session
      },
    }

    const driver = createDefaultDevopsSshDriver(fakeInnerDriver)
    await driver.connect(
      {
        host: '203.0.113.10',
        port: 22,
        username: 'builder',
        workspaceRoot: '/workspace',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST_TEMP_KEY\n-----END OPENSSH PRIVATE KEY-----',
      },
      'builder@203.0.113.10:22',
    )
    const keyDir = path.dirname(capturedKeyPath)
    expect(existsSync(capturedKeyPath)).toBe(true)

    // Simulate abrupt socket drop (no session.close() call)
    triggerUnexpectedDisconnect!()
    await new Promise((r) => setTimeout(r, 30))
    expect(existsSync(capturedKeyPath)).toBe(false)
    expect(existsSync(keyDir)).toBe(false)
  })

  it('P1-3: enforces registry SSRF (IPv4 + [::1]:5000), keeps IMDS blocked under allowLoopbackForTests, validates volume/health, and preserves non-secret env words', async () => {
    // Registry SSRF & IPv6 port parsing
    expect(() => assertSafeRegistryAddress('127.0.0.1:5000')).toThrow(/localhost or private/i)
    expect(() => assertSafeRegistryAddress('169.254.169.254')).toThrow(/localhost or private/i)
    expect(() => assertSafeRegistryAddress('[::1]:5000')).toThrow(/localhost or private/i)
    expect(() => assertSafeContainerImageRef('[::1]:5000/app:latest')).toThrow(/localhost or private/i)
    expect(assertSafeRegistryAddress('GHCR.IO')).toBe('ghcr.io')
    expect(assertSafeContainerImageRef('GHCR.IO/org/app:v1')).toBe('ghcr.io/org/app:v1')

    // allowLoopbackForTests ONLY exempts loopback, NEVER IMDS or RFC1918
    expect(assertSafeAgentDeployBaseUrl('http://127.0.0.1:9999/v1', { allowLoopbackForTests: true })).toBe('http://127.0.0.1:9999/v1')
    expect(() => assertSafeAgentDeployBaseUrl('https://169.254.169.254/v1', { allowLoopbackForTests: true })).toThrow(/private/i)
    expect(() => assertSafeAgentDeployBaseUrl('https://10.0.0.5/v1', { allowLoopbackForTests: true })).toThrow(/private/i)

    const baseTarget: ResolvedDevopsTarget<'agentdeploy_app'> = {
      id: 'tgt_ad_sec',
      projectId: 'prj_1',
      kind: 'agentdeploy_app',
      label: 'Preview',
      config: {
        providerBaseUrl: 'http://127.0.0.1:9999/v1/providers/agentdeploy',
        appId: 'ad-sec1',
        previewUrl: null,
        port: 3000,
        healthPath: '/healthz',
        environmentScope: 'preview',
        registryAddress: null,
      },
      hasSecret: true,
      secretHint: 'sk-***1',
      secret: { apiKey: 'sk-test-key-123456' },
    }
    const stubClient: WebDeployBridgeClient = {
      baseUrl: 'http://127.0.0.1:9999',
      token: 'tok',
      agentId: 'ops',
      getEvents: async () => ({ projectId: 'prj_1', events: [], lastSeq: 0, hasMore: false }),
    }

    // Rejects private registry.address, invalid healthPath, invalid volume.path
    await expect(
      runContainerWebDeploy(
        stubClient,
        {
          projectId: 'prj_1',
          action: 'deploy',
          image: 'ghcr.io/org/app:1',
          registry: { address: '169.254.169.254', username: 'u', password: 'p' },
        },
        { resolveTarget: async () => baseTarget, allowLoopbackForTests: true },
      ),
    ).rejects.toThrow(/localhost or private/i)

    await expect(
      runContainerWebDeploy(
        stubClient,
        { projectId: 'prj_1', action: 'deploy', image: 'ghcr.io/org/app:1', health: 'healthz' },
        { resolveTarget: async () => baseTarget, allowLoopbackForTests: true },
      ),
    ).rejects.toThrow(/must start with "\/"/i)

    await expect(
      runContainerWebDeploy(
        stubClient,
        { projectId: 'prj_1', action: 'deploy', image: 'ghcr.io/org/app:1', volume: { path: '/data/../etc' } },
        { resolveTarget: async () => baseTarget, allowLoopbackForTests: true },
      ),
    ).rejects.toThrow(/volume mount path/i)

    // Non-secret NODE_ENV=production does NOT redact "production" in error messages!
    const prodTarget: ResolvedDevopsTarget<'agentdeploy_app'> = {
      ...baseTarget,
      config: { ...baseTarget.config, environmentScope: 'production' },
    }
    await expect(
      runContainerWebDeploy(
        stubClient,
        {
          projectId: 'prj_1',
          action: 'deploy',
          image: 'ghcr.io/org/app:1',
          environment: { NODE_ENV: 'production' },
        },
        { resolveTarget: async () => prodTarget, allowLoopbackForTests: true },
      ),
    ).rejects.toThrow(/Deploying to "production"/)
  })

  it('P1-4: rejects leading "/" & "." in paths, NUL in multiline commitMessage, newline in authorName, and ssh_key without PAT', async () => {
    expect(() => assertSafeRelativeSubdir('/etc/passwd')).toThrow(/relative path/i)
    expect(() => assertSafeRelativeSubdir('C:\\Windows')).toThrow(/relative path/i)
    expect(() => assertSafeRelativePathEntry('.')).toThrow(/Unsafe/i)
    expect(() => assertSafeRelativePathEntry('/etc/passwd')).toThrow(/relative path/i)

    const client: GitWorkspaceBridgeClient = {
      baseUrl: 'http://127.0.0.1:9999',
      token: 'tok',
      agentId: 'ops',
      getEvents: async () => ({ projectId: 'prj_1', events: [], lastSeq: 0, hasMore: false }),
    }
    const baseGitTarget: ResolvedDevopsTarget<'git_repo'> = {
      id: 'tgt_git_sec',
      projectId: 'prj_1',
      kind: 'git_repo',
      label: 'repo',
      config: {
        repoUrl: 'https://github.com/agentrouter-top/agentrouter-apps.git',
        defaultBranch: 'main',
        workBranchPrefix: 'xgf/',
        protectedBranches: ['main', 'master', 'production'],
        authKind: 'pat',
      },
      hasSecret: true,
      secretHint: 'pat',
      secret: { token: 'ghp_1234567890abcdef' },
    }
    const fakeExec = async (argv: string[]) => ({
      exitCode: 0,
      stdout: argv[0] === 'rev-parse' ? 'xgf/ok\n' : '',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 1,
    })

    // paths: ['.'] and paths: ['/etc/passwd'] rejected cleanly (never crashes with undefined argv)
    await expect(
      runContainerGitWorkspace(
        client,
        { projectId: 'prj_1', action: 'diff', paths: ['.'], executionMode: 'local_sandbox' },
        { resolveGitTarget: async () => baseGitTarget, resolveSshTarget: async () => null, localGitExec: fakeExec },
      ),
    ).rejects.toThrow(/Unsafe path/i)

    await expect(
      runContainerGitWorkspace(
        client,
        { projectId: 'prj_1', action: 'commit', paths: ['/etc/passwd'], commitMessage: 'fix: test', executionMode: 'local_sandbox' },
        { resolveGitTarget: async () => baseGitTarget, resolveSshTarget: async () => null, localGitExec: fakeExec },
      ),
    ).rejects.toThrow(/relative path/i)

    // NUL byte on line 2 of commitMessage rejected
    await expect(
      runContainerGitWorkspace(
        client,
        { projectId: 'prj_1', action: 'commit', commitMessage: 'feat: line1\nline2\0bad', executionMode: 'local_sandbox' },
        { resolveGitTarget: async () => baseGitTarget, resolveSshTarget: async () => null, localGitExec: fakeExec },
      ),
    ).rejects.toThrow(/no NUL bytes/i)

    // Newline in authorName rejected
    await expect(
      runContainerGitWorkspace(
        client,
        { projectId: 'prj_1', action: 'commit', commitMessage: 'feat: ok', authorName: 'Alice\nInjected', executionMode: 'local_sandbox' },
        { resolveGitTarget: async () => baseGitTarget, resolveSshTarget: async () => null, localGitExec: fakeExec },
      ),
    ).rejects.toThrow(/authorName/i)

    // authKind="ssh_key" + sshPrivateKey without PAT fails fast instead of silently ignoring key
    await expect(
      runContainerGitWorkspace(
        client,
        { projectId: 'prj_1', action: 'clone_or_sync', executionMode: 'local_sandbox' },
        {
          resolveGitTarget: async () => ({
            ...baseGitTarget,
            config: { ...baseGitTarget.config, authKind: 'ssh_key' },
            secret: { sshPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nKEY\n-----END OPENSSH PRIVATE KEY-----' },
          }),
          resolveSshTarget: async () => null,
          localGitExec: fakeExec,
        },
      ),
    ).rejects.toThrow(/authKind="ssh_key" without a PAT/i)
  })
})
