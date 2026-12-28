import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient, BridgeHttpError } from '@agentrouter-top/agent-bridge'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol/recipes'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { runWithDbRetry, startContainerRuntime } from '../server/index.ts'
import { epaySign, epaySigned, epayVerify } from '../server/payment.ts'
import { SandboxStorage } from '../server/storage.ts'

interface TestDatabase {
  databaseUrl: string
  query: (sql: string, params?: unknown[]) => Promise<void>
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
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
      query: async (sql: string, params?: unknown[]) => {
        const qPool = createDatabasePool(externalUrl)
        try {
          await qPool.query(sql, params)
        } finally {
          await qPool.end()
        }
      },
      close: async () => {},
    }
  }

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
    query: async (sql: string, params?: unknown[]) => {
      await pglite.query(sql, params)
    },
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('Milestone M2: local_account auth, outcome ledger, release handoff, catalog/model-tokens, epay & resilience', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'defaults AUTH_MODE to local_account on https:// and dev_header otherwise, and enforces register/login/anti-spoofing',
    { timeout: 20_000 },
    async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-auth-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const httpCfg = loadRuntimeConfig({
      DATABASE_URL: db.databaseUrl,
      BRIDGE_TOKEN: 'brg_secret',
      PUBLIC_ORIGIN: 'http://127.0.0.1:3000',
      STORAGE_DIR: storageDir,
    })
    expect(httpCfg.authMode).toBe('dev_header')

    const httpsCfg = loadRuntimeConfig({
      DATABASE_URL: db.databaseUrl,
      BRIDGE_TOKEN: 'brg_secret',
      PUBLIC_ORIGIN: 'https://dev-app-ad-123.agentrouter.art',
      STORAGE_DIR: storageDir,
    })
    expect(httpsCfg.authMode).toBe('local_account')

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_local_auth_secret',
      PUBLIC_ORIGIN: 'https://app.example.test',
      COOKIE_SECURE: 'false',
    })
    cleanups.push(() => runtime.close())
    const baseUrl = runtime.baseUrl

    // Rejects X-Subject header spoofing and passwordless /auth/session with 403
    const spoofRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      headers: { 'X-Subject': 'victim_user' },
    })
    expect(spoofRes.status).toBe(403)

    const sessionRes = await fetch(`${baseUrl}/api/container/v1/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'victim_user' }),
    })
    expect(sessionRes.status).toBe(403)

    // Register local account -> 201 + ar_session cookie + subject=loc_<username>
    const regRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice.ops-01',
        password: 'CorrectHorseBattery99!',
        name: 'Alice Ops',
      }),
    })
    expect(regRes.status).toBe(201)
    const regBody = (await regRes.json()) as {
      authenticated: boolean
      subject: string
      username: string
      name: string
      authMode: string
    }
    expect(regBody.authenticated).toBe(true)
    expect(regBody.subject).toBe('loc_alice.ops-01')
    expect(regBody.name).toBe('Alice Ops')
    expect(regBody.authMode).toBe('local_account')
    const regCookie = (regRes.headers.get('set-cookie') ?? '').split(';')[0]!
    expect(regCookie).toContain('ar_session=')

    // Duplicate register -> 409 username_taken
    const dupRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'alice.ops-01',
        password: 'AnotherPassword123',
      }),
    })
    expect(dupRes.status).toBe(409)
    const dupErr = (await dupRes.json()) as { error: { code: string } }
    expect(dupErr.error.code).toBe('username_taken')

    // Wrong password on login -> 401 invalid_credentials
    const badLoginRes = await fetch(`${baseUrl}/api/container/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.ops-01', password: 'wrong-password' }),
    })
    expect(badLoginRes.status).toBe(401)
    const badLoginErr = (await badLoginRes.json()) as { error: { code: string } }
    expect(badLoginErr.error.code).toBe('invalid_credentials')

    // Valid login -> 200 + ar_session cookie
    const loginRes = await fetch(`${baseUrl}/api/container/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice.ops-01', password: 'CorrectHorseBattery99!' }),
    })
    expect(loginRes.status).toBe(200)
    const loginCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!
    expect(loginCookie).toContain('ar_session=')

    const meRes = await fetch(`${baseUrl}/api/container/v1/me`, {
      headers: { Cookie: loginCookie },
    })
    const me = (await meRes.json()) as { authenticated: boolean; subject: string }
    expect(me.authenticated).toBe(true)
    expect(me.subject).toBe('loc_alice.ops-01')
  })

  it('retries transient DB connection errors during startup and checks storage writability', async () => {
    let attempts = 0
    const value = await runWithDbRetry(
      async () => {
        attempts += 1
        if (attempts < 3) {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:5432') as Error & { code: string }
          err.code = 'ECONNREFUSED'
          throw err
        }
        return 'connected'
      },
      { maxAttempts: 5, initialDelayMs: 15, maxDelayMs: 40 },
    )
    expect(value).toBe('connected')
    expect(attempts).toBe(3)

    // Non-transient error does not retry
    let nonTransientAttempts = 0
    await expect(
      runWithDbRetry(
        async () => {
          nonTransientAttempts += 1
          throw new Error('syntax error at or near SELECT')
        },
        { maxAttempts: 5, initialDelayMs: 10, maxDelayMs: 20 },
      ),
    ).rejects.toThrow('syntax error')
    expect(nonTransientAttempts).toBe(1)

    // SandboxStorage diagnostic when baseDir points to a regular file instead of a directory
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-storage-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    const filePath = path.join(tmpDir, 'not-a-dir')
    await writeFile(filePath, 'blocking-file', 'utf8')
    const badStorage = new SandboxStorage(filePath)
    await expect(badStorage.ensureWritable()).rejects.toThrow()
  })

  it(
    'enforces free revisions -> paid request_changes escrow -> fee_mismatch 409 -> v2 settle -> accept hold settle -> 409 project_closed',
    { timeout: 25_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-outcome-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_outcome_secret',
        ADMIN_TOKEN: 'adm_outcome_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const subject = 'outcome_buyer_1'

      const bridge = new AgentBridgeClient({
        baseUrl,
        token: 'brg_outcome_secret',
        agentId: 'outcome-agent-1',
      })

      // Create project
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Outcome Revision Lifecycle' }),
      })
      const { project } = (await createRes.json()) as { project: { id: string } }

      const publishDraft = async (version: string) => {
        const up = await bridge.uploadFile(project.id, {
          area: 'deliverables',
          path: `${version}/draft.md`,
          filename: 'draft.md',
          mimeType: 'text/markdown',
          version,
          data: Buffer.from(`# Deliverable ${version}\n`, 'utf8'),
        })
        return bridge.publishDeliverables(project.id, {
          version,
          title: `Draft ${version}`,
          summary: `Published ${version}`,
          files: [{ fileId: up.file.id, role: 'primary' }],
        })
      }

      // v1.0: revisionNumber=0, 2 free revisions remaining, next fee=0
      const pub1 = await publishDraft('v1.0')
      const card1Id = (pub1.event.payload as { cardId: string; card: { revisionNumber: number; includedRevisionsRemaining: number; nextRevisionFeeCredits: number } }).cardId
      const card1 = (pub1.event.payload as { card: { revisionNumber: number; includedRevisionsRemaining: number; nextRevisionFeeCredits: number } }).card
      expect(card1.revisionNumber).toBe(0)
      expect(card1.includedRevisionsRemaining).toBe(2)
      expect(card1.nextRevisionFeeCredits).toBe(0)

      // Blank comment -> 400 revision_comment_required
      const blankRevRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card1Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'request_changes', comment: '   ' }),
        },
      )
      expect(blankRevRes.status).toBe(400)
      expect(((await blankRevRes.json()) as { error: { code: string } }).error.code).toBe(
        'revision_comment_required',
      )

      // Upload attachment for revision 1
      const refFileRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          'X-Subject': subject,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': 'notes/rev1.txt',
          'X-Sandbox-Filename': 'rev1.txt',
        },
        body: Buffer.from('revision notes', 'utf8'),
      })
      const { file: refFile } = (await refFileRes.json()) as { file: { id: string } }

      // Free revision #1 -> 0 credits, status=in_progress, attachmentFileIds recorded
      const rev1Res = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card1Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'request_changes',
            comment: 'Please expand section 2.',
            expectedCredits: 0,
            attachmentFileIds: [refFile.id],
          }),
        },
      )
      expect(rev1Res.status).toBe(200)
      const rev1Body = (await rev1Res.json()) as {
        creditHold: null
        event: { payload: { chargedCredits: number; attachmentFileIds: string[] } }
      }
      expect(rev1Body.creditHold).toBeNull()
      expect(rev1Body.event.payload.chargedCredits).toBe(0)
      expect(rev1Body.event.payload.attachmentFileIds).toEqual([refFile.id])

      // v2.0: revisionNumber=1, 1 free revision remaining, next fee=0
      const pub2 = await publishDraft('v2.0')
      const card2Id = (pub2.event.payload as { cardId: string }).cardId
      const card2 = (pub2.event.payload as { card: { revisionNumber: number; includedRevisionsRemaining: number; nextRevisionFeeCredits: number } }).card
      expect(card2.revisionNumber).toBe(1)
      expect(card2.includedRevisionsRemaining).toBe(1)
      expect(card2.nextRevisionFeeCredits).toBe(0)

      // Free revision #2 -> 0 credits
      const rev2Res = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card2Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'request_changes',
            comment: 'Update timeline table.',
            expectedCredits: 0,
          }),
        },
      )
      expect(rev2Res.status).toBe(200)

      // v3.0: revisionNumber=2, 0 free revisions remaining, next fee=5000
      const pub3 = await publishDraft('v3.0')
      const card3Id = (pub3.event.payload as { cardId: string }).cardId
      const card3 = (pub3.event.payload as { card: { revisionNumber: number; includedRevisionsRemaining: number; nextRevisionFeeCredits: number } }).card
      expect(card3.revisionNumber).toBe(2)
      expect(card3.includedRevisionsRemaining).toBe(0)
      expect(card3.nextRevisionFeeCredits).toBe(5000)

      // Stale expectedCredits=0 -> 409 fee_mismatch
      const mismatchRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card3Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'request_changes',
            comment: 'Paid revision attempt with stale quote.',
            expectedCredits: 0,
          }),
        },
      )
      expect(mismatchRes.status).toBe(409)
      const mismatchBody = (await mismatchRes.json()) as {
        error: { code: string; details: { expectedCredits: number; actualCredits: number } }
      }
      expect(mismatchBody.error.code).toBe('fee_mismatch')
      expect(mismatchBody.error.details.actualCredits).toBe(5000)

      // Correct expectedCredits=5000 with 0 balance -> 402 insufficient_credits
      const brokeRevRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card3Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'request_changes',
            comment: 'Paid revision without balance.',
            expectedCredits: 5000,
          }),
        },
      )
      expect(brokeRevRes.status).toBe(402)

      // BRIDGE_TOKEN MUST be rejected (403) on /credits/grant; ADMIN_TOKEN succeeds -> atomic escrow hold!
      const bridgeGrantDenied = await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer brg_outcome_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ subject, amountCredits: 12_000, idempotencyKey: 'grant_rev_denied' }),
      })
      expect(bridgeGrantDenied.status).toBe(403)

      const grantRes = await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer adm_outcome_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ subject, amountCredits: 12_000, idempotencyKey: 'grant_rev_test' }),
      })
      expect(grantRes.status).toBe(201)

      const rev3Res = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card3Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'request_changes',
            comment: 'Polish executive summary.',
            expectedCredits: 5000,
          }),
        },
      )
      expect(rev3Res.status).toBe(200)
      const rev3Body = (await rev3Res.json()) as {
        creditHold: { id: string; amountCredits: number; status: string }
        event: { payload: { chargedCredits: number } }
      }
      expect(rev3Body.creditHold.amountCredits).toBe(5000)
      expect(rev3Body.creditHold.status).toBe('held')
      expect(rev3Body.event.payload.chargedCredits).toBe(5000)

      // Publish v4.0 -> auto-settles revision hold
      const pub4 = await publishDraft('v4.0')
      expect(pub4.settledHold?.id).toBe(rev3Body.creditHold.id)
      expect(pub4.settledHold?.status).toBe('settled')
      const card4Id = (pub4.event.payload as { cardId: string }).cardId

      // Post an extra open card before accepting to verify 409 project_closed after accept
      await bridge.postEvent(project.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_extra_after_accept',
          card: {
            type: 'clarification_form',
            title: 'Post-accept check',
            submitLabel: 'Submit',
            fields: [{ id: 'note', label: 'Note', type: 'text', required: false }],
          },
        },
      })

      // Also verify `accept` settles an active hold if still held!
      // Start a second project with an active hold + deliverable_bundle published with settleOnDeliverablePublish=false scenario
      // by directly placing a hold via approval_gate on project 2 while publishing a card manually
      const p2Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Accept Settle Guard Project' }),
      })
      const { project: proj2 } = (await p2Res.json()) as { project: { id: string } }
      await bridge.postEvent(proj2.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_gate_p2',
          card: {
            type: 'approval_gate',
            title: 'Gate P2',
            summary: 'Hold 2,000 credits.',
            scopeItems: [{ label: 'Work', included: true }],
            quote: { credits: 2000, currency: 'CNY', creditsPerYuan: 100, breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Reject',
          },
        },
      })
      await fetch(`${baseUrl}/api/container/v1/projects/${proj2.id}/cards/crd_gate_p2/respond`, {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve' }),
      })
      const upP2 = await bridge.uploadFile(proj2.id, {
        area: 'deliverables',
        path: 'final.md',
        filename: 'final.md',
        data: Buffer.from('final', 'utf8'),
      })
      const shaP2 = createHash('sha256').update('final', 'utf8').digest('hex')
      await bridge.postEvent(proj2.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_deliv_p2',
          card: {
            type: 'deliverable_bundle',
            version: 'v1.0',
            title: 'Final',
            summary: 'Ready',
            revisionNumber: 0,
            files: [
              {
                fileId: upP2.file.id,
                filename: 'final.md',
                path: 'final.md',
                mimeType: 'application/octet-stream',
                bytes: 5,
                sha256: shaP2,
              },
            ],
            acceptLabel: 'Accept',
            requestChangesLabel: 'Request Changes',
          },
        },
      })
      const acceptP2 = await fetch(
        `${baseUrl}/api/container/v1/projects/${proj2.id}/cards/crd_deliv_p2/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'accept' }),
        },
      )
      expect(acceptP2.status).toBe(200)
      const acceptP2Body = (await acceptP2.json()) as {
        creditHold: { status: string; amountCredits: number }
      }
      expect(acceptP2Body.creditHold.status).toBe('settled')
      expect(acceptP2Body.creditHold.amountCredits).toBe(2000)

      // Accept project 1 -> settles hold cleanly while keeping the continuous engineering repo open!
      const acceptP1 = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${card4Id}/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'accept' }),
        },
      )
      expect(acceptP1.status).toBe(200)
      const projAfterAccept = await runtime.store.getProjectOrThrow(project.id)
      expect(['in_progress', 'delivered']).toContain(projAfterAccept.status)

      // Continuous repo remains open for follow-up card responses after accepting a deliverable
      const afterAcceptRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_extra_after_accept/respond`,
        {
          method: 'POST',
          headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'submit', values: { note: 'follow-up ok' } }),
        },
      )
      expect(afterAcceptRes.status).toBe(200)

      const creditsFinal = await runtime.store.getCreditStatus(subject)
      expect(creditsFinal.account.balanceCredits).toBe(5_000) // 12,000 - 5,000 - 2,000
      expect(creditsFinal.account.heldCredits).toBe(0)
    },
  )

  it('supports POST /api/bridge/v1/projects/:id/release handoff and X-Agent-Id attribution', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-release-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_handoff_secret',
      AUTH_MODE: 'dev_header',
    })
    cleanups.push(() => runtime.close())
    const baseUrl = runtime.baseUrl

    const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'handoff_buyer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Multi-Agent Handoff Project' }),
    })
    const { project } = (await projRes.json()) as { project: { id: string } }

    const agentA = new AgentBridgeClient({
      baseUrl,
      token: 'brg_handoff_secret',
      agentId: 'platform-cloud-agent',
    })
    const agentB = new AgentBridgeClient({
      baseUrl,
      token: 'brg_handoff_secret',
      agentId: 'local-user-agent',
    })

    // Agent A claims -> status='claimed'
    const claimedA = await agentA.claimProject(project.id, 120)
    expect(claimedA.project.claimedBy).toBe('platform-cloud-agent')
    expect(claimedA.project.status).toBe('claimed')

    // Agent A posts event -> actor.id uses X-Agent-Id
    const evtA = await agentA.postEvent(project.id, {
      payload: { kind: 'text', body: 'Initial intake triage completed.', format: 'plain', attachments: [] },
    })
    expect(evtA.event.actor.id).toBe('platform-cloud-agent')

    // Agent B cannot release Agent A's lease -> 409 lease_owned_by_other
    await expect(agentB.releaseProject(project.id, 'steal')).rejects.toMatchObject({
      status: 409,
      code: 'lease_owned_by_other',
    })

    // Agent A releases -> clears claimedBy & leaseExpiresAt, transitions 'claimed' -> 'open', emits handoff milestone
    const released = await agentA.releaseProject(project.id, 'Ready for local specialist agent')
    expect(released.releasedBy).toBe('platform-cloud-agent')
    expect(released.project.claimedBy).toBeNull()
    expect(released.project.leaseExpiresAt).toBeNull()
    expect(released.project.status).toBe('open')

    const events = await agentB.getEvents(project.id, { afterSeq: 0 })
    const handoffEvt = events.events.find(
      (e) => e.payload.kind === 'milestone' && e.payload.label === 'Agent lease released',
    )
    expect(handoffEvt?.actor.id).toBe('platform-cloud-agent')

    // Agent B claims cleanly and transitions to in_progress, then releases -> preserves 'in_progress'
    await agentB.claimProject(project.id, 120)
    await agentB.postEvent(project.id, {
      payload: { kind: 'milestone', stageId: 'drafting', label: 'Drafting', status: 'in_progress' },
    })
    const releasedB = await agentB.releaseProject(project.id, 'Handoff while in_progress')
    expect(releasedB.project.status).toBe('in_progress')
    expect(releasedB.project.claimedBy).toBeNull()
  })

  it('serves GET /api/container/v1/catalog and gates POST /api/container/v1/model-tokens', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-model-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    // 1. bid-delivery-v1 has model_compute disabled -> 403 primitive_disabled
    const rtDisabled = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_model_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
    })
    cleanups.push(() => rtDisabled.close())

    const catRes = await fetch(`${rtDisabled.baseUrl}/api/container/v1/catalog`)
    expect(catRes.status).toBe(200)
    const catBody = (await catRes.json()) as {
      protocolVersion: string
      catalog: { primitives: unknown[] }
      container: { id: string }
      pricingEstimate: { currency: string }
    }
    expect(catBody.protocolVersion).toBe('abp/1.0')
    expect(catBody.container.id).toBe('bid-delivery-v1')
    expect(catBody.pricingEstimate.currency).toBe('CNY')

    const disabledTokenRes = await fetch(`${rtDisabled.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { 'X-Subject': 'buyer_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(disabledTokenRes.status).toBe(403)
    expect(((await disabledTokenRes.json()) as { error: { code: string } }).error.code).toBe(
      'primitive_disabled',
    )
    await rtDisabled.close()

    // 2. model_compute enabled but env unconfigured -> 503 model_compute_not_configured
    const enabledManifest = {
      ...BID_DELIVERY_RECIPE_V1,
      id: 'model-enabled-v1',
      primitives: BID_DELIVERY_RECIPE_V1.primitives.map((p) =>
        p.id === 'model_compute' ? { ...p, enabled: true } : p,
      ),
    }

    const rtUnconfigured = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_model_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_DEFINITION_JSON: JSON.stringify(enabledManifest),
    })
    cleanups.push(() => rtUnconfigured.close())

    const unconfRes = await fetch(`${rtUnconfigured.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { Authorization: 'Bearer brg_model_secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(unconfRes.status).toBe(503)
    expect(((await unconfRes.json()) as { error: { code: string } }).error.code).toBe(
      'model_compute_not_configured',
    )
    await rtUnconfigured.close()

    // 3. model_compute enabled + MODEL_GATEWAY_URL + MODEL_API_KEY configured -> 200
    const rtConfigured = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_model_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_DEFINITION_JSON: JSON.stringify(enabledManifest),
      MODEL_GATEWAY_URL: 'https://models-dev.agentrouter.page/v1',
      MODEL_API_KEY: 'sk-test-gateway-key',
      MODEL_ALLOWED_MODELS: 'gpt-5.4,claude-sonnet',
    })
    cleanups.push(() => rtConfigured.close())

    const okRes = await fetch(`${rtConfigured.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { Authorization: 'Bearer brg_model_secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4' }),
    })
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as {
      baseUrl: string
      apiKey: string
      allowedModels: string[]
    }
    expect(okBody.baseUrl).toBe('https://models-dev.agentrouter.page/v1')
    expect(okBody.apiKey).toBe('sk-test-gateway-key')
    expect(okBody.allowedModels).toEqual(['gpt-5.4', 'claude-sonnet'])

    const disallowedRes = await fetch(`${rtConfigured.baseUrl}/api/container/v1/model-tokens`, {
      method: 'POST',
      headers: { 'X-Subject': 'buyer_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'unknown-model' }),
    })
    expect(disallowedRes.status).toBe(403)
  })

  it('handles Epay topup-orders creation, signature verification, idempotent notify crediting, and topupConfig', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-epay-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const epayKey = 'epay_merchant_secret_key_123'
    const epayPid = '1009'
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_epay_secret',
      AUTH_MODE: 'dev_header',
      EPAY_URL: 'https://payment-dev.agentrouter.top',
      EPAY_PID: epayPid,
      EPAY_KEY: epayKey,
    })
    cleanups.push(() => runtime.close())
    const baseUrl = runtime.baseUrl

    // GET /credits exposes topupConfig
    const creditsBefore = (await (
      await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { 'X-Subject': 'epay_user' } })
    ).json()) as {
      account: { balanceCredits: number }
      topupConfig: { epayEnabled: boolean; allowDevSelfTopup: boolean }
    }
    expect(creditsBefore.topupConfig).toEqual({ epayEnabled: true, allowDevSelfTopup: false })
    expect(creditsBefore.account.balanceCredits).toBe(0)

    // Create topup order (¥12.50 -> 1250 fen -> 1250 credits)
    const orderRes = await fetch(`${baseUrl}/api/container/v1/credits/topup-orders`, {
      method: 'POST',
      headers: { 'X-Subject': 'epay_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amountYuan: 12.5,
        paymentType: 'alipay',
        idempotencyKey: 'topup_order_1',
      }),
    })
    expect(orderRes.status).toBe(201)
    const order = (await orderRes.json()) as {
      orderId: string
      outTradeNo: string
      amountCredits: number
      amountFen: number
      status: string
      checkoutUrl: string
    }
    expect(order.amountFen).toBe(1250)
    expect(order.amountCredits).toBe(1250)
    expect(order.status).toBe('pending')

    // Verify checkoutUrl signature matches Epay MD5 spec
    const checkoutParsed = new URL(order.checkoutUrl)
    expect(checkoutParsed.origin).toBe('https://payment-dev.agentrouter.top')
    expect(checkoutParsed.pathname).toBe('/submit.php')
    const checkoutParams: Record<string, string> = {}
    for (const [k, v] of checkoutParsed.searchParams.entries()) checkoutParams[k] = v
    expect(epayVerify(checkoutParams, epayKey)).toBe(true)
    expect(checkoutParams.money).toBe('12.50')

    // Owner check on GET /topup-orders/:id
    const otherUserRes = await fetch(
      `${baseUrl}/api/container/v1/credits/topup-orders/${order.orderId}`,
      { headers: { 'X-Subject': 'other_user' } },
    )
    expect(otherUserRes.status).toBe(403)

    // Tampered notify signature -> rejected
    const badSigQs = new URLSearchParams({
      pid: epayPid,
      trade_no: 'gw_001',
      out_trade_no: order.outTradeNo,
      type: 'alipay',
      name: 'Credits',
      money: '12.50',
      trade_status: 'TRADE_SUCCESS',
      sign: '0'.repeat(32),
      sign_type: 'MD5',
    })
    const badNotifyRes = await fetch(
      `${baseUrl}/api/container/v1/payments/epay/notify?${badSigQs.toString()}`,
    )
    expect(badNotifyRes.status).toBe(400)

    // Amount mismatch -> rejected
    const wrongAmtParams = epaySigned(
      {
        pid: epayPid,
        trade_no: 'gw_001',
        out_trade_no: order.outTradeNo,
        type: 'alipay',
        name: 'Credits',
        money: '1.00',
        trade_status: 'TRADE_SUCCESS',
      },
      epayKey,
    )
    const wrongAmtRes = await fetch(
      `${baseUrl}/api/container/v1/payments/epay/notify?${new URLSearchParams(wrongAmtParams).toString()}`,
    )
    expect(wrongAmtRes.status).toBe(400)

    // Valid signed notify -> 200 text/plain 'success', credits account once
    const validNotifyParams = epaySigned(
      {
        pid: epayPid,
        trade_no: 'gw_001',
        out_trade_no: order.outTradeNo,
        type: 'alipay',
        name: 'Credits',
        money: '12.50',
        trade_status: 'TRADE_SUCCESS',
      },
      epayKey,
    )
    const notifyUrl = `${baseUrl}/api/container/v1/payments/epay/notify?${new URLSearchParams(validNotifyParams).toString()}`
    const okNotify1 = await fetch(notifyUrl)
    expect(okNotify1.status).toBe(200)
    expect(okNotify1.headers.get('content-type')).toContain('text/plain')
    expect(await okNotify1.text()).toBe('success')

    // Replay notify -> idempotent 'success', no double-credit
    const okNotify2 = await fetch(notifyUrl)
    expect(okNotify2.status).toBe(200)
    expect(await okNotify2.text()).toBe('success')

    const orderAfter = (await (
      await fetch(`${baseUrl}/api/container/v1/credits/topup-orders/${order.orderId}`, {
        headers: { 'X-Subject': 'epay_user' },
      })
    ).json()) as { status: string; paidAt: string | null }
    expect(orderAfter.status).toBe('paid')
    expect(orderAfter.paidAt).toBeTruthy()

    const creditsAfter = (await (
      await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { 'X-Subject': 'epay_user' } })
    ).json()) as { account: { balanceCredits: number }; ledger: Array<{ type: string; amountCredits: number }> }
    expect(creditsAfter.account.balanceCredits).toBe(1250)
    expect(creditsAfter.ledger).toHaveLength(1)
    expect(creditsAfter.ledger[0]).toMatchObject({ type: 'topup', amountCredits: 1250 })

      // Quick sanity check on epaySign matching expected MD5
    expect(epaySign({ b: '2', a: '1' }, 'k')).toBe(
      createHash('md5').update('a=1&b=2k', 'utf8').digest('hex'),
    )
  })

  it('rejects customer POST /files and POST /events with 409 on closed and purged projects', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())

    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-closed-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_closed_secret',
      AUTH_MODE: 'dev_header',
    })
    cleanups.push(() => runtime.close())
    const baseUrl = runtime.baseUrl
    const subject = 'closed_guard_buyer'

    const bridge = new AgentBridgeClient({
      baseUrl,
      token: 'brg_closed_secret',
      agentId: 'closed-guard-agent',
    })

    // 1. Accepting a deliverable keeps the repo open (`delivered`); historical `completed` repos
    //    auto-reopen to `in_progress` on POST /events, while `cancelled` returns 409 project_closed.
    const pClosedRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Completed Guard Project' }),
    })
    const { project: closedProj } = (await pClosedRes.json()) as { project: { id: string } }

    const up = await bridge.uploadFile(closedProj.id, {
      area: 'deliverables',
      path: 'v1/final.md',
      filename: 'final.md',
      mimeType: 'text/markdown',
      version: 'v1.0',
      data: Buffer.from('# Final\n', 'utf8'),
    })
    const pub = await bridge.publishDeliverables(closedProj.id, {
      version: 'v1.0',
      title: 'Final',
      summary: 'Ready',
      files: [{ fileId: up.file.id, role: 'primary' }],
    })
    const delivCardId = (pub.event.payload as { cardId: string }).cardId

    const acceptRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${closedProj.id}/cards/${delivCardId}/respond`,
      {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'accept' }),
      },
    )
    expect(acceptRes.status).toBe(200)
    const afterAcceptProj = await runtime.store.getProjectOrThrow(closedProj.id)
    expect(afterAcceptProj.status).toBe('delivered')

    // Simulate a legacy historical `completed` repo: POST /events auto-reopens it cleanly to `in_progress`!
    await runtime.store.pool.query(`UPDATE projects SET status = 'completed' WHERE id = $1`, [
      closedProj.id,
    ])
    const reopenMsgRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${closedProj.id}/events`,
      {
        method: 'POST',
        headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: '继续补充下一版材料' }),
      },
    )
    expect(reopenMsgRes.status).toBe(201)
    const reopenedProj = await runtime.store.getProjectOrThrow(closedProj.id)
    expect(reopenedProj.status).toBe('in_progress')

    // Hard-cancelled project -> 409 project_closed for POST /files and POST /events
    await runtime.store.pool.query(`UPDATE projects SET status = 'cancelled' WHERE id = $1`, [
      closedProj.id,
    ])

    const closedUploadRes = await fetch(`${baseUrl}/api/container/v1/projects/${closedProj.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': subject,
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': 'late.txt',
        'X-Sandbox-Filename': 'late.txt',
      },
      body: Buffer.from('late upload', 'utf8'),
    })
    expect(closedUploadRes.status).toBe(409)
    expect(((await closedUploadRes.json()) as { error: { code: string } }).error.code).toBe(
      'project_closed',
    )

    const closedMsgRes = await fetch(`${baseUrl}/api/container/v1/projects/${closedProj.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'late message' }),
    })
    expect(closedMsgRes.status).toBe(409)
    expect(((await closedMsgRes.json()) as { error: { code: string } }).error.code).toBe(
      'project_closed',
    )

    // 2. Purged project -> 409 project_purged for POST /files and POST /events
    const pPurgedRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Purged Guard Project' }),
    })
    const { project: purgedProj } = (await pPurgedRes.json()) as { project: { id: string } }

    const purgeRes = await fetch(`${baseUrl}/api/container/v1/projects/${purgedProj.id}/purge`, {
      method: 'DELETE',
      headers: { 'X-Subject': subject },
    })
    expect(purgeRes.status).toBe(200)

    const purgedUploadRes = await fetch(`${baseUrl}/api/container/v1/projects/${purgedProj.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': subject,
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': 'after-purge.txt',
        'X-Sandbox-Filename': 'after-purge.txt',
      },
      body: Buffer.from('after purge', 'utf8'),
    })
    expect(purgedUploadRes.status).toBe(409)
    expect(((await purgedUploadRes.json()) as { error: { code: string } }).error.code).toBe(
      'project_purged',
    )

    const purgedMsgRes = await fetch(`${baseUrl}/api/container/v1/projects/${purgedProj.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'message after purge' }),
    })
    expect(purgedMsgRes.status).toBe(409)
    expect(((await purgedMsgRes.json()) as { error: { code: string } }).error.code).toBe(
      'project_purged',
    )

    // 3. Bridge project listing must strictly exclude purged rows (both purged_at IS NOT NULL
    // and legacy rows with status='purged' / purged_at IS NULL) so Watch polling never hits Zod poll_error.
    const pOpenRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Active Open Project' }),
    })
    const { project: openProj } = (await pOpenRes.json()) as { project: { id: string } }

    const pLegacyPurgedRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Legacy Status Purged Project' }),
    })
    const { project: legacyPurgedProj } = (await pLegacyPurgedRes.json()) as {
      project: { id: string }
    }
    await db.query(`UPDATE projects SET status = 'purged', purged_at = NULL WHERE id = $1`, [
      legacyPurgedProj.id,
    ])

    const bridgeAll = await bridge.listProjects({ limit: 50 })
    const allIds = bridgeAll.projects.map((p) => p.id)
    expect(allIds).toContain(openProj.id)
    expect(allIds).toContain(closedProj.id)
    expect(allIds).not.toContain(purgedProj.id)
    expect(allIds).not.toContain(legacyPurgedProj.id)

    const bridgeFiltered = await bridge.listProjects({
      status: ['open', 'completed', 'cancelled'],
      limit: 50,
    })
    const filteredIds = bridgeFiltered.projects.map((p) => p.id)
    expect(filteredIds).toContain(openProj.id)
    expect(filteredIds).toContain(closedProj.id)
    expect(filteredIds).not.toContain(purgedProj.id)
    expect(filteredIds).not.toContain(legacyPurgedProj.id)
  })
})
