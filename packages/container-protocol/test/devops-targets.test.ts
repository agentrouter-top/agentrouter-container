import { describe, expect, it } from 'vitest'
import {
  AgentDeployAppTargetConfigSchema,
  GitRepoTargetConfigSchema,
  MANDATORY_GIT_PROTECTED_BRANCHES,
  SshHostTargetConfigSchema,
  UpsertDevopsTargetRequestSchema,
  normalizeGitProtectedBranches,
} from '../src/devops-targets.ts'

describe('DevOps Target Bindings Protocol Schemas', () => {
  it('validates git_repo configs and ALWAYS enforces mandatory protectedBranches', () => {
    const parsedHttps = GitRepoTargetConfigSchema.parse({
      repoUrl: 'https://github.com/agentrouter-top/demo-app.git',
      protectedBranches: [],
    })
    expect(parsedHttps.defaultBranch).toBe('main')
    expect(parsedHttps.workBranchPrefix).toBe('xgf/')
    expect(parsedHttps.authKind).toBe('none')
    expect(parsedHttps.protectedBranches).toEqual([...MANDATORY_GIT_PROTECTED_BRANCHES])

    const parsedScp = GitRepoTargetConfigSchema.parse({
      repoUrl: 'git@github.com:agentrouter-top/demo-app.git',
      defaultBranch: 'develop',
      workBranchPrefix: 'bot/',
      protectedBranches: ['release', 'main', 'staging', 'release'],
      authKind: 'ssh_key',
    })
    expect(parsedScp.protectedBranches).toEqual(['main', 'master', 'production', 'release', 'staging'])

    const parsedSshUrl = GitRepoTargetConfigSchema.parse({
      repoUrl: 'ssh://git@git.example.com:2222/team/demo-app.git',
      authKind: 'ssh_key',
    })
    expect(parsedSshUrl.repoUrl).toBe('ssh://git@git.example.com:2222/team/demo-app.git')

    expect(normalizeGitProtectedBranches(['prod-canary'])).toEqual([
      'main',
      'master',
      'production',
      'prod-canary',
    ])
  })

  it('rejects embedded credentials, shell metachars, and secret smuggling in git_repo config', () => {
    const badUrls = [
      'https://user:ghp_secret123@github.com/org/repo.git',
      'https://ghp_secret123@github.com/org/repo.git',
      'ssh://git:superpass@github.com/org/repo.git',
      'http://github.com/org/repo.git',
      'https://github.com/org/repo.git;rm -rf /',
      'https://github.com/org/../secret.git',
      'git@github.com:org/repo.git$(whoami)',
    ]
    for (const repoUrl of badUrls) {
      expect(GitRepoTargetConfigSchema.safeParse({ repoUrl }).success, repoUrl).toBe(false)
    }

    // Strict object rejects secret fields smuggled into config
    expect(
      GitRepoTargetConfigSchema.safeParse({
        repoUrl: 'https://github.com/org/repo.git',
        token: 'ghp_smuggled',
      }).success,
    ).toBe(false)

    // Dangerous branch names rejected
    expect(
      GitRepoTargetConfigSchema.safeParse({
        repoUrl: 'https://github.com/org/repo.git',
        defaultBranch: '--upload-pack=evil',
      }).success,
    ).toBe(false)
  })

  it('validates ssh_host configs and rejects traversal, option injection, and shell metachars', () => {
    const parsed = SshHostTargetConfigSchema.parse({
      host: 'deploy-01.example.com',
      user: 'deploy',
      workspaceRoot: '/srv/workspaces/miniapp',
      knownHostsEntries: ['deploy-01.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey'],
      pinnedFingerprints: ['SHA256:abcdef0123456789'],
    })
    expect(parsed.port).toBe(22)
    expect(parsed.policyMode).toBe('approval_gated')
    expect(parsed.authKind).toBe('private_key')

    // IPv6 host accepted
    expect(
      SshHostTargetConfigSchema.safeParse({
        host: '2001:db8::1',
        user: 'ops_user',
        workspaceRoot: '/opt/app',
      }).success,
    ).toBe(true)

    const badConfigs = [
      { host: '-oProxyCommand=evil', user: 'deploy', workspaceRoot: '/srv/app' },
      { host: 'host.example.com;id', user: 'deploy', workspaceRoot: '/srv/app' },
      { host: 'host.example.com', user: 'deploy', workspaceRoot: 'relative/path' },
      { host: 'host.example.com', user: 'deploy', workspaceRoot: '/srv/app/../../etc' },
      { host: 'host.example.com', user: 'deploy', workspaceRoot: '/srv/app$(id)' },
      { host: 'host.example.com', user: 'deploy', workspaceRoot: '/srv/app', port: 0 },
      { host: 'host.example.com', user: 'deploy', workspaceRoot: '/srv/app', password: 'leak' },
    ]
    for (const cfg of badConfigs) {
      expect(SshHostTargetConfigSchema.safeParse(cfg).success, JSON.stringify(cfg)).toBe(false)
    }
  })

  it('validates agentdeploy_app configs and blocks non-HTTPS non-loopback or credentialed URLs', () => {
    const parsed = AgentDeployAppTargetConfigSchema.parse({
      providerBaseUrl: 'https://deploy.agentrouter.top/',
      appId: 'app-mini-01',
      previewUrl: 'https://preview.mini.example.com/',
      registryAddress: 'registry.example.com/team/miniapp',
    })
    expect(parsed.providerBaseUrl).toBe('https://deploy.agentrouter.top')
    expect(parsed.previewUrl).toBe('https://preview.mini.example.com')
    expect(parsed.port).toBe(3000)
    expect(parsed.healthPath).toBe('/healthz')
    expect(parsed.environmentScope).toBe('preview')

    // Loopback HTTP allowed for local dev/testing
    expect(
      AgentDeployAppTargetConfigSchema.safeParse({
        providerBaseUrl: 'http://127.0.0.1:4100',
        appId: 'local-app',
      }).success,
    ).toBe(true)

    const badConfigs = [
      { providerBaseUrl: 'http://deploy.example.com', appId: 'app-1' },
      { providerBaseUrl: 'https://user:pass@deploy.example.com', appId: 'app-1' },
      { providerBaseUrl: 'https://deploy.example.com?token=123', appId: 'app-1' },
      { providerBaseUrl: 'https://deploy.example.com', appId: 'app-1', healthPath: 'healthz' },
      { providerBaseUrl: 'https://deploy.example.com', appId: 'app-1', healthPath: '/a/../b' },
      { providerBaseUrl: 'https://deploy.example.com', appId: 'app-1', apiKey: 'smuggled' },
    ]
    for (const cfg of badConfigs) {
      expect(AgentDeployAppTargetConfigSchema.safeParse(cfg).success, JSON.stringify(cfg)).toBe(false)
    }
  })

  it('validates upsert requests, rejects empty secret objects, and rejects clearSecret + secret', () => {
    expect(
      UpsertDevopsTargetRequestSchema.safeParse({
        kind: 'git_repo',
        label: 'Main Repo',
        config: { repoUrl: 'https://github.com/org/repo.git', authKind: 'pat' },
        secret: {},
      }).success,
    ).toBe(false)

    expect(
      UpsertDevopsTargetRequestSchema.safeParse({
        kind: 'agentdeploy_app',
        label: 'Staging',
        config: { providerBaseUrl: 'https://deploy.example.com', appId: 'app-1' },
        secret: { apiKey: 'adp_1234567890' },
        clearSecret: true,
      }).success,
    ).toBe(false)

    expect(
      UpsertDevopsTargetRequestSchema.safeParse({
        kind: 'ssh_host',
        label: 'Prod Bastion',
        config: { host: 'bastion.example.com', user: 'ops', workspaceRoot: '/srv/work' },
        clearSecret: true,
      }).success,
    ).toBe(true)
  })
})
