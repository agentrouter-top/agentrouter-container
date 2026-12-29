// Integration & Security Tests for Encrypted Per-Project DevOps Target Bindings (Track 1)
// Proves: CRUD for all 3 kinds, /api/projects/:id alias parity, AES-256-GCM encryption at rest,
// zero secret leakage, partial-update preservation, clearSecret, kind immutability (409),
// cross-tenant 403, cross-project targetId conflict protection, Bridge mandatory X-Bridge-Project-Id,
// cryptographic AAD anti-swap (same-owner & cross-tenant), production fail-closed 503, and key rotation.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ExternalCredentialVault } from '../server/domains/external-ingest/credential-vault.ts'
import {
  resolveProjectDevopsTargetForBridge,
  upsertProjectDevopsTarget,
} from '../server/domains/projects/devops-targets-repo.ts'
import { HttpError } from '../server/errors.ts'
import { startContainerRuntime, type RunningContainerRuntime } from '../server/index.ts'

const BRIDGE_TOKEN = 'ar_brg_devops_targets_test_token_1234'
const MASTER_KEY_V1 = 'a1'.repeat(32)
const MASTER_KEY_V2 = 'b2'.repeat(32)
const GIT_PAT = 'ghp_SecretTokenAlphaBravo9876543210'
const SSH_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nMOCK_KEY_BODY_SECRET_LINE\n-----END OPENSSH PRIVATE KEY-----'
const DEPLOY_KEY = 'adp_live_SuperSecretDeployKey7788'

describe('Encrypted Per-Project DevOps Target Bindings (Customer + Bridge + AAD Vault)', () => {
  let pglite: PGlite
  let socketServer: PGLiteSocketServer
  let tmpDir: string
  let rt: RunningContainerRuntime
  let projectA: string
  let projectA2: string
  let projectB: string

  const customerJson = (urlPath: string, subject: string, method: string, body?: unknown) =>
    fetch(`${rt.baseUrl}${urlPath}`, {
      method,
      headers: {
        'x-subject': subject,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  const bridgeFetch = (urlPath: string, method: string, scopedProjectId?: string) =>
    fetch(`${rt.baseUrl}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        ...(scopedProjectId ? { 'X-Bridge-Project-Id': scopedProjectId } : {}),
      },
    })

  beforeAll(async () => {
    process.env.PG_POOL_MAX = '1'
    pglite = new PGlite()
    await pglite.waitReady
    socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
    await socketServer.start()
    const port = socketServer.getServerConn().match(/:(\d+)$/)?.[1]
    if (!port) throw new Error('Failed to parse PGlite socket port')

    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-devops-targets-'))
    rt = await startContainerRuntime({
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
        STORAGE_DIR: tmpDir,
        AUTH_MODE: 'dev_header',
        BRIDGE_TOKEN,
        SESSION_SECRET: 'devops-targets-session-secret-1234567890',
        EXTERNAL_ENDPOINT_MASTER_KEY: MASTER_KEY_V1,
        BILLING_AUTHORITY_MODE: 'standalone',
        WORKSPACE_ACCESS: 'private',
    })

    const createProj = async (subject: string, title: string): Promise<string> => {
      const r = await customerJson('/api/container/v1/projects', subject, 'POST', { title })
      expect(r.status).toBe(201)
      return ((await r.json()) as { project: { id: string } }).project.id
    }
    projectA = await createProj('usr_alice', 'Alice DevOps App')
    projectA2 = await createProj('usr_alice', 'Alice Second App')
    projectB = await createProj('usr_bob', 'Bob Isolated App')
  })

  afterAll(async () => {
    await rt?.close({ preStopDelayMs: 0, maxDrainMs: 1000 })
    await socketServer?.stop()
    await pglite?.close()
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true })
  })

  it('creates all 3 target kinds, encrypts at rest, lists via alias + kind filter, and never leaks secrets', async () => {
    const gitRes = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets`, 'usr_alice', 'PUT', {
      id: 'git_primary',
      kind: 'git_repo',
      label: 'Primary Repo',
      config: { repoUrl: 'https://github.com/agentrouter-top/demo-shop.git', protectedBranches: ['release'], authKind: 'pat' },
      secret: { token: GIT_PAT, username: 'x-access-token' },
    })
    const gitRaw = await gitRes.text()
    expect(gitRes.status).toBe(200)
    expect(gitRes.headers.get('cache-control')).toBe('no-store')
    expect(gitRaw).not.toContain(GIT_PAT)
    expect(gitRaw).not.toContain('encrypted_secret_json')
    const gitBody = JSON.parse(gitRaw) as { created: boolean; target: { id: string; hasSecret: boolean; secretHint: string; config: { protectedBranches: string[] } } }
    expect(gitBody.created).toBe(true)
    expect(gitBody.target.hasSecret).toBe(true)
    expect(gitBody.target.secretHint).toBe('pat:***3210')
    expect(gitBody.target.config.protectedBranches).toEqual(['main', 'master', 'production', 'release'])

    const sshRes = await customerJson(`/api/projects/${projectA}/devops-targets`, 'usr_alice', 'PUT', {
      id: 'ssh_build',
      kind: 'ssh_host',
      label: 'Build Box',
      config: {
        host: 'build-01.example.com',
        port: 2222,
        user: 'builder',
        workspaceRoot: '/srv/workspaces/shop',
        pinnedFingerprints: ['SHA256:mockfingerprint1234'],
        policyMode: 'approval_gated',
        authKind: 'private_key',
      },
      secret: { privateKey: SSH_KEY },
    })
    const sshRaw = await sshRes.text()
    expect(sshRes.status).toBe(200)
    expect(sshRaw).not.toContain('MOCK_KEY_BODY_SECRET_LINE')
    expect((JSON.parse(sshRaw) as { target: { secretHint: string } }).target.secretHint).toMatch(/^ssh-key \(sha256:[a-f0-9]{8}\)$/)

    const deployRes = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets`, 'usr_alice', 'PUT', {
      id: 'deploy_preview',
      kind: 'agentdeploy_app',
      label: 'Preview Runtime',
      config: {
        providerBaseUrl: 'https://deploy.agentrouter.top/',
        appId: 'shop-preview',
        previewUrl: 'https://shop-preview.example.com',
        port: 8080,
        healthPath: '/api/health',
        environmentScope: 'preview',
      },
      secret: { apiKey: DEPLOY_KEY },
    })
    const deployRaw = await deployRes.text()
    expect(deployRes.status).toBe(200)
    expect(deployRaw).not.toContain(DEPLOY_KEY)
    expect((JSON.parse(deployRaw) as { target: { secretHint: string } }).target.secretHint).toBe('api-key:***7788')

    // Verify DB at-rest ciphertext & zero plaintext leakage
    const dbRows = await rt.store.pool.query(
      `SELECT id, config_json::text AS cfg, encrypted_secret_json, secret_hint FROM project_devops_targets WHERE project_id = $1`,
      [projectA],
    )
    expect(dbRows.rows).toHaveLength(3)
    for (const row of dbRows.rows) {
      const serialized = JSON.stringify(row)
      expect(serialized).not.toContain(GIT_PAT)
      expect(serialized).not.toContain('MOCK_KEY_BODY_SECRET_LINE')
      expect(serialized).not.toContain(DEPLOY_KEY)
      const env = JSON.parse(row.encrypted_secret_json) as { v: number; alg: string; kid: string }
      expect(env.v).toBe(1)
      expect(env.alg).toBe('aes-256-gcm')
      expect(env.kid).toMatch(/^k_[a-f0-9]{12}$/)
    }

    // List via V5 alias + ?kind= filter
    const listAll = await customerJson(`/api/projects/${projectA}/devops-targets`, 'usr_alice', 'GET')
    const listAllRaw = await listAll.text()
    expect(listAll.status).toBe(200)
    expect(listAllRaw).not.toContain(GIT_PAT)
    expect((JSON.parse(listAllRaw) as { targets: unknown[] }).targets).toHaveLength(3)

    const listSsh = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets?kind=ssh_host`, 'usr_alice', 'GET')
    expect(listSsh.status).toBe(200)
    expect(((await listSsh.json()) as { targets: Array<{ id: string }> }).targets.map((t) => t.id)).toEqual(['ssh_build'])
  })

  it('preserves secret when omitted on update, clears via clearSecret, and forbids kind mutation (409)', async () => {
    const upd = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets/git_primary`, 'usr_alice', 'PUT', {
      kind: 'git_repo',
      label: 'Primary Repo (Renamed)',
      config: { repoUrl: 'https://github.com/agentrouter-top/demo-shop.git', authKind: 'pat' },
    })
    expect(upd.status).toBe(200)
    const updBody = (await upd.json()) as { created: boolean; target: { label: string; hasSecret: boolean; secretHint: string } }
    expect(updBody.created).toBe(false)
    expect(updBody.target.label).toBe('Primary Repo (Renamed)')
    expect(updBody.target.hasSecret).toBe(true)
    expect(updBody.target.secretHint).toBe('pat:***3210')

    const kindSwap = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets/git_primary`, 'usr_alice', 'PUT', {
      kind: 'ssh_host',
      label: 'Kind Swap Attempt',
      config: { host: 'evil.example.com', user: 'root', workspaceRoot: '/tmp' },
    })
    expect(kindSwap.status).toBe(409)

    const cleared = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets/deploy_preview`, 'usr_alice', 'PUT', {
      kind: 'agentdeploy_app',
      label: 'Preview Runtime',
      config: { providerBaseUrl: 'https://deploy.agentrouter.top', appId: 'shop-preview' },
      clearSecret: true,
    })
    expect(cleared.status).toBe(200)
    const clearedBody = (await cleared.json()) as { target: { hasSecret: boolean; secretHint: string | null } }
    expect(clearedBody.target.hasSecret).toBe(false)
    expect(clearedBody.target.secretHint).toBeNull()
  })

  it('enforces cross-tenant 403 isolation and cross-project targetId conflict protection', async () => {
    expect((await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectA}/devops-targets`)).status).toBe(401)
    expect((await customerJson(`/api/container/v1/projects/${projectA}/devops-targets`, 'usr_bob', 'GET')).status).toBe(403)
    expect((await customerJson(`/api/container/v1/projects/${projectA}/devops-targets/git_primary`, 'usr_bob', 'DELETE')).status).toBe(403)

    const idConflict = await customerJson(`/api/container/v1/projects/${projectB}/devops-targets`, 'usr_bob', 'PUT', {
      id: 'git_primary',
      kind: 'git_repo',
      label: 'Hijack Attempt',
      config: { repoUrl: 'https://github.com/bob/repo.git' },
    })
    expect(idConflict.status).toBe(409)

    const itemNotFound = await customerJson(`/api/container/v1/projects/${projectB}/devops-targets/git_primary`, 'usr_bob', 'PUT', {
      kind: 'git_repo',
      label: 'Hijack Item Path',
      config: { repoUrl: 'https://github.com/bob/repo.git' },
    })
    expect(itemNotFound.status).toBe(404)
  })

  it('enforces Bridge auth + mandatory X-Bridge-Project-Id and resolves decrypted secret with no-store', async () => {
    expect((await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projectA}/devops-targets/git_primary/resolve`, { method: 'POST' })).status).toBe(401)
    expect((await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets`, 'GET')).status).toBe(403)
    expect((await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets/git_primary/resolve`, 'POST')).status).toBe(403)
    expect((await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets/git_primary/resolve`, 'POST', projectB)).status).toBe(403)

    const bridgeList = await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets`, 'GET', projectA)
    expect(bridgeList.status).toBe(200)
    expect(await bridgeList.text()).not.toContain(GIT_PAT)

    const resolved = await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets/git_primary/resolve`, 'POST', projectA)
    expect(resolved.status).toBe(200)
    expect(resolved.headers.get('cache-control')).toBe('no-store')
    expect((await resolved.json()) as { secret: unknown }).toMatchObject({
      target: { id: 'git_primary', kind: 'git_repo' },
      secret: { token: GIT_PAT, username: 'x-access-token' },
    })

    const resolvedCleared = await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets/deploy_preview/resolve`, 'POST', projectA)
    expect(resolvedCleared.status).toBe(200)
    expect(((await resolvedCleared.json()) as { secret: unknown }).secret).toBeNull()
  })

  it('rejects cross-project AND cross-tenant ciphertext swap via AAD binding (403)', async () => {
    const srcRow = await rt.store.pool.query<{ encrypted_secret_json: string }>(
      `SELECT encrypted_secret_json FROM project_devops_targets WHERE id = 'git_primary' AND project_id = $1`,
      [projectA],
    )
    await customerJson(`/api/container/v1/projects/${projectA2}/devops-targets`, 'usr_alice', 'PUT', {
      id: 'git_same_owner_swap',
      kind: 'git_repo',
      label: 'Swap Same Owner',
      config: { repoUrl: 'https://github.com/alice/other.git' },
    })
    await customerJson(`/api/container/v1/projects/${projectB}/devops-targets`, 'usr_bob', 'PUT', {
      id: 'git_cross_tenant_swap',
      kind: 'git_repo',
      label: 'Swap Cross Tenant',
      config: { repoUrl: 'https://github.com/bob/other.git' },
    })
    await rt.store.pool.query(
      `UPDATE project_devops_targets SET encrypted_secret_json = $1 WHERE id IN ('git_same_owner_swap', 'git_cross_tenant_swap')`,
      [srcRow.rows[0]!.encrypted_secret_json],
    )

    const sameOwnerSwap = await bridgeFetch(`/api/bridge/v1/projects/${projectA2}/devops-targets/git_same_owner_swap/resolve`, 'POST', projectA2)
    expect(sameOwnerSwap.status).toBe(403)
    expect(((await sameOwnerSwap.json()) as { error: { code: string } }).error.code).toBe('credential_aad_mismatch_or_corrupt')

    const crossTenantSwap = await bridgeFetch(`/api/bridge/v1/projects/${projectB}/devops-targets/git_cross_tenant_swap/resolve`, 'POST', projectB)
    expect(crossTenantSwap.status).toBe(403)
    expect(((await crossTenantSwap.json()) as { error: { code: string } }).error.code).toBe('credential_aad_mismatch_or_corrupt')
  })

  it('fails closed 503 in production when master key is unset and supports zero-downtime key rotation', async () => {
    const prodVault = new ExternalCredentialVault({ isProduction: true, masterKey: '', onWarn: () => {} })
    let caught: unknown
    try {
      await upsertProjectDevopsTarget(
        { pool: rt.store.pool, vault: prodVault },
        {
          projectId: projectA,
          ownerSubject: 'usr_alice',
          rawBody: {
            id: 'prod_fail_closed',
            kind: 'agentdeploy_app',
            label: 'Prod Fail Closed',
            config: { providerBaseUrl: 'https://deploy.example.com', appId: 'app-prod' },
            secret: { apiKey: 'adp_prod_secret_9999' },
          },
        },
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(HttpError)
    expect((caught as HttpError).status).toBe(503)
    expect((caught as HttpError).code).toBe('credential_vault_unconfigured')

    const rotatedVault = new ExternalCredentialVault({
      isProduction: true,
      masterKey: MASTER_KEY_V2,
      previousMasterKeys: MASTER_KEY_V1,
      onWarn: () => {},
    })
    const rotated = await resolveProjectDevopsTargetForBridge(
      { pool: rt.store.pool, vault: rotatedVault },
      { projectId: projectA, ownerSubject: 'usr_alice', targetId: 'git_primary' },
    )
    expect(rotated.secret).toEqual({ token: GIT_PAT, username: 'x-access-token' })
  })

  it('deletes targets cleanly and returns 404 on subsequent delete or resolve', async () => {
    const del = await customerJson(`/api/container/v1/projects/${projectA}/devops-targets/ssh_build`, 'usr_alice', 'DELETE')
    expect(del.status).toBe(200)
    expect(await del.json()).toEqual({ ok: true, deleted: true, targetId: 'ssh_build' })
    expect((await customerJson(`/api/container/v1/projects/${projectA}/devops-targets/ssh_build`, 'usr_alice', 'DELETE')).status).toBe(404)
    expect((await bridgeFetch(`/api/bridge/v1/projects/${projectA}/devops-targets/ssh_build/resolve`, 'POST', projectA)).status).toBe(404)
  })
})
