import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient, BridgeHttpError } from '@agentrouter-top/agent-bridge'
import { ContainerDefinitionSchema } from '@agentrouter-top/container-protocol'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool, withTransaction } from '../server/db.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { startContainerRuntime } from '../server/index.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  // When TEST_DATABASE_URL is provided (e.g. real PostgreSQL container in CI / modpc-lan),
  // use it directly and truncate tables cleanly between test runs.
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return {
      databaseUrl: externalUrl,
      close: async () => {},
    }
  }

  // Default fast local test DB: real Postgres wire-protocol server via pglite-socket.
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) {
    throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  }
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

interface SpawnedMcpClient {
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  callTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>
  close: () => Promise<void>
}

function spawnRealBridgeMcp(options: {
  baseUrl: string
  bridgeToken: string
  agentId: string
  workDir: string
}): SpawnedMcpClient {
  const cliPath = path.resolve(import.meta.dirname, '../../../packages/agent-bridge/src/cli.ts')
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [cliPath], {
    env: {
      ...process.env,
      AR_BRIDGE_URL: options.baseUrl,
      AR_BRIDGE_TOKEN: options.bridgeToken,
      AR_AGENT_ID: options.agentId,
      AR_WORK_DIR: options.workDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let nextId = 1
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
  let stdoutBuf = ''
  let stderrLog = ''

  child.stderr.on('data', (chunk: Buffer) => {
    stderrLog += chunk.toString('utf8')
  })

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8')
    const lines = stdoutBuf.split('\n')
    stdoutBuf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!
        pending.delete(msg.id)
        entry.resolve(msg)
      }
    }
  })

  child.on('exit', (code) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`MCP process exited early (code=${code}): ${stderrLog}`))
    }
    pending.clear()
  })

  const request = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await request('tools/call', { name, arguments: args })
    if (res.error) {
      throw new Error(`RPC error (${name}): ${JSON.stringify(res.error)}`)
    }
    const result = res.result as {
      isError?: boolean
      structuredContent?: Record<string, unknown>
      content?: Array<{ text: string }>
    }
    if (result.isError) {
      throw new Error(`Tool ${name} failed: ${result.content?.[0]?.text ?? 'unknown'}`)
    }
    return (
      result.structuredContent ??
      (JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>)
    )
  }

  const close = async () => {
    if (!child.killed && child.exitCode === null) {
      child.stdin.end()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGTERM')
          resolve()
        }, 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  return { request, callTool, close }
}

describe('container-runtime persistent PostgreSQL + real Agent Bridge MCP E2E', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'runs full Customer <-> real spawned MCP bridge closed loop with atomic PG escrow, persistence across restart, and real disk purge',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-runtime-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const agentWorkDir = await mkdtemp(path.join(os.tmpdir(), 'ar-runtime-mcp-work-'))
      cleanups.push(() => rm(agentWorkDir, { recursive: true, force: true }))

      const env: Record<string, string> = {
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_pg_e2e_secret',
        ADMIN_TOKEN: 'ar_adm_pg_e2e_secret',
        AUTH_MODE: 'dev_header',
        SESSION_SECRET: 'test-session-secret-0123456789',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '200',
      }

      const runtime1 = await startContainerRuntime(env)
      let runtime1Closed = false
      cleanups.push(async () => {
        if (!runtime1Closed) await runtime1.close()
      })
      const baseUrl = runtime1.baseUrl

      // 1. Health check & static UI + declarative definition check
      const healthRes = await fetch(`${baseUrl}/api/health`)
      expect(healthRes.status).toBe(200)
      const health = (await healthRes.json()) as { ok: boolean; recipe: string }
      expect(health.ok).toBe(true)
      expect(health.recipe).toBe('bid-delivery-v1')

      const htmlRes = await fetch(`${baseUrl}/`)
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toMatch(/\/app(?:\.bundle)?\.js/)

      // 2. Signed cookie session sign-in (dev_header pilot flow)
      const signInRes = await fetch(`${baseUrl}/api/container/v1/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: 'pilot_user_01', name: 'Pilot Customer' }),
      })
      expect(signInRes.status).toBe(200)
      const setCookie = signInRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('ar_session=')
      const sessionCookie = setCookie.split(';')[0]!

      const meRes = await fetch(`${baseUrl}/api/container/v1/me`, {
        headers: { Cookie: sessionCookie },
      })
      const me = (await meRes.json()) as { authenticated: boolean; subject: string }
      expect(me.authenticated).toBe(true)
      expect(me.subject).toBe('pilot_user_01')

      const customerHeaders = (extra: Record<string, string> = {}) => ({
        Cookie: sessionCookie,
        ...extra,
      })

      // 3. Admin grants pilot credits (rejects unauthorized first, succeeds with ADMIN_TOKEN)
      const unauthGrant = await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: 'pilot_user_01', amountCredits: 50_000 }),
      })
      expect(unauthGrant.status).toBe(401)

      const grantRes = await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ar_adm_pg_e2e_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          subject: 'pilot_user_01',
          amountCredits: 50_000,
          reason: 'Pilot customer grant ¥500',
          idempotencyKey: 'grant_pilot_001',
        }),
      })
      expect(grantRes.status).toBe(201)
      const grantData = (await grantRes.json()) as { account: { balanceCredits: number } }
      expect(grantData.account.balanceCredits).toBe(50_000)

      // 4. Create Vault profile + 1 initial item
      const vpRes = await fetch(`${baseUrl}/api/container/v1/vault/profiles`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          profileType: 'company_profile',
          name: 'Pilot Enterprise Vault',
          metadata: { orgCode: 'ORG-001' },
        }),
      })
      expect(vpRes.status).toBe(201)
      const { profile: vaultProfile } = (await vpRes.json()) as { profile: { id: string } }

      const viRes = await fetch(`${baseUrl}/api/container/v1/vault/profiles/${vaultProfile.id}/items`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          category: 'qualification',
          title: 'ISO 9001 Certificate',
          content: { certNo: 'ISO-2026-001' },
          tags: ['iso'],
        }),
      })
      expect(viRes.status).toBe(201)

      // 5. Create project + upload real input file
      const createProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          title: 'Persistent E2E Delivery Project',
          mountedVaultProfileId: vaultProfile.id,
          intakeData: { project_code: 'PRJ-2026-99' },
        }),
      })
      expect(createProjRes.status).toBe(201)
      const { project } = (await createProjRes.json()) as { project: { id: string } }

      const inputText = 'Source specification document for real PostgreSQL + MCP E2E verification.\n'
      const inputSha = createHash('sha256').update(inputText, 'utf8').digest('hex')
      const uploadRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: customerHeaders({
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('docs/spec.txt'),
          'X-Sandbox-Filename': encodeURIComponent('spec.txt'),
          'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
          'X-Sandbox-Sha256': inputSha,
        }),
        body: Buffer.from(inputText, 'utf8'),
      })
      expect(uploadRes.status).toBe(201)
      const { file: uploadedInput } = (await uploadRes.json()) as {
        file: { id: string; sha256: string }
      }
      expect(uploadedInput.sha256).toBe(inputSha)

      // 6. Spawn REAL packages/agent-bridge/src/cli.ts MCP stdio server!
      const mcp = spawnRealBridgeMcp({
        baseUrl,
        bridgeToken: 'ar_brg_pg_e2e_secret',
        agentId: 'real-mcp-agent-01',
        workDir: agentWorkDir,
      })
      cleanups.push(() => mcp.close())

      const initRpc = await mcp.request('initialize', { protocolVersion: '2025-03-26' })
      expect((initRpc.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        'agentrouter-container-bridge',
      )

      const claimed = await mcp.callTool('container_claim_project', {
        projectId: project.id,
        leaseTtlSeconds: 180,
      })
      expect((claimed.project as { claimedBy: string; status: string }).claimedBy).toBe('real-mcp-agent-01')

      // 7. MCP syncs sandbox to local disk & verifies SHA-256
      const synced = await mcp.callTool('container_sync_sandbox', { projectId: project.id })
      expect((synced.downloaded as unknown[]).length).toBe(1)
      expect(synced.vaultItemsCount).toBe(1)
      const syncedFile = (synced.downloaded as Array<{ localPath: string; sha256: string }>)[0]!
      expect(syncedFile.sha256).toBe(inputSha)
      expect(await readFile(syncedFile.localPath, 'utf8')).toBe(inputText)

      // 8. MCP posts analysis_report, clarification_form, approval_gate
      await mcp.callTool('container_post_card', {
        projectId: project.id,
        cardId: 'crd_analysis_pg',
        card: {
          type: 'analysis_report',
          title: 'Initial Diagnostic Report',
          summary: 'All required input specifications verified.',
          severity: 'info',
          metrics: [{ label: 'Coverage', value: 100, unit: '%', status: 'good' }],
          sections: [{ id: 'sec1', heading: 'Summary', bullets: ['Input SHA-256 verified'] }],
        },
      })

      const clarPosted = await mcp.callTool('container_post_card', {
        projectId: project.id,
        cardId: 'crd_clarify_pg',
        card: {
          type: 'clarification_form',
          title: 'Confirm Delivery Parameters',
          fields: [
            { id: 'priority', label: 'Priority', type: 'text', required: true },
          ],
        },
      })
      const clarSeq = (clarPosted.event as { seq: number }).seq

      // Customer submits clarification while MCP waits over real SSE!
      const waitReplyPromise = mcp.callTool('container_wait_reply', {
        projectId: project.id,
        afterSeq: clarSeq,
        cardId: 'crd_clarify_pg',
        timeoutMs: 8_000,
      })
      await new Promise((r) => setTimeout(r, 80))

      const clarResp = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_clarify_pg/respond`,
        {
          method: 'POST',
          headers: customerHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'submit', values: { priority: 'high' } }),
        },
      )
      expect(clarResp.status).toBe(200)

      const waitReply = await waitReplyPromise
      expect(waitReply.timedOut).toBe(false)
      expect((waitReply.matched as { payload: { values: { priority: string } } }).payload.values).toEqual({
        priority: 'high',
      })

      // 9. Post approval_gate & customer approves -> real PG atomic credit hold!
      await mcp.callTool('container_post_card', {
        projectId: project.id,
        cardId: 'crd_approve_pg',
        card: {
          type: 'approval_gate',
          title: 'Approve Scope & Escrow Credits',
          summary: 'Hold 29,900 credits until deliverable publication.',
          scopeItems: [{ label: 'Complete deliverable package' }],
          quote: {
            credits: 29_900,
            breakdown: [{ label: 'Delivery package', credits: 29_900 }],
          },
          requireCreditHold: true,
        },
      })

      const approveRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_approve_pg/respond`,
        {
          method: 'POST',
          headers: customerHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'approve', idempotencyKey: 'appr_pg_1' }),
        },
      )
      expect(approveRes.status).toBe(200)
      const approveBody = (await approveRes.json()) as {
        creditHold: { id: string; status: string; amountCredits: number }
      }
      expect(approveBody.creditHold.status).toBe('held')
      expect(approveBody.creditHold.amountCredits).toBe(29_900)

      // 10. MCP creates local deliverable file, uploads & publishes deliverable_bundle -> atomic settle!
      const deliverablePath = path.join(synced.sandboxDir as string, 'deliverables', 'final-package.md')
      const deliverableContent = '# Final Package v1.0\n\nVerified end-to-end deliverable.\n'
      const deliverableSha = createHash('sha256').update(deliverableContent, 'utf8').digest('hex')
      await writeFile(deliverablePath, deliverableContent, 'utf8')

      const publishRes = await mcp.callTool('container_publish_deliverables', {
        projectId: project.id,
        version: 'v1.0',
        title: 'Final Package v1.0',
        summary: 'Deliverable ready for customer download.',
        files: [{ localPath: deliverablePath, role: 'primary', description: 'Main document' }],
        matrix: {
          title: 'Verification Matrix',
          columns: [
            { key: 'item', label: 'Item' },
            { key: 'status', label: 'Status' },
          ],
          rows: [{ item: 'Specification Check', status: 'Passed' }],
        },
        settleHoldId: approveBody.creditHold.id,
        idempotencyKey: 'pub_pg_v1',
      })
      expect((publishRes.settledHold as { status: string }).status).toBe('settled')
      const deliverableFileId = (publishRes.deliverables as Array<{ fileId: string }>)[0]!.fileId

      // 11. MCP proposes Vault item -> customer commits to Vault
      const propRes = await mcp.callTool('container_propose_vault', {
        projectId: project.id,
        title: 'Save Extracted Reference Asset',
        summary: 'Store verified template for future projects.',
        items: [
          {
            proposalItemId: 'prop_item_1',
            category: 'case_study',
            title: 'Verified Delivery Reference',
            content: { version: 'v1.0', verified: true },
            tags: ['reference'],
          },
        ],
      })
      const vaultCardId = (propRes.event as { payload: { cardId: string } }).payload.cardId

      const commitRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${vaultCardId}/respond`,
        {
          method: 'POST',
          headers: customerHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'commit_vault', approvedItemIds: ['prop_item_1'] }),
        },
      )
      expect(commitRes.status).toBe(200)

      // 12. Restart server & verify full PostgreSQL + disk persistence!
      await mcp.close()
      await runtime1.close()
      runtime1Closed = true

      const runtime2 = await startContainerRuntime(env)
      cleanups.push(() => runtime2.close())
      const baseUrl2 = runtime2.baseUrl

      // Credits survived restart
      const creditsRes = await fetch(`${baseUrl2}/api/container/v1/credits`, {
        headers: customerHeaders(),
      })
      expect(creditsRes.status).toBe(200)
      const creditsData = (await creditsRes.json()) as {
        account: { balanceCredits: number; heldCredits: number }
        ledger: Array<{ type: string }>
      }
      expect(creditsData.account.balanceCredits).toBe(20_100)
      expect(creditsData.account.heldCredits).toBe(0)
      expect(creditsData.ledger.map((l) => l.type)).toEqual(['grant', 'hold', 'settle'])

      // Vault items survived restart (initial + committed = 2)
      const vaultAfter = (await (
        await fetch(`${baseUrl2}/api/container/v1/vault/profiles/${vaultProfile.id}`, {
          headers: customerHeaders(),
        })
      ).json()) as { items: Array<{ title: string }> }
      expect(vaultAfter.items).toHaveLength(2)

      // Deliverable download survived restart with exact SHA-256
      const dlRes = await fetch(
        `${baseUrl2}/api/container/v1/projects/${project.id}/files/${deliverableFileId}/download`,
        { headers: customerHeaders() },
      )
      expect(dlRes.status).toBe(200)
      expect(dlRes.headers.get('x-content-sha256')).toBe(deliverableSha)
      expect(await dlRes.text()).toBe(deliverableContent)

      // 13. Verify real project purge (deletes disk files, redacts payloads, releases active credit hold, emits project.purged)
      const p2Res = await fetch(`${baseUrl2}/api/container/v1/projects`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ title: 'Project To Purge', intakeData: { secret: 'sensitive-data' } }),
      })
      const { project: proj2 } = (await p2Res.json()) as { project: { id: string } }

      await fetch(`${baseUrl2}/api/container/v1/projects/${proj2.id}/files`, {
        method: 'POST',
        headers: customerHeaders({
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': 'secret/plan.txt',
          'X-Sandbox-Filename': 'plan.txt',
        }),
        body: 'confidential file bytes',
      })

      const bridgeClient2 = new AgentBridgeClient({
        baseUrl: baseUrl2,
        token: 'ar_brg_pg_e2e_secret',
        agentId: 'cleanup-check-agent',
      })
      await bridgeClient2.postEvent(proj2.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_purge_gate',
          card: {
            type: 'approval_gate',
            title: 'Hold Credits Before Purge',
            summary: 'Hold 5,000 credits.',
            scopeItems: [{ label: 'Scoped work', included: true }],
            quote: { credits: 5_000, currency: 'CNY', creditsPerYuan: 100, breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Cancel',
          },
        },
      })
      const holdRes2 = await fetch(
        `${baseUrl2}/api/container/v1/projects/${proj2.id}/cards/crd_purge_gate/respond`,
        {
          method: 'POST',
          headers: customerHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'approve' }),
        },
      )
      expect(holdRes2.status).toBe(200)

      // Verify project directory exists on disk before purge
      const proj2DiskDir = runtime2.store.storage.getProjectRootDir('pilot_user_01', proj2.id)
      await expect(access(proj2DiskDir)).resolves.toBeUndefined()

      // Execute purge!
      const purgeRes = await fetch(`${baseUrl2}/api/container/v1/projects/${proj2.id}/purge`, {
        method: 'DELETE',
        headers: customerHeaders(),
      })
      expect(purgeRes.status).toBe(200)
      const purgeBody = (await purgeRes.json()) as {
        purged: boolean
        releasedHold: { status: string; amountCredits: number }
        event: { payload: { kind: string; stageId: string } }
      }
      expect(purgeBody.purged).toBe(true)
      expect(purgeBody.releasedHold.status).toBe('released')
      expect(purgeBody.releasedHold.amountCredits).toBe(5_000)
      expect(purgeBody.event.payload.stageId).toBe('project.purged')

      // Disk directory must be completely gone!
      await expect(access(proj2DiskDir)).rejects.toThrow()

      // Credits restored to 20,100 with 0 held
      const creditsAfterPurge = (await (
        await fetch(`${baseUrl2}/api/container/v1/credits`, { headers: customerHeaders() })
      ).json()) as { account: { balanceCredits: number; heldCredits: number } }
      expect(creditsAfterPurge.account.balanceCredits).toBe(20_100)
      expect(creditsAfterPurge.account.heldCredits).toBe(0)

      // Bridge getEvents still parses cleanly via Zod and contains redacted prior events + project.purged
      const purgedEvents = await bridgeClient2.getEvents(proj2.id, { afterSeq: 0 })
      expect(purgedEvents.events.some((e) => e.payload.kind === 'milestone' && e.payload.stageId === 'project.purged')).toBe(
        true,
      )
      expect(JSON.stringify(purgedEvents.events)).not.toContain('Hold Credits Before Purge')
    },
  )

  it(
    'enforces OIDC JWT verification, tenant isolation, insufficient credits 402, and arbitrary custom CONTAINER_DEFINITION_JSON',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-runtime-oidc-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const customRecipe = ContainerDefinitionSchema.parse({
        id: 'legal-review-v1',
        version: '1.0.0',
        name: 'Contract Review Container',
        description: 'Completely non-bidding declarative container.',
        branding: { title: 'Contract Review', locale: 'en-US' },
        primitives: [
          { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
          { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
          { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
          { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
        ],
        intake: {
          fields: [{ id: 'jurisdiction', label: 'Jurisdiction', type: 'text', required: false }],
        },
        stages: [{ id: 'review', label: 'Review' }],
      })

      // Generate ephemeral RS256 keypair for real JOSE JWT verification
      const { publicKey, privateKey } = await generateKeyPair('RS256')
      const jwk = await exportJWK(publicKey)
      jwk.kid = 'test-key-1'
      jwk.alg = 'RS256'
      jwk.use = 'sig'
      const localJwks = createLocalJWKSet({ keys: [jwk] })

      const config = loadRuntimeConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_oidc_test',
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://auth.agentusers.test',
        OIDC_AUDIENCE: 'container-runtime',
        CONTAINER_DEFINITION_JSON: JSON.stringify(customRecipe),
      })

      const pool = createDatabasePool(config.databaseUrl)
      const storage = new SandboxStorage(config.storageDir)
      await storage.ensureWritable()
      await bootstrapSchema(pool)
      const store = new ContainerStore({ pool, storage, container: config.container })
      await store.syncContainerConfig()

      const auth = new AuthService({
        authMode: config.authMode,
        bridgeToken: config.bridgeToken,
        sessionSecret: config.sessionSecret,
        cookieSecure: false,
        oidc: config.oidc,
        customJwks: localJwks,
      })

      const runtimeServer = createContainerRuntimeServer({ config, store, auth })
      const baseUrl = await runtimeServer.start()
      cleanups.push(async () => {
        await runtimeServer.stop()
        await pool.end()
      })

      // Unsigned X-Subject header MUST be rejected in AUTH_MODE=oidc
      const spoofRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        headers: { 'X-Subject': 'spoofed_user' },
      })
      expect(spoofRes.status).toBe(401)

      // Sign valid OIDC JWTs for tenant_alice and tenant_bob
      const signUserJwt = (sub: string) =>
        new SignJWT({ name: sub })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
          .setIssuer('https://auth.agentusers.test')
          .setAudience('container-runtime')
          .setSubject(sub)
          .setIssuedAt()
          .setExpirationTime('10m')
          .sign(privateKey)

      const aliceJwt = await signUserJwt('oidc_alice')
      const bobJwt = await signUserJwt('oidc_bob')

      // Definition loads custom non-bidding recipe
      const defRes = await fetch(`${baseUrl}/api/container/v1/definition`)
      const defBody = (await defRes.json()) as { container: { id: string } }
      expect(defBody.container.id).toBe('legal-review-v1')

      // Alice creates project with valid OIDC JWT
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'NDA Review', intakeData: { jurisdiction: 'SG' } }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // Bob cannot read Alice's project -> 403
      const bobRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}`, {
        headers: { Authorization: `Bearer ${bobJwt}` },
      })
      expect(bobRes.status).toBe(403)

      // Wrong bridge token -> 401
      const badBridge = new AgentBridgeClient({
        baseUrl,
        token: 'wrong_bridge_token',
        agentId: 'bad-agent',
      })
      await expect(badBridge.listProjects()).rejects.toBeInstanceOf(BridgeHttpError)

      // Insufficient credits on approval_gate -> 402
      const goodBridge = new AgentBridgeClient({
        baseUrl,
        token: 'ar_brg_oidc_test',
        agentId: 'legal-agent',
      })
      await goodBridge.postEvent(project.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_fee_gate',
          card: {
            type: 'approval_gate',
            title: 'Approve Review Fee',
            summary: 'Requires 10,000 credits.',
            scopeItems: [{ label: 'Full legal redline', included: true }],
            quote: { credits: 10_000, currency: 'CNY', creditsPerYuan: 100, breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Reject',
          },
        },
      })

      const brokeRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_fee_gate/respond`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${aliceJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'approve' }),
        },
      )
      expect(brokeRes.status).toBe(402)

      // Regular OIDC customer MUST NOT be able to self-mint credits via /credits/topup
      const oidcTopupRes = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amountCredits: 99_999,
          idempotencyKey: 'oidc_self_mint_attempt',
        }),
      })
      expect([401, 403]).toContain(oidcTopupRes.status)
    },
  )

  it(
    'boots cleanly with agentrouter-store generic env map (CONTAINER_RECIPE=generic, ?sslmode=disable, PUBLIC_ORIGIN) and preserves deterministic sessions across restart',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-runtime-generic-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      // Verify PUBLIC_ORIGIN fallback in OIDC config parsing & PORT=3000
      const oidcCfg = loadRuntimeConfig({
        DATABASE_URL: `${db.databaseUrl}?sslmode=disable`,
        PUBLIC_ORIGIN: 'https://biz-generic.agentusers.com/',
        BRIDGE_TOKEN: 'ar_brg_generic_store_token',
        CONTAINER_RECIPE: 'generic',
        STORAGE_DIR: storageDir,
        PORT: '3000',
        HEALTH_PATH: '/api/health',
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: 'https://auth.agentusers.com',
      })
      expect(oidcCfg.container.id).toBe('generic-workspace-v1')
      expect(oidcCfg.publicBaseUrl).toBe('https://biz-generic.agentusers.com')
      expect(oidcCfg.oidc?.publicBaseUrl).toBe('https://biz-generic.agentusers.com')
      expect(oidcCfg.port).toBe(3000)

      // Exact env map produced by agentrouter-store business-container.ts (with PORT=0 for ephemeral test bind)
      const storeEnv: Record<string, string> = {
        HOST: '127.0.0.1',
        DATABASE_URL: `${db.databaseUrl}?sslmode=disable`,
        PUBLIC_ORIGIN: 'https://biz-generic.agentusers.com',
        BRIDGE_TOKEN: 'ar_brg_generic_store_token',
        CONTAINER_RECIPE: 'generic',
        STORAGE_DIR: storageDir,
        PORT: '0',
        HEALTH_PATH: '/api/health',
      }

      const runtime1 = await startContainerRuntime(storeEnv)
      let runtime1Closed = false
      cleanups.push(async () => {
        if (!runtime1Closed) await runtime1.close()
      })

      // Health endpoint works and defaults AUTH_MODE=local_account on https:// PUBLIC_ORIGIN without creating probe files
      const healthRes = await fetch(`${runtime1.baseUrl}/api/health`)
      expect(healthRes.status).toBe(200)
      const healthBody = (await healthRes.json()) as { ok: boolean; recipe: string; authMode: string }
      expect(healthBody.ok).toBe(true)
      expect(healthBody.recipe).toBe('generic-workspace-v1')
      expect(healthBody.authMode).toBe('local_account')
      expect(await readdir(storageDir)).toEqual([])

      // Passwordless /auth/session MUST be rejected with 403 in local_account mode
      const devSessionBlocked = await fetch(`${runtime1.baseUrl}/api/container/v1/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: 'generic_user_01', name: 'Generic User' }),
      })
      expect(devSessionBlocked.status).toBe(403)

      // Register local account without explicit SESSION_SECRET -> deterministic HMAC fallback from BRIDGE_TOKEN
      const signInRes = await fetch(`${runtime1.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'generic_user_01',
          password: 'strong-password-123',
          name: 'Generic User',
        }),
      })
      expect(signInRes.status).toBe(201)
      const sessionCookie = (signInRes.headers.get('set-cookie') ?? '').split(';')[0]!
      expect(sessionCookie).toContain('ar_session=')

      // Restart without SESSION_SECRET and verify browser cookie survives restart
      await runtime1.close()
      runtime1Closed = true

      const runtime2 = await startContainerRuntime(storeEnv)
      cleanups.push(() => runtime2.close())

      const meAfterRestart = (await (
        await fetch(`${runtime2.baseUrl}/api/container/v1/me`, {
          headers: { Cookie: sessionCookie },
        })
      ).json()) as { authenticated: boolean; subject: string }
      expect(meAfterRestart.authenticated).toBe(true)
      expect(meAfterRestart.subject).toBe('loc_generic_user_01')
    },
  )

  it(
    'enforces credit topup gating, card double-respond 409, single active hold 409, purge guard 409, cross-project settle mismatch 409, and tenant-scoped ledger idempotency',
    { timeout: 25_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-runtime-guards-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_guards_secret',
        ADMIN_TOKEN: 'ar_adm_guards_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      // 1. P0-4: Regular dev_header customer gets 401 on /credits/topup by default
      const selfTopupDenied = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
        method: 'POST',
        headers: {
          'X-Subject': 'tenant_alpha',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amountCredits: 10_000,
          idempotencyKey: 'blocked_self_topup',
        }),
      })
      expect([401, 403]).toContain(selfTopupDenied.status)

      // Admin/bridge token CAN call /credits/topup for a target subject
      const adminTopupRes = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ar_adm_guards_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          subject: 'tenant_alpha',
          amountCredits: 50_000,
          idempotencyKey: 'shared_idem_key_001',
        }),
      })
      expect(adminTopupRes.status).toBe(201)

      // 2. P0-5: Two different subjects using the EXACT same idempotencyKey succeed independently
      const betaGrantRes = await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ar_adm_guards_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          subject: 'tenant_beta',
          amountCredits: 12_345,
          idempotencyKey: 'shared_idem_key_001',
        }),
      })
      expect(betaGrantRes.status).toBe(201)
      const betaGrantBody = (await betaGrantRes.json()) as {
        account: { subject: string; balanceCredits: number }
        entry: { subject: string; amountCredits: number }
      }
      expect(betaGrantBody.account.subject).toBe('tenant_beta')
      expect(betaGrantBody.account.balanceCredits).toBe(12_345)
      expect(betaGrantBody.entry.subject).toBe('tenant_beta')
      expect(betaGrantBody.entry.amountCredits).toBe(12_345)

      // Same (subject, idempotencyKey) replays cleanly without double-crediting
      const firstBetaOnce = await runtime.store.grantCredits({
        subject: 'tenant_beta',
        amountCredits: 1_000,
        idempotencyKey: 'beta_idem_once',
      })
      const replayBetaOnce = await runtime.store.grantCredits({
        subject: 'tenant_beta',
        amountCredits: 1_000,
        idempotencyKey: 'beta_idem_once',
      })
      expect(replayBetaOnce.entry.id).toBe(firstBetaOnce.entry.id)
      const betaCredits = await runtime.store.getCreditStatus('tenant_beta')
      expect(betaCredits.account.balanceCredits).toBe(13_345)

      // DB enforces UNIQUE(subject, idempotency_key) with 23505, and applyCreditDeposit recovers cleanly on concurrent 23505
      await expect(
        withTransaction(runtime.store.pool, async (client) => {
          await client.query(
            `INSERT INTO credit_ledger (
               id, subject, type, amount_credits, balance_after, held_after,
               idempotency_key, reason, metadata, created_at
             ) VALUES ('led_dup_test', 'tenant_beta', 'grant', 1000, 13345, 0, 'beta_idem_once', 'dup', '{}'::jsonb, NOW())`,
          )
        }),
      ).rejects.toMatchObject({ code: '23505' })

      const racingPool = Object.create(runtime.store.pool) as typeof runtime.store.pool
      racingPool.connect = (async () => {
        const err = new Error('duplicate key value violates unique constraint') as Error & { code: string }
        err.code = '23505'
        throw err
      }) as unknown as typeof runtime.store.pool.connect
      racingPool.query = runtime.store.pool.query.bind(runtime.store.pool)
      const racingStore = new ContainerStore({
        pool: racingPool,
        storage: runtime.store.storage,
        container: runtime.store.container,
      })
      const recovered = await racingStore.grantCredits({
        subject: 'tenant_beta',
        amountCredits: 1_000,
        idempotencyKey: 'beta_idem_once',
      })
      expect(recovered.entry.id).toBe(firstBetaOnce.entry.id)
      expect(recovered.account.subject).toBe('tenant_beta')
      expect(recovered.account.balanceCredits).toBe(13_345)

      // 3. P0-5: Card double-respond 409 (while preserving idempotent replay)
      const projARes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Guard Project A' }),
      })
      const { project: projA } = (await projARes.json()) as { project: { id: string } }

      const bridge = new AgentBridgeClient({
        baseUrl,
        token: 'ar_brg_guards_secret',
        agentId: 'guard-agent',
      })

      await bridge.postEvent(projA.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_clar_once',
          card: {
            type: 'clarification_form',
            title: 'One-Time Form',
            submitLabel: 'Submit',
            fields: [{ id: 'note', label: 'Note', type: 'text', required: true }],
          },
        },
      })

      const firstResp = await fetch(
        `${baseUrl}/api/container/v1/projects/${projA.id}/cards/crd_clar_once/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'submit',
            values: { note: 'first' },
            idempotencyKey: 'clar_once_idem',
          }),
        },
      )
      expect(firstResp.status).toBe(200)

      // Exact same idempotencyKey replays cleanly
      const replayResp = await fetch(
        `${baseUrl}/api/container/v1/projects/${projA.id}/cards/crd_clar_once/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'submit',
            values: { note: 'first' },
            idempotencyKey: 'clar_once_idem',
          }),
        },
      )
      expect(replayResp.status).toBe(200)

      // Second response with new/missing idempotencyKey -> 409 card_already_responded
      const doubleResp = await fetch(
        `${baseUrl}/api/container/v1/projects/${projA.id}/cards/crd_clar_once/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'submit', values: { note: 'second' } }),
        },
      )
      expect(doubleResp.status).toBe(409)
      const doubleErr = (await doubleResp.json()) as { error: { code: string } }
      expect(doubleErr.error.code).toBe('card_already_responded')

      // 4. P0-5: Second active approval_gate hold -> 409 active_hold_exists
      await bridge.postEvent(projA.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_gate_1',
          card: {
            type: 'approval_gate',
            title: 'Gate 1',
            summary: 'Hold 10,000',
            scopeItems: [{ label: 'Work 1', included: true }],
            quote: { credits: 10_000, currency: 'CNY', creditsPerYuan: 100, breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Reject',
          },
        },
      })
      const approve1 = await fetch(
        `${baseUrl}/api/container/v1/projects/${projA.id}/cards/crd_gate_1/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve', idempotencyKey: 'gate1_ok' }),
        },
      )
      expect(approve1.status).toBe(200)
      const { creditHold: holdA } = (await approve1.json()) as { creditHold: { id: string } }

      await bridge.postEvent(projA.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_gate_2',
          card: {
            type: 'approval_gate',
            title: 'Gate 2',
            summary: 'Hold 5,000 while Gate 1 active',
            scopeItems: [{ label: 'Work 2', included: true }],
            quote: { credits: 5_000, currency: 'CNY', creditsPerYuan: 100, breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Reject',
          },
        },
      })
      const approve2 = await fetch(
        `${baseUrl}/api/container/v1/projects/${projA.id}/cards/crd_gate_2/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve', idempotencyKey: 'gate2_blocked' }),
        },
      )
      expect(approve2.status).toBe(409)
      const approve2Err = (await approve2.json()) as { error: { code: string } }
      expect(approve2Err.error.code).toBe('active_hold_exists')

      const alphaCredits = await runtime.store.getCreditStatus('tenant_alpha')
      expect(alphaCredits.account.heldCredits).toBe(10_000)
      expect(alphaCredits.account.balanceCredits).toBe(40_000)

      // 5. P1-5: Cross-project settleHoldId mismatch -> 409 hold_project_mismatch
      const projBRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Guard Project B' }),
      })
      const { project: projB } = (await projBRes.json()) as { project: { id: string } }
      const uploadedB = await bridge.uploadFile(projB.id, {
        area: 'deliverables',
        path: 'out.txt',
        filename: 'out.txt',
        mimeType: 'text/plain',
        data: Buffer.from('project b output', 'utf8'),
      })
      const mismatchRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projB.id}/deliverables`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ar_brg_guards_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          version: 'v1',
          title: 'Wrong Hold Settle',
          summary: 'Should reject settling Project A hold from Project B',
          files: [{ fileId: uploadedB.file.id, role: 'primary' }],
          settleHoldId: holdA.id,
        }),
      })
      expect(mismatchRes.status).toBe(409)
      const mismatchBody = (await mismatchRes.json()) as { error: { code: string } }
      expect(mismatchBody.error.code).toBe('hold_project_mismatch')

      // 6. P0-5: Respond-after-purge -> 409 project_purged + expired card_status in DB
      await bridge.postEvent(projB.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_before_purge',
          card: {
            type: 'clarification_form',
            title: 'Before Purge',
            submitLabel: 'Submit',
            fields: [{ id: 'f', label: 'F', type: 'text', required: false }],
          },
        },
      })
      const purgeB = await fetch(`${baseUrl}/api/container/v1/projects/${projB.id}/purge`, {
        method: 'DELETE',
        headers: { 'X-Subject': 'tenant_alpha' },
      })
      expect(purgeB.status).toBe(200)

      const dbCardCheck = await runtime.store.pool.query(
        `SELECT card_status, payload->>'status' AS payload_status
         FROM project_events
         WHERE project_id = $1 AND card_id = 'crd_before_purge'`,
        [projB.id],
      )
      expect(dbCardCheck.rows[0]?.card_status).toBe('expired')
      expect(dbCardCheck.rows[0]?.payload_status).toBe('expired')

      const afterPurgeResp = await fetch(
        `${baseUrl}/api/container/v1/projects/${projB.id}/cards/crd_before_purge/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': 'tenant_alpha', 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'submit', values: { f: 'late' } }),
        },
      )
      expect(afterPurgeResp.status).toBe(409)
      const afterPurgeErr = (await afterPurgeResp.json()) as { error: { code: string } }
      expect(afterPurgeErr.error.code).toBe('project_purged')
    },
  )

  it(
    'serves V1 storefront web assets with exact MIME types and blocks encoded path traversal',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-static-assets-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        AUTH_MODE: 'dev_header',
        BRIDGE_TOKEN: 'ar_brg_static_assets_test',
        CONTAINER_RECIPE: 'bid-delivery-v1',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      // 1. Storefront & Workroom root HTML
      const indexRes = await fetch(`${baseUrl}/`)
      expect(indexRes.status).toBe(200)
      expect(indexRes.headers.get('content-type')).toContain('text/html')
      const indexHtml = await indexRes.text()
      expect(indexHtml).toContain('id="layer-storefront"')
      expect(indexHtml).toContain('id="hero-teamwork-stage"')
      expect(indexHtml).toContain('id="cosmos-gallery"')
      expect(indexHtml).toContain('id="quota-banner"')
      expect(indexHtml).toContain('id="studio-quota-section"')

      // 2. All 8 curated WebP gallery covers return 200 with exact image/webp MIME
      for (let i = 1; i <= 8; i += 1) {
        const name = `hush-0${i}.webp`
        const res = await fetch(`${baseUrl}/assets/covers/${name}`)
        expect(res.status, `${name} status`).toBe(200)
        expect(res.headers.get('content-type'), `${name} mime`).toBe('image/webp')
        const buf = await res.arrayBuffer()
        expect(buf.byteLength, `${name} size`).toBeGreaterThan(1000)
      }

      // 3. Frontend ES modules (including storefront.js, hero-3d-studio.js, and quota.js) & vendored Three.js
      for (const modPath of [
        '/app.js',
        '/modules/storefront.js',
        '/modules/hero-3d-studio.js',
        '/modules/quota.js',
      ]) {
        const res = await fetch(`${baseUrl}${modPath}`)
        expect(res.status, `${modPath} status`).toBe(200)
        expect(res.headers.get('content-type'), `${modPath} mime`).toContain('application/javascript')
      }

      const threeRes = await fetch(`${baseUrl}/vendor/three.module.min.js`)
      expect(threeRes.status).toBe(200)
      expect(threeRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
      expect(threeRes.headers.get('cache-control')).toBe('public, max-age=86400')
      const threeBuf = await threeRes.arrayBuffer()
      expect(threeBuf.byteLength).toBeGreaterThan(500_000)

      // 4. Missing asset with extension -> 404; encoded path traversal -> 403
      const missingRes = await fetch(`${baseUrl}/assets/covers/nonexistent.webp`)
      expect(missingRes.status).toBe(404)

      const traversalRes = await fetch(`${baseUrl}/%2e%2e%2fserver/http.ts`)
      expect(traversalRes.status).toBe(403)

      const backslashTraversalRes = await fetch(`${baseUrl}/assets/..%5c..%5cserver/http.ts`)
      expect(backslashTraversalRes.status).toBe(403)
    },
  )
})
