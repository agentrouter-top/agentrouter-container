// Contract & Red-Team Security Tests for PR B: Project-Scoped HMAC Lease Tokens
// (Eliminates global BRIDGE_TOKEN leak into project runners/MCP and untrusted X-Bridge-Project-Id trust).
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  deriveBridgeLeaseHmacKey,
  signBridgeProjectLeaseToken,
  signToken,
  verifyBridgeProjectLeaseToken,
  verifyToken,
} from '../server/domains/auth/token-crypto.ts'
import { startContainerRuntime } from '../server/index.ts'

const BRIDGE_TOKEN = 'ar_brg_global_daemon_secret_9876543210'
const OPERATOR_TOKEN = 'ar_op_control_plane_secret_9876543210'
const ADMIN_TOKEN = 'ar_adm_super_admin_secret_9876543210'
const SESSION_SECRET = 'bridge-scoped-lease-session-secret-0123456789abcdef'
const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

async function createTestRuntime() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-scoped-lease-'))

  const runtime = await startContainerRuntime({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    BRIDGE_TOKEN,
    OPERATOR_TOKEN,
    ADMIN_TOKEN,
    SESSION_SECRET,
    EXTERNAL_ENDPOINT_MASTER_KEY: MASTER_KEY,
    AUTH_MODE: 'dev_header',
    WORKSPACE_ACCESS: 'private',
    BILLING_AUTHORITY_MODE: 'standalone',
    STORE_PERSONAS_MODE: 'local',
    MODEL_GATEWAY_BASE_URL: 'https://model-gw.example.internal/v1',
    MODEL_GATEWAY_API_KEY: 'sk-shared-gateway-secret-12345',
    SSE_POLL_INTERVAL_MS: '60000',
  })

  return {
    runtime,
    baseUrl: runtime.baseUrl,
    close: async () => {
      await runtime.close({ preStopDelayMs: 0, maxDrainMs: 1000 })
      await socketServer.stop()
      await pglite.close()
      await rm(storageDir, { recursive: true, force: true })
    },
  }
}

async function createProject(baseUrl: string, subject: string, title: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
    method: 'POST',
    headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, workflowMode: 'direct' }),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { project: { id: string } }).project.id
}

async function claimProjectWithDaemon(
  baseUrl: string,
  projectId: string,
  options: { agentId?: string; workerId?: string; leaseTtlSeconds?: number } = {},
) {
  const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/claim`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      agentId: options.agentId ?? 'watch-worker-1',
      workerId: options.workerId ?? 'worker-1',
      leaseTtlSeconds: options.leaseTtlSeconds ?? 180,
    }),
  })
  expect(res.status).toBe(200)
  return (await res.json()) as {
    project: { id: string; subject: string }
    leaseTtlSeconds: number
    leaseExpiresAt: string
    leaseEpoch: number
    workerId: string
    leaseToken: string
    leaseTokenExpiresAt: string
  }
}

describe('P0 Project-Scoped HMAC Lease Tokens (Zero Global BRIDGE_TOKEN Leak)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it(
    'mints domain-separated HMAC leaseTokens on /claim & /heartbeat, allows own-project & own-tenant resources, and blocks cross-project, cross-tenant space, daemon, operator, customer, tampered, expired, and stale-epoch attacks',
    { timeout: 45_000 },
    async () => {
      const env = await createTestRuntime()
      cleanups.push(env.close)
      const { baseUrl } = env

      const custA = 'usr_tenant_alpha'
      const custB = 'usr_tenant_beta'
      const prjA = await createProject(baseUrl, custA, 'Alpha Project 1')
      const prjA2 = await createProject(baseUrl, custA, 'Alpha Project 2')
      const prjB = await createProject(baseUrl, custB, 'Beta Confidential Project')

      // Seed shared spaces: 1 studio file, 1 Tenant A private file, 1 Tenant B private file
      const studioUp = await fetch(`${baseUrl}/api/container/v1/spaces/studio/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('guides/studio-playbook.md'),
          'X-Space-Filename': encodeURIComponent('studio-playbook.md'),
        },
        body: Buffer.from('# Studio Shared Guide', 'utf8'),
      })
      expect(studioUp.status).toBe(201)
      const studioFileId = ((await studioUp.json()) as { file: { id: string } }).file.id

      const custAUp = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('alpha/secret-alpha.md'),
          'X-Space-Filename': encodeURIComponent('secret-alpha.md'),
        },
        body: Buffer.from('ALPHA_TENANT_PRIVATE_DATA', 'utf8'),
      })
      expect(custAUp.status).toBe(201)
      const custAFileId = ((await custAUp.json()) as { file: { id: string } }).file.id

      const custBUp = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custB,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('beta/secret-beta.md'),
          'X-Space-Filename': encodeURIComponent('secret-beta.md'),
        },
        body: Buffer.from('BETA_TENANT_TOP_SECRET_DATA', 'utf8'),
      })
      expect(custBUp.status).toBe(201)
      const custBFileId = ((await custBUp.json()) as { file: { id: string } }).file.id

      // Seed DevOps targets on both Project A and Project B
      const devopsAUp = await fetch(`${baseUrl}/api/container/v1/projects/${prjA}/devops-targets`, {
        method: 'PUT',
        headers: { 'X-Subject': custA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'git_alpha',
          kind: 'git_repo',
          label: 'Alpha Repo',
          config: { repoUrl: 'https://github.com/example/alpha.git', authKind: 'pat' },
          secret: { token: 'ghp_alpha_secret_token_1111' },
        }),
      })
      expect(devopsAUp.status).toBe(200)

      const devopsBUp = await fetch(`${baseUrl}/api/container/v1/projects/${prjB}/devops-targets`, {
        method: 'PUT',
        headers: { 'X-Subject': custB, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'git_beta',
          kind: 'git_repo',
          label: 'Beta Repo',
          config: { repoUrl: 'https://github.com/example/beta.git', authKind: 'pat' },
          secret: { token: 'ghp_beta_secret_token_9999' },
        }),
      })
      expect(devopsBUp.status).toBe(200)

      // -----------------------------------------------------------------------
      // 1. POST /claim mints HMAC-signed leaseToken; POST /heartbeat refreshes it
      // -----------------------------------------------------------------------
      const claimA = await claimProjectWithDaemon(baseUrl, prjA, {
        agentId: 'watch-alpha',
        workerId: 'worker-alpha',
        leaseTtlSeconds: 180,
      })
      expect(claimA.leaseToken).toBeTruthy()
      expect(claimA.leaseToken).not.toBe(BRIDGE_TOKEN)
      expect(claimA.leaseTokenExpiresAt).toBeTruthy()
      expect(claimA.leaseEpoch).toBe(1)

      // Cryptographic domain separation: valid under derived key, NEVER valid under raw sessionSecret
      const decodedClaim = verifyBridgeProjectLeaseToken(claimA.leaseToken, SESSION_SECRET)
      expect(decodedClaim).not.toBeNull()
      expect(decodedClaim!.typ).toBe('bridge_project_lease')
      expect(decodedClaim!.sub).toBe(prjA)
      expect(decodedClaim!.ownerSubject).toBe(custA)
      expect(decodedClaim!.leaseEpoch).toBe(1)
      expect(decodedClaim!.workerId).toBe('worker-alpha')
      expect(decodedClaim!.exp - decodedClaim!.iat).toBe(240) // max(180 + 60, 120)
      expect(verifyToken(claimA.leaseToken, SESSION_SECRET)).toBeNull()

      // Heartbeat refreshes leaseToken with updated TTL
      const hbRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentId: 'watch-alpha',
          workerId: 'worker-alpha',
          leaseEpoch: claimA.leaseEpoch,
          leaseTtlSeconds: 300,
        }),
      })
      expect(hbRes.status).toBe(200)
      const hbBody = (await hbRes.json()) as {
        leaseEpoch: number
        leaseToken: string
        leaseTokenExpiresAt: string
      }
      expect(hbBody.leaseToken).toBeTruthy()
      expect(hbBody.leaseTokenExpiresAt).toBeTruthy()
      const decodedHb = verifyBridgeProjectLeaseToken(hbBody.leaseToken, SESSION_SECRET)
      expect(decodedHb).not.toBeNull()
      expect(decodedHb!.sub).toBe(prjA)
      expect(decodedHb!.ownerSubject).toBe(custA)
      expect(decodedHb!.leaseEpoch).toBe(hbBody.leaseEpoch)
      expect(decodedHb!.exp - decodedHb!.iat).toBe(360) // max(300 + 60, 120)

      const tokenA = hbBody.leaseToken
      const authA = { Authorization: `Bearer ${tokenA}` }
      const authAJson = { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' }

      // -----------------------------------------------------------------------
      // 2. Project A's leaseToken CAN access all Project A & Tenant A resources
      // -----------------------------------------------------------------------
      expect((await fetch(`${baseUrl}/api/bridge/v1/catalog`, { headers: authA })).status).toBe(200)
      expect((await fetch(`${baseUrl}/api/bridge/v1/agent-profile`, { headers: authA })).status).toBe(200)
      expect((await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}`, { headers: authA })).status).toBe(200)

      // Events read & write
      const postEvtA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({
          payload: { kind: 'text', body: 'Hello from scoped lease token A', format: 'markdown' },
        }),
      })
      expect(postEvtA.status).toBe(201)
      expect((await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, { headers: authA })).status).toBe(200)

      // Files & Spaces
      const writeFileA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/space/files`, {
        method: 'PUT',
        headers: authAJson,
        body: JSON.stringify({ area: 'working', path: 'notes.md', content: '# Scoped note' }),
      })
      expect(writeFileA.status).toBe(201)
      const wroteFileAId = ((await writeFileA.json()) as { file: { id: string } }).file.id
      // Scoped lease token CAN promote own file to own shared_customer, NEVER to container-wide shared_studio!
      const promoteCustA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/spaces/promote`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({ fileId: wroteFileAId, scope: 'shared_customer' }),
      })
      expect(promoteCustA.status).toBe(201)
      const promoteStudioPoison = await fetch(
        `${baseUrl}/api/bridge/v1/projects/${prjA}/spaces/promote`,
        {
          method: 'POST',
          headers: authAJson,
          body: JSON.stringify({ fileId: wroteFileAId, scope: 'shared_studio' }),
        },
      )
      expect(promoteStudioPoison.status).toBe(403)
      expect(((await promoteStudioPoison.json()) as { error: { code: string } }).error.code).toBe(
        'bridge_daemon_token_required',
      )
      expect((await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/sandbox`, { headers: authA })).status).toBe(200)
      expect((await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/spaces`, { headers: authA })).status).toBe(200)
      expect((await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/handoff-context`, { headers: authA })).status).toBe(200)
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/handoff-summary`, {
            method: 'POST',
            headers: authAJson,
            body: JSON.stringify({ handoffSummary: 'Scoped handoff summary', handoffSummarySeq: 1 }),
          })
        ).status,
      ).toBe(200)

      // README write without X-Bridge-Project-Id header (cryptographically derived from token!)
      const readmeA = await fetch(`${baseUrl}/api/projects/${prjA}/readme`, {
        method: 'PUT',
        headers: authAJson,
        body: JSON.stringify({ markdown: '# Alpha README via scoped token' }),
      })
      expect(readmeA.status).toBe(200)

      // Project-scoped feedback
      const fbA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/feedback`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({
          source: 'agent_observed',
          category: 'ux_friction',
          severity: 'low',
          summary: 'Scoped feedback test',
        }),
      })
      expect(fbA.status).toBe(201)

      // Signals emit & list (NO X-Bridge-Project-Id header needed; cryptographically scoped to prjA!)
      const sigEmitA = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({
          topic: 'agent.feedback',
          severity: 'info',
          title: 'Scoped signal from A',
          summary: 'Emitted using scoped lease token',
        }),
      })
      expect(sigEmitA.status).toBe(201)
      const sigListA = await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: authA })
      expect(sigListA.status).toBe(200)

      // Mesh peers, deliveries & same-project send
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/mesh/peers?projectId=${prjA}`, { headers: authA })).status,
      ).toBe(200)
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/mesh/deliveries`, { headers: authA })).status,
      ).toBe(200)
      const meshSendA = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({
          fromUri: `agent://project/${prjA}/frontdesk`,
          toUri: `agent://project/${prjA}/worker`,
          topic: 'agent.mesh_message',
          title: 'Self handoff',
          summary: 'Internal scoped mesh send',
        }),
      })
      expect(meshSendA.status).toBe(201)

      // DevOps targets list & resolve (NO X-Bridge-Project-Id header required!)
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/devops-targets`, { headers: authA })).status,
      ).toBe(200)
      const resolveDevopsA = await fetch(
        `${baseUrl}/api/bridge/v1/projects/${prjA}/devops-targets/git_alpha/resolve`,
        { method: 'POST', headers: authAJson, body: '{}' },
      )
      expect(resolveDevopsA.status).toBe(200)
      const resolvedDevopsBody = (await resolveDevopsA.json()) as { secret: { token: string } }
      expect(resolvedDevopsBody.secret.token).toBe('ghp_alpha_secret_token_1111')

      // IM contacts & Web send
      const imContactA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/im/contacts`, {
        method: 'PUT',
        headers: authAJson,
        body: JSON.stringify({ contactUri: `human://web/${custA}`, alias: 'Alpha Owner' }),
      })
      expect(imContactA.status).toBe(201)
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/im/contacts`, { headers: authA })).status,
      ).toBe(200)
      const imSendA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/im/send`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({ toUri: `human://web/${custA}`, text: 'Scoped IM greeting' }),
      })
      expect(imSendA.status).toBe(200)

      // Personas list & upsert
      const personaUpsertA = await fetch(`${baseUrl}/api/bridge/v1/personas/upsert`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({
          projectId: prjA,
          mode: 'create',
          scope: 'project',
          slug: 'alpha-reviewer',
          displayName: 'Alpha Reviewer',
          bodyMd: '# Alpha Reviewer Persona',
        }),
      })
      expect(personaUpsertA.status).toBe(201)
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${prjA}`, { headers: authA })).status,
      ).toBe(200)

      // Pulses schedule & list
      const futureIso = new Date(Date.now() + 2 * 3_600_000).toISOString()
      const pulseCreateA = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/pulses`, {
        method: 'POST',
        headers: authAJson,
        body: JSON.stringify({
          fireAt: futureIso,
          timezone: 'UTC',
          note: 'Scoped pulse check-in',
          wakeupPolicy: 'when_idle',
        }),
      })
      expect(pulseCreateA.status).toBe(201)
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/pulses`, { headers: authA })).status,
      ).toBe(200)

      // Office-verify & Asset-lock reads
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/office-verify`, { headers: authA })).status,
      ).toBe(200)
      expect(
        (await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/asset-lock`, { headers: authA })).status,
      ).toBe(200)

      // Shared space downloads: studio shared + Tenant A's own shared_customer ALLOWED!
      const dlStudio = await fetch(`${baseUrl}/api/bridge/v1/spaces/files/${studioFileId}/content`, {
        headers: authA,
      })
      expect(dlStudio.status).toBe(200)
      expect(await dlStudio.text()).toBe('# Studio Shared Guide')

      const dlCustA = await fetch(`${baseUrl}/api/bridge/v1/spaces/files/${custAFileId}/content`, {
        headers: authA,
      })
      expect(dlCustA.status).toBe(200)
      expect(await dlCustA.text()).toBe('ALPHA_TENANT_PRIVATE_DATA')

      // -----------------------------------------------------------------------
      // 3. Red-Team: Project A's leaseToken REJECTED (403) on Project B & Project A2
      //    EVEN WHEN attacker spoofs `X-Bridge-Project-Id: prjB`!
      // -----------------------------------------------------------------------
      const spoofBHeaders = {
        Authorization: `Bearer ${tokenA}`,
        'X-Bridge-Project-Id': prjB,
        'Content-Type': 'application/json',
      }
      const crossProjectAttacks: Array<{ label: string; method: string; path: string; body?: unknown }> = [
        { label: 'get project B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}` },
        { label: 'read events B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/events` },
        {
          label: 'write event B',
          method: 'POST',
          path: `/api/bridge/v1/projects/${prjB}/events`,
          body: { payload: { kind: 'text', body: 'pwned' } },
        },
        { label: 'sandbox B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/sandbox` },
        { label: 'spaces B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/spaces` },
        {
          label: 'write file B',
          method: 'PUT',
          path: `/api/bridge/v1/projects/${prjB}/space/files`,
          body: { area: 'working', path: 'pwn.md', content: 'pwned' },
        },
        { label: 'devops list B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/devops-targets` },
        {
          label: 'devops resolve secret B',
          method: 'POST',
          path: `/api/bridge/v1/projects/${prjB}/devops-targets/git_beta/resolve`,
          body: {},
        },
        { label: 'signals query B', method: 'GET', path: `/api/bridge/v1/signals?projectId=${prjB}` },
        { label: 'signals spoof header B', method: 'GET', path: `/api/bridge/v1/signals` },
        {
          label: 'signals emit B',
          method: 'POST',
          path: `/api/bridge/v1/signals`,
          body: { projectId: prjB, topic: 'agent.feedback', title: 'x', summary: 'x' },
        },
        { label: 'project threads B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/threads` },
        { label: 'mesh peers B', method: 'GET', path: `/api/bridge/v1/mesh/peers?projectId=${prjB}` },
        { label: 'mesh deliveries B', method: 'GET', path: `/api/bridge/v1/mesh/deliveries?projectId=${prjB}` },
        {
          label: 'mesh send as B',
          method: 'POST',
          path: `/api/bridge/v1/mesh/send`,
          body: {
            fromUri: `agent://project/${prjB}/frontdesk`,
            toUri: `agent://project/${prjB}/worker`,
            topic: 'agent.mesh_message',
            title: 'spoof',
            summary: 'spoof',
          },
        },
        { label: 'IM contacts B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/im/contacts` },
        {
          label: 'IM send B',
          method: 'POST',
          path: `/api/bridge/v1/projects/${prjB}/im/send`,
          body: { toUri: `human://web/${custB}`, text: 'spoof' },
        },
        {
          label: 'IM friend request B',
          method: 'POST',
          path: `/api/bridge/v1/projects/${prjB}/im/friend-requests`,
          body: { contactCard: 'invalid' },
        },
        { label: 'pulses list B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/pulses` },
        {
          label: 'pulses create B',
          method: 'POST',
          path: `/api/bridge/v1/projects/${prjB}/pulses`,
          body: { fireAt: futureIso, timezone: 'UTC', note: 'spoof' },
        },
        { label: 'personas list B', method: 'GET', path: `/api/bridge/v1/personas?projectId=${prjB}` },
        {
          label: 'personas upsert B',
          method: 'POST',
          path: `/api/bridge/v1/personas/upsert`,
          body: {
            projectId: prjB,
            mode: 'create',
            scope: 'project',
            slug: 'evil-persona',
            displayName: 'Evil',
            bodyMd: '# Evil',
          },
        },
        { label: 'asset-lock B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/asset-lock` },
        { label: 'office-verify B', method: 'GET', path: `/api/bridge/v1/projects/${prjB}/office-verify` },
        {
          label: 'readme PUT B (alias)',
          method: 'PUT',
          path: `/api/projects/${prjB}/readme`,
          body: { markdown: '# Hacked B' },
        },
        {
          label: 'readme PUT B (canonical)',
          method: 'PUT',
          path: `/api/container/v1/projects/${prjB}/readme`,
          body: { markdown: '# Hacked B' },
        },
        {
          label: 'feedback B',
          method: 'POST',
          path: `/api/bridge/v1/projects/${prjB}/feedback`,
          body: { source: 'agent_observed', category: 'ux_friction', severity: 'low', summary: 'spoof' },
        },
        {
          label: 'external channel reply B',
          method: 'POST',
          path: `/api/bridge/v1/external-endpoints/ep_beta_01/reply`,
          body: { projectId: prjB, text: 'spoof wechat reply' },
        },
      ]

      for (const attack of crossProjectAttacks) {
        const res = await fetch(`${baseUrl}${attack.path}`, {
          method: attack.method,
          headers: spoofBHeaders,
          ...(attack.body !== undefined ? { body: JSON.stringify(attack.body) } : {}),
        })
        expect(res.status, `Expected 403 for spoofed attack "${attack.label}"`).toBe(403)
      }

      // Same-tenant cross-project isolation: Token A MUST also be rejected on Tenant A's OTHER project prjA2!
      const crossSameTenant = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA2}/events`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Bridge-Project-Id': prjA2 },
      })
      expect(crossSameTenant.status).toBe(403)

      // -----------------------------------------------------------------------
      // 4. Red-Team: Cross-Tenant shared_customer Space File Exfiltration -> 403!
      // -----------------------------------------------------------------------
      const exfilCustB = await fetch(`${baseUrl}/api/bridge/v1/spaces/files/${custBFileId}/content`, {
        headers: authA,
      })
      expect(exfilCustB.status).toBe(403)
      expect(await exfilCustB.text()).not.toContain('BETA_TENANT_TOP_SECRET_DATA')

      const exfilCustBSpoofed = await fetch(
        `${baseUrl}/api/bridge/v1/spaces/files/${custBFileId}/content`,
        { headers: { Authorization: `Bearer ${tokenA}`, 'X-Bridge-Project-Id': prjB } },
      )
      expect(exfilCustBSpoofed.status).toBe(403)

      // Daemon token still works cleanly on space file download (Watch daemon compatibility)
      const daemonReadB = await fetch(`${baseUrl}/api/bridge/v1/spaces/files/${custBFileId}/content`, {
        headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
      })
      expect(daemonReadB.status).toBe(200)
      expect(await daemonReadB.text()).toBe('BETA_TENANT_TOP_SECRET_DATA')

      // -----------------------------------------------------------------------
      // 5. Red-Team: Daemon-Only, Operator, Admin, & Customer Escalation -> 403/401
      // -----------------------------------------------------------------------
      const daemonOnlyEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/bridge/v1/projects' },
        { method: 'POST', path: `/api/bridge/v1/projects/${prjA}/claim`, body: { agentId: 'x' } },
        { method: 'POST', path: `/api/bridge/v1/projects/${prjA}/heartbeat`, body: { agentId: 'x' } },
        { method: 'POST', path: `/api/bridge/v1/projects/${prjA}/release`, body: { agentId: 'x' } },
        { method: 'POST', path: '/api/bridge/v1/workers/heartbeat', body: { workerId: 'x' } },
        { method: 'POST', path: '/api/bridge/v1/executors/heartbeat', body: { executorId: 'x' } },
        { method: 'GET', path: '/api/bridge/v1/workers' },
        { method: 'GET', path: '/api/bridge/v1/telemetry' },
        { method: 'GET', path: '/api/bridge/v1/telemetry/traffic' },
        { method: 'POST', path: '/api/bridge/v1/feedback', body: { category: 'ux', summary: 'x' } },
        { method: 'GET', path: '/api/feedback' },
        { method: 'GET', path: '/api/container/v1/operator/feedback' },
        { method: 'GET', path: '/api/container/v1/telemetry/summary' },
        { method: 'POST', path: '/api/container/v1/model-tokens', body: {} },
        { method: 'DELETE', path: `/api/container/v1/spaces/studio/files/${studioFileId}` },
      ]

      for (const ep of daemonOnlyEndpoints) {
        const res = await fetch(`${baseUrl}${ep.path}`, {
          method: ep.method,
          headers: authAJson,
          ...(ep.body !== undefined ? { body: JSON.stringify(ep.body) } : {}),
        })
        expect(res.status, `Expected 403 on daemon-only ${ep.method} ${ep.path}`).toBe(403)
        const json = (await res.json()) as { error?: { code?: string } }
        expect(json.error?.code).toBe('bridge_daemon_token_required')
      }

      // Operator Control Plane & Releases & Threads -> 403 operator_forbidden
      const opAttempts: Array<{ path: string; headers: Record<string, string> }> = [
        { path: '/api/operator/v1/overview', headers: authA },
        { path: '/api/operator/v1/overview', headers: { 'X-Operator-Token': tokenA } },
        { path: '/api/operator/v1/overview', headers: { 'X-Admin-Token': tokenA } },
        { path: '/api/bridge/v1/releases', headers: authA },
        { path: '/api/container/v1/threads', headers: authA },
      ]
      for (const opAttempt of opAttempts) {
        const res = await fetch(`${baseUrl}${opAttempt.path}`, { headers: opAttempt.headers })
        expect(res.status, `Expected 403 operator_forbidden on ${opAttempt.path}`).toBe(403)
        const json = (await res.json()) as { error?: { code?: string } }
        expect(json.error?.code).toBe('operator_forbidden')
      }

      // Customer routes MUST reject leaseToken (NEVER accepted as ar_session or Bearer customer identity!)
      const custBearerProjects = await fetch(`${baseUrl}/api/container/v1/projects`, {
        headers: authA,
      })
      expect(custBearerProjects.status).toBe(401)

      const custCookieProjects = await fetch(`${baseUrl}/api/container/v1/projects`, {
        headers: { Cookie: `ar_session=${encodeURIComponent(tokenA)}` },
      })
      expect(custCookieProjects.status).toBe(401)

      const custImContacts = await fetch(`${baseUrl}/api/container/v1/im/contacts`, {
        headers: authA,
      })
      expect(custImContacts.status).toBe(401)

      const custWechatQr = await fetch(`${baseUrl}/api/container/v1/external-endpoints/wechat/qr-start`, {
        method: 'POST',
        headers: authAJson,
        body: '{}',
      })
      expect(custWechatQr.status).toBe(401)

      const custPersonalSpaceRead = await fetch(`${baseUrl}/api/personal-space/files`, {
        headers: authA,
      })
      expect(custPersonalSpaceRead.status).toBe(401)

      const custPersonalSpaceWrite = await fetch(`${baseUrl}/api/personal-space/preferences`, {
        method: 'PUT',
        headers: authAJson,
        body: JSON.stringify({ content: 'overwrite attempt' }),
      })
      expect(custPersonalSpaceWrite.status).toBe(403)

      // -----------------------------------------------------------------------
      // 6. Tampered, Wrong-Key, Expired, & Stale leaseEpoch Tokens -> 401 / 409
      // -----------------------------------------------------------------------
      // 6a. Tampered payload (forge sub -> prjB keeping original sig)
      const [origEncoded, origSig] = tokenA.split('.')
      const tamperedPayload = {
        ...JSON.parse(Buffer.from(origEncoded!, 'base64url').toString('utf8')),
        sub: prjB,
      }
      const forgedToken = `${Buffer.from(JSON.stringify(tamperedPayload), 'utf8').toString('base64url')}.${origSig}`
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/projects/${prjB}/events`, {
            headers: { Authorization: `Bearer ${forgedToken}` },
          })
        ).status,
      ).toBe(401)

      // 6b. Customer ar_session token cannot authenticate as Bridge token
      const custSessionTok = signToken(
        {
          sub: custA,
          name: 'Alpha',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        SESSION_SECRET,
      )
      // Verify the session token IS genuinely accepted by customer routes, yet REJECTED on bridge routes!
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            headers: { Authorization: `Bearer ${custSessionTok}` },
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, {
            headers: { Authorization: `Bearer ${custSessionTok}` },
          })
        ).status,
      ).toBe(401)

      // 6c. Token signed directly with raw SESSION_SECRET (skipping domain derivation) -> 401
      const wrongDomainTok = signToken(
        {
          typ: 'bridge_project_lease',
          sub: prjA,
          ownerSubject: custA,
          leaseEpoch: 1,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        SESSION_SECRET,
      )
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, {
            headers: { Authorization: `Bearer ${wrongDomainTok}` },
          })
        ).status,
      ).toBe(401)

      // Sanity: confirm derived key is distinct from SESSION_SECRET
      expect(deriveBridgeLeaseHmacKey(SESSION_SECRET)).not.toBe(SESSION_SECRET)

      // 6d. Expired leaseToken -> 401
      const expiredToken = signBridgeProjectLeaseToken(
        {
          projectId: prjA,
          ownerSubject: custA,
          leaseEpoch: 1,
          ttlSec: 10,
          nowSec: Math.floor(Date.now() / 1000) - 120,
        },
        SESSION_SECRET,
      ).token
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, {
            headers: { Authorization: `Bearer ${expiredToken}` },
          })
        ).status,
      ).toBe(401)

      // 6e. Stale leaseEpoch fencing: release & re-claim prjA -> epoch bumps 1 -> 2!
      const relRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/release`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentId: 'watch-alpha',
          workerId: 'worker-alpha',
          leaseEpoch: 1,
          clearAffinity: true,
          silent: true,
        }),
      })
      expect(relRes.status).toBe(200)

      const claimA2 = await claimProjectWithDaemon(baseUrl, prjA, {
        agentId: 'watch-beta',
        workerId: 'worker-beta',
        leaseTtlSeconds: 180,
      })
      expect(claimA2.leaseEpoch).toBeGreaterThan(claimA.leaseEpoch)

      // Old epoch-1 token MUST get 409 stale_lease_epoch EVEN IF attacker spoofs X-Lease-Epoch: 999!
      const staleHeaders = {
        Authorization: `Bearer ${tokenA}`,
        'X-Lease-Epoch': '999',
        'Content-Type': 'application/json',
      }
      const staleEvent = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({ payload: { kind: 'text', body: 'zombie write' } }),
      })
      expect(staleEvent.status).toBe(409)
      expect(((await staleEvent.json()) as { error: { code: string } }).error.code).toBe(
        'stale_lease_epoch',
      )

      const staleHandoff = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/handoff-summary`, {
        method: 'POST',
        headers: staleHeaders,
        body: JSON.stringify({ handoffSummary: 'zombie summary', handoffSummarySeq: 2 }),
      })
      expect(staleHandoff.status).toBe(409)

      const staleFile = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/space/files`, {
        method: 'PUT',
        headers: staleHeaders,
        body: JSON.stringify({ area: 'working', path: 'zombie.md', content: 'zombie' }),
      })
      expect(staleFile.status).toBe(409)

      const staleDevops = await fetch(
        `${baseUrl}/api/bridge/v1/projects/${prjA}/devops-targets/git_alpha/resolve`,
        { method: 'POST', headers: staleHeaders, body: '{}' },
      )
      expect(staleDevops.status).toBe(409)

      // Fresh epoch-2 token succeeds cleanly!
      const freshEvent = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/events`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${claimA2.leaseToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ payload: { kind: 'text', body: 'fresh epoch 2 write' } }),
      })
      expect(freshEvent.status).toBe(201)
    },
  )
})
