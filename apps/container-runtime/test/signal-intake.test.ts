import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { SUPPLY_OPS_RECIPE_V1 } from '@agentrouter-top/container-protocol/recipes'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'
import { flushApprovalCallbacks, verifyWebhookSignature } from '../server/signals.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE approval_callbacks, signal_cases, signal_deliveries,
                      telemetry_outbox, project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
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

  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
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
      if (prevPoolMax === undefined) {
        delete process.env.PG_POOL_MAX
      } else {
        process.env.PG_POOL_MAX = prevPoolMax
      }
    },
  }
}

interface CapturedCallbackRequest {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  rawBody: string
  json: Record<string, unknown>
}

async function startMockCallbackServer(
  handler?: (req: CapturedCallbackRequest) => { status: number; body: unknown },
): Promise<{
  url: string
  requests: CapturedCallbackRequest[]
  setHandler: (fn: (req: CapturedCallbackRequest) => { status: number; body: unknown }) => void
  close: () => Promise<void>
}> {
  const requests: CapturedCallbackRequest[] = []
  let activeHandler =
    handler ??
    (() => ({
      status: 200,
      body: { ok: true },
    }))

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let json: Record<string, unknown> = {}
      try {
        json = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
      } catch {
        json = {}
      }
      const captured: CapturedCallbackRequest = {
        method: (req.method ?? 'POST').toUpperCase(),
        url: req.url ?? '/',
        headers: req.headers,
        rawBody,
        json,
      }
      requests.push(captured)
      const result = activeHandler(captured)
      const payload = JSON.stringify(result.body)
      res.writeHead(result.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(payload)),
      })
      res.end(payload)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${addr.port}/callback`,
    requests,
    setHandler: (fn) => {
      activeHandler = fn
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function makeSignedSignalRequest(
  envelope: Record<string, unknown>,
  secret: string,
  overrides: {
    timestamp?: number | string
    eventIdHeader?: string
    signatureHeader?: string
    rawBodyOverride?: string
  } = {},
): {
  rawBody: string
  headers: Record<string, string>
} {
  const rawBody = overrides.rawBodyOverride ?? JSON.stringify(envelope)
  const timestamp = String(overrides.timestamp ?? Math.floor(Date.now() / 1000))
  const eventId = overrides.eventIdHeader ?? String(envelope.event_id ?? '')
  const computedSig = `sha256=${createHmac('sha256', secret)
    .update(`${timestamp}.${eventId}.${rawBody}`)
    .digest('hex')}`

  return {
    rawBody,
    headers: {
      'Content-Type': 'application/json',
      'X-AgentRouter-Event-Id': eventId,
      'X-AgentRouter-Timestamp': timestamp,
      'X-AgentRouter-Signature': overrides.signatureHeader ?? computedSig,
    },
  }
}

function makeSignalEnvelope(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  const rand = Math.random().toString(36).slice(2, 10)
  return {
    event_id: `evt_sig_${rand}`,
    event_type: 'supply.channel.degraded.v1',
    schema_version: 'v1',
    occurred_at: new Date().toISOString(),
    source: 'store-detector',
    severity: 'critical',
    subject: 'channel:101',
    dedupe_key: `supply:channel:101:missing_message_stop`,
    trace_id: `trc_${rand}`,
    payload: {
      channelId: 101,
      channelName: '上游直连-A',
      probeType: 'missing_message_stop',
      summary: '尾帧缺失 message_stop 异常',
      proposedAction: {
        actionKind: 'ops.channels.status',
        channelId: 101,
        expectedStatus: 1,
        status: 2,
      },
    },
    ...overrides,
  }
}

function extractSetCookies(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? []
  return raw.map((c) => c.split(';')[0]!).join('; ')
}

describe('Signal Webhook Intake, Coalescing, Operator Access & Outbound Callbacks', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('validates server config isolation, secret separation, and delegation override validation', () => {
    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_test',
        CONTAINER_RECIPE: 'supply-ops-v1',
        SIGNAL_WEBHOOK_SECRET: 'whsec_inbound_only',
        APPROVAL_CALLBACK_MODE: 'webhook',
        APPROVAL_CALLBACK_URL: 'https://example.com/cb',
      }),
    ).toThrow(/APPROVAL_CALLBACK_SECRET/)

    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_test',
        CONTAINER_RECIPE: 'supply-ops-v1',
        APPROVAL_CALLBACK_MODE: 'store_operator',
        APPROVAL_CALLBACK_URL: 'https://example.com/ops',
      }),
    ).toThrow(/STORE_OPERATOR_API_TOKEN/)

    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_test',
        CONTAINER_RECIPE: 'supply-ops-v1',
        DELEGATION_LEVEL_OVERRIDE: 'yolo_mode',
      }),
    ).toThrow()

    const cfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_test',
      CONTAINER_RECIPE: 'supply-ops-v1',
      SIGNAL_WEBHOOK_SECRET: 'whsec_inbound_only',
      APPROVAL_CALLBACK_MODE: 'webhook',
      APPROVAL_CALLBACK_URL: 'https://example.com/cb',
      APPROVAL_CALLBACK_SECRET: 'cbsec_outbound_only',
      OPERATOR_SUBJECTS: 'loc_alice, loc_bob',
      DELEGATION_LEVEL_OVERRIDE: 'shadow',
    })
    expect(cfg.signalIntake.webhookSecret).toBe('whsec_inbound_only')
    expect(cfg.approvalCallback.secret).toBe('cbsec_outbound_only')
    expect(cfg.operatorSubjects).toEqual(['loc_alice', 'loc_bob'])
    expect(cfg.delegationLevelOverride).toBe('shadow')

    const defJson = JSON.stringify(cfg.container)
    expect(defJson).not.toContain('whsec_inbound_only')
    expect(defJson).not.toContain('cbsec_outbound_only')
    expect(defJson).not.toContain('https://example.com/cb')
  })

  it(
    'enforces 503 unconfigured, 401 HMAC/replay checks, 400 schema checks, webhook_test, ignored patterns, idempotency & concurrent coalescing',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      // 1. Unconfigured SIGNAL_WEBHOOK_SECRET returns 503
      const unconfRuntime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_sig_1',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
      })
      const unconfRes = await fetch(`${unconfRuntime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      expect(unconfRes.status).toBe(503)
      await unconfRuntime.close()

      // 2. Configured SIGNAL_WEBHOOK_SECRET
      const webhookSecret = 'whsec_test_inbound_secret_01'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_sig_1',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'op_alice',
        SIGNAL_WEBHOOK_SECRET: webhookSecret,
      })
      cleanups.push(() => runtime.close())

      // Definition endpoint leaks no secret/url
      const defRes = await fetch(`${runtime.baseUrl}/api/container/v1/definition`)
      const defText = await defRes.text()
      expect(defRes.status).toBe(200)
      expect(defText).not.toContain(webhookSecret)

      // Missing headers -> 401
      const env1 = makeSignalEnvelope({ event_id: 'evt_missing_hdr' })
      const missingRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(env1),
      })
      expect(missingRes.status).toBe(401)

      // Invalid signature -> 401
      const badSig = makeSignedSignalRequest(env1, webhookSecret, {
        signatureHeader: `sha256=${'a'.repeat(64)}`,
      })
      const badSigRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: badSig.headers,
        body: badSig.rawBody,
      })
      expect(badSigRes.status).toBe(401)

      // Expired timestamp (+301s and -301s) -> 401
      const nowSec = Math.floor(Date.now() / 1000)
      for (const ts of [nowSec - 301, nowSec + 301]) {
        const expReq = makeSignedSignalRequest(env1, webhookSecret, { timestamp: ts })
        const expRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: expReq.headers,
          body: expReq.rawBody,
        })
        expect(expRes.status).toBe(401)
      }

      // Invalid JSON -> 400
      const badJsonReq = makeSignedSignalRequest(env1, webhookSecret, {
        rawBodyOverride: '{not-json',
      })
      const badJsonRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: badJsonReq.headers,
        body: badJsonReq.rawBody,
      })
      expect(badJsonRes.status).toBe(400)

      // Header-body event_id mismatch -> 400
      const mismatchReq = makeSignedSignalRequest(env1, webhookSecret, {
        eventIdHeader: 'evt_other',
      })
      const mismatchRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: mismatchReq.headers,
        body: mismatchReq.rawBody,
      })
      expect(mismatchRes.status).toBe(400)

      // Invalid schema_version !== 'v1' -> 400
      const badVerEnv = makeSignalEnvelope({ schema_version: 'v2' })
      const badVerReq = makeSignedSignalRequest(badVerEnv, webhookSecret)
      const badVerRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: badVerReq.headers,
        body: badVerReq.rawBody,
      })
      expect(badVerRes.status).toBe(400)

      // operator.webhook_test.v1 -> 200 test ok, 0 projects
      const testEnv = makeSignalEnvelope({
        event_id: 'evt_webhook_test_1',
        event_type: 'operator.webhook_test.v1',
        severity: 'info',
      })
      const testReq = makeSignedSignalRequest(testEnv, webhookSecret)
      const testRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: testReq.headers,
        body: testReq.rawBody,
      })
      expect(testRes.status).toBe(200)
      expect(await testRes.json()).toMatchObject({ ok: true, accepted: true, test: true })

      // Unsubscribed event_type -> 200 ignored, 0 projects
      const ignoredEnv = makeSignalEnvelope({
        event_id: 'evt_ignored_1',
        event_type: 'order.refund.requested.v1',
      })
      const ignoredReq = makeSignedSignalRequest(ignoredEnv, webhookSecret)
      const ignoredRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: ignoredReq.headers,
        body: ignoredReq.rawBody,
      })
      expect(ignoredRes.status).toBe(200)
      expect(await ignoredRes.json()).toMatchObject({
        accepted: false,
        ignored: true,
        reason: 'event_type_not_subscribed',
      })

      // Concurrent Promise.all with same dedupe_key -> exactly 1 project, occurrenceCount=5
      const dedupeKey = 'supply:channel:505:fake_streaming_ttft'
      const concurrentResponses = await Promise.all(
        Array.from({ length: 5 }, (_, idx) => {
          const env = makeSignalEnvelope({
            event_id: `evt_conc_${idx + 1}`,
            dedupe_key: dedupeKey,
            payload: { channelId: 505, probeType: 'fake_streaming_ttft', seq: idx + 1 },
          })
          const signed = makeSignedSignalRequest(env, webhookSecret)
          return fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
            method: 'POST',
            headers: signed.headers,
            body: signed.rawBody,
          })
        }),
      )
      const statuses = concurrentResponses.map((r) => r.status).sort()
      expect(statuses).toEqual([200, 200, 200, 200, 201])
      const bodies = await Promise.all(concurrentResponses.map((r) => r.json()))
      const projectIds = new Set(bodies.map((b) => b.projectId))
      expect(projectIds.size).toBe(1)
      const singleProjectId = [...projectIds][0] as string

      // event_id idempotency -> 200 duplicate: true, count stays 5
      const dupEnv = makeSignalEnvelope({
        event_id: 'evt_conc_1',
        dedupe_key: dedupeKey,
        payload: { channelId: 505, probeType: 'fake_streaming_ttft', seq: 1 },
      })
      const dupReq = makeSignedSignalRequest(dupEnv, webhookSecret)
      const dupRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: dupReq.headers,
        body: dupReq.rawBody,
      })
      expect(dupRes.status).toBe(200)
      expect(await dupRes.json()).toMatchObject({
        accepted: true,
        duplicate: true,
        eventId: 'evt_conc_1',
        projectId: singleProjectId,
      })

      // Verify project, seeded probe-signal-001.json, and signal_received actor
      const opHeaders = { 'X-Subject': 'op_alice', 'X-Subject-Name': 'Alice' }
      const projDetailRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${singleProjectId}`,
        { headers: opHeaders },
      )
      expect(projDetailRes.status).toBe(200)
      const projDetail = (await projDetailRes.json()) as {
        project: { intakeData: { signalCase: { occurrenceCount: number } } }
        files: Array<{ id: string; filename: string; area: string }>
        events: Array<{ actor: { role: string; id: string; name?: string }; payload: Record<string, unknown> }>
      }
      expect(projDetail.project.intakeData.signalCase.occurrenceCount).toBe(5)
      const probeFile = projDetail.files.find((f) => f.filename === 'probe-signal-001.json')
      expect(probeFile).toBeTruthy()
      expect(probeFile!.area).toBe('inputs')

      const dlRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${singleProjectId}/files/${probeFile!.id}/download`,
        { headers: opHeaders },
      )
      expect(dlRes.status).toBe(200)
      const downloadedJson = JSON.parse(await dlRes.text()) as { dedupeKey: string }
      expect(downloadedJson.dedupeKey).toBe(dedupeKey)

      const sigEvents = projDetail.events.filter((e) => e.payload.kind === 'signal_received')
      expect(sigEvents).toHaveLength(5)
      expect(sigEvents[0]!.actor).toEqual({
        role: 'system',
        id: 'signal_intake',
        name: '外部信号接入',
      })
    },
  )

  it(
    'enforces operator_shared guest blocking, OPERATOR_SUBJECTS allowlist, and preserves subject_only isolation',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-acl-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const webhookSecret = 'whsec_acl_test'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_acl',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'acl-session-secret',
        CONTAINER_RECIPE: 'supply-ops-v1',
        SIGNAL_WEBHOOK_SECRET: webhookSecret,
        OPERATOR_SUBJECTS: 'loc_alice',
      })
      cleanups.push(() => runtime.close())

      // Seed 1 signal case
      const env = makeSignalEnvelope({ event_id: 'evt_acl_1', dedupe_key: 'supply:channel:77:cache_drop' })
      const signed = makeSignedSignalRequest(env, webhookSecret)
      const intakeRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: signed.headers,
        body: signed.rawBody,
      })
      expect(intakeRes.status).toBe(201)
      const { projectId } = (await intakeRes.json()) as { projectId: string }

      // Guest session -> isOperator=false, blocked 403 on projects
      const guestRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      expect(guestRes.status).toBe(201)
      const guestCookie = extractSetCookies(guestRes)

      const guestMe = await (
        await fetch(`${runtime.baseUrl}/api/container/v1/me`, { headers: { Cookie: guestCookie } })
      ).json()
      expect(guestMe).toMatchObject({
        isGuest: true,
        isOperator: false,
        workspaceAccess: 'operator_shared',
      })

      const guestList = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        headers: { Cookie: guestCookie },
      })
      expect(guestList.status).toBe(403)
      expect(await guestList.json()).toMatchObject({ error: { code: 'operator_auth_required' } })

      const guestGet = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${projectId}`, {
        headers: { Cookie: guestCookie },
      })
      expect(guestGet.status).toBe(403)

      // Public self-signup is disabled on supply-ops-v1 (frontdoor.config.allowSelfSignup === false)
      const selfSignupRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'random_stranger', password: 'password123', name: 'Stranger' }),
      })
      expect(selfSignupRes.status).toBe(403)
      expect(await selfSignupRes.json()).toMatchObject({ error: { code: 'self_signup_disabled' } })

      // Admin-provisioned account bob (not in OPERATOR_SUBJECTS) -> login 200, isOperator=false, projects 403
      await runtime.store.registerLocalAccount({ username: 'bob', password: 'password123', name: 'Bob' })
      const bobLogin = await fetch(`${runtime.baseUrl}/api/container/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'password123' }),
      })
      expect(bobLogin.status).toBe(200)
      const bobCookie = extractSetCookies(bobLogin)
      const bobMe = await (
        await fetch(`${runtime.baseUrl}/api/container/v1/me`, { headers: { Cookie: bobCookie } })
      ).json()
      expect(bobMe).toMatchObject({ isGuest: false, isOperator: false })
      expect(
        (await fetch(`${runtime.baseUrl}/api/container/v1/projects`, { headers: { Cookie: bobCookie } }))
          .status,
      ).toBe(403)

      // Admin-provisioned account alice (in OPERATOR_SUBJECTS) -> login 200, isOperator=true, projects 200
      await runtime.store.registerLocalAccount({ username: 'alice', password: 'password123', name: 'Alice' })
      const aliceLogin = await fetch(`${runtime.baseUrl}/api/container/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'password123' }),
      })
      expect(aliceLogin.status).toBe(200)
      const aliceCookie = extractSetCookies(aliceLogin)
      const aliceMe = await (
        await fetch(`${runtime.baseUrl}/api/container/v1/me`, { headers: { Cookie: aliceCookie } })
      ).json()
      expect(aliceMe).toMatchObject({
        subject: 'loc_alice',
        isGuest: false,
        isOperator: true,
        isExplicitOperator: true,
        workspaceAccess: 'operator_shared',
      })
      const aliceList = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        headers: { Cookie: aliceCookie },
      })
      expect(aliceList.status).toBe(200)
      const listJson = (await aliceList.json()) as { projects: Array<{ id: string }> }
      expect(listJson.projects.map((p) => p.id)).toContain(projectId)

      // When OPERATOR_SUBJECTS is unset on operator_shared local_account runtime, even a provisioned user is denied (fail-closed)
      const dbUnset = await createTestDatabase()
      cleanups.push(() => dbUnset.close())
      const unsetRuntime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUnset.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_unset',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'unset-session-secret',
        CONTAINER_RECIPE: 'supply-ops-v1',
        SIGNAL_WEBHOOK_SECRET: webhookSecret,
      })
      cleanups.push(() => unsetRuntime.close())
      await unsetRuntime.store.registerLocalAccount({ username: 'nobody', password: 'password123' })
      const nobodyLogin = await fetch(`${unsetRuntime.baseUrl}/api/container/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'nobody', password: 'password123' }),
      })
      expect(nobodyLogin.status).toBe(200)
      const nobodyCookie = extractSetCookies(nobodyLogin)
      const nobodyMe = await (
        await fetch(`${unsetRuntime.baseUrl}/api/container/v1/me`, { headers: { Cookie: nobodyCookie } })
      ).json()
      expect(nobodyMe).toMatchObject({ isOperator: false, isExplicitOperator: false })
      expect(
        (await fetch(`${unsetRuntime.baseUrl}/api/container/v1/projects`, { headers: { Cookie: nobodyCookie } }))
          .status,
      ).toBe(403)

      // Verify subject_only recipe (bid-delivery-v1) remains untouched and allows guest
      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const bidRuntime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db2.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_bid',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'bid-session-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
      })
      cleanups.push(() => bidRuntime.close())

      const bidGuestRes = await fetch(`${bidRuntime.baseUrl}/api/container/v1/auth/guest`, {
        method: 'POST',
      })
      const bidGuestCookie = extractSetCookies(bidGuestRes)
      const bidCreateRes = await fetch(`${bidRuntime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bidGuestCookie },
        body: JSON.stringify({ title: 'Guest Bid Project', workflowMode: 'direct', intakeData: {} }),
      })
      expect(bidCreateRes.status).toBe(201)
      const bidProj = ((await bidCreateRes.json()) as { project: { id: string } }).project

      // Another user cannot see guest's subject_only project
      const otherReg = await fetch(`${bidRuntime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'charlie', password: 'password123' }),
      })
      const otherCookie = extractSetCookies(otherReg)
      const otherAccess = await fetch(`${bidRuntime.baseUrl}/api/container/v1/projects/${bidProj.id}`, {
        headers: { Cookie: otherCookie },
      })
      expect(otherAccess.status).toBe(403)
    },
  )

  it(
    'runs recovered_upstream supersede + noop, reject -> closed lifecycle, and pull-based bridge approval-receipt',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-sm-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const webhookSecret = 'whsec_state_machine'
      const bridgeToken = 'ar_brg_sm'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'loc_ops_lead',
        SIGNAL_WEBHOOK_SECRET: webhookSecret,
      })
      cleanups.push(() => runtime.close())

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: bridgeToken,
        agentId: 'ops_agent',
      })
      const opHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'loc_ops_lead' }

      // 1. Recovery noop when no open case
      const noopRec = makeSignedSignalRequest(
        makeSignalEnvelope({
          event_id: 'evt_rec_noop',
          event_type: 'supply.channel.recovered.v1',
          dedupe_key: 'supply:channel:999:cache_drop',
        }),
        webhookSecret,
      )
      const noopRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: noopRec.headers,
        body: noopRec.rawBody,
      })
      expect(noopRes.status).toBe(200)
      expect(await noopRes.json()).toMatchObject({ accepted: true, recovered: true, noOpenCase: true })

      // 2. Open case -> post approval_gate -> recover upstream -> supersedes card & blocks approve (409)
      const dedupeKey = 'supply:channel:202:system_prompt_drop'
      const deg1 = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_sm_1', dedupe_key: dedupeKey }),
        webhookSecret,
      )
      const deg1Res = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: deg1.headers,
        body: deg1.rawBody,
      })
      expect(deg1Res.status).toBe(201)
      const { projectId: proj1 } = (await deg1Res.json()) as { projectId: string }

      const cardEvt1 = await bridge.postEvent(proj1, {
        payload: {
          kind: 'card',
          cardId: 'crd_gate_rec',
          card: {
            type: 'approval_gate',
            title: '拟切换主备通道',
            summary: '请审批切换操作',
            scopeItems: [{ label: '切换渠道 #202 -> 备线 #308', included: true }],
            delegationLevel: 'approval_always',
            approvalStatus: 'pending',
          },
        },
      })
      expect(cardEvt1.event.payload.kind).toBe('card')

      const recActive = makeSignedSignalRequest(
        makeSignalEnvelope({
          event_id: 'evt_rec_active',
          event_type: 'supply.channel.recovered.v1',
          dedupe_key: dedupeKey,
        }),
        webhookSecret,
      )
      const recActiveRes = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: recActive.headers,
        body: recActive.rawBody,
      })
      expect(recActiveRes.status).toBe(200)
      expect(await recActiveRes.json()).toMatchObject({
        accepted: true,
        recovered: true,
        projectId: proj1,
      })

      const respondAfterRec = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${proj1}/cards/crd_gate_rec/respond`,
        {
          method: 'POST',
          headers: opHeaders,
          body: JSON.stringify({ action: 'approve' }),
        },
      )
      expect(respondAfterRec.status).toBe(409)
      expect(await respondAfterRec.json()).toMatchObject({ error: { code: 'recovered_upstream' } })

      // 3. New degraded signal with same dedupe_key opens a fresh project -> reject -> closed -> future signal opens fresh
      const deg2 = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_sm_2', dedupe_key: dedupeKey }),
        webhookSecret,
      )
      const deg2Res = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: deg2.headers,
        body: deg2.rawBody,
      })
      expect(deg2Res.status).toBe(201)
      const { projectId: proj2 } = (await deg2Res.json()) as { projectId: string }
      expect(proj2).not.toBe(proj1)

      await bridge.postEvent(proj2, {
        payload: {
          kind: 'card',
          cardId: 'crd_gate_rej',
          card: {
            type: 'approval_gate',
            title: '拟降级渠道 #202',
            summary: '请审批',
            scopeItems: [{ label: '维持观察', included: true }],
            approvalStatus: 'pending',
          },
        },
      })
      const rejRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${proj2}/cards/crd_gate_rej/respond`,
        {
          method: 'POST',
          headers: opHeaders,
          body: JSON.stringify({ action: 'reject', comment: '先维持现状观察' }),
        },
      )
      expect(rejRes.status).toBe(200)

      const scAfterRej = await runtime.store.pool.query(
        `SELECT status FROM signal_cases WHERE project_id = $1`,
        [proj2],
      )
      expect(scAfterRej.rows[0]?.status).toBe('closed')

      // Future degraded signal opens proj3 instead of coalescing onto cancelled proj2
      const deg3 = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_sm_3', dedupe_key: dedupeKey }),
        webhookSecret,
      )
      const deg3Res = await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
        method: 'POST',
        headers: deg3.headers,
        body: deg3.rawBody,
      })
      expect(deg3Res.status).toBe(201)
      const { projectId: proj3 } = (await deg3Res.json()) as { projectId: string }
      expect(proj3).not.toBe(proj2)

      // 4. Approve on proj3 + pull-based bridge POST /approval-receipt -> callback_sent & completed
      await bridge.postEvent(proj3, {
        payload: {
          kind: 'card',
          cardId: 'crd_gate_pull',
          card: {
            type: 'approval_gate',
            title: '切换至备线 #308',
            summary: '请审批',
            scopeItems: [{ label: '切换路由', included: true }],
            approvalStatus: 'pending',
          },
        },
      })
      const appRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${proj3}/cards/crd_gate_pull/respond`,
        {
          method: 'POST',
          headers: opHeaders,
          body: JSON.stringify({ action: 'approve', comment: '同意切换' }),
        },
      )
      expect(appRes.status).toBe(200)

      const receiptRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${proj3}/approval-receipt`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bridgeToken}`,
            'X-Agent-Id': 'ops_executor',
          },
          body: JSON.stringify({
            cardId: 'crd_gate_pull',
            status: 'callback_sent',
            receiptRef: 'op_pull_001',
          }),
        },
      )
      expect(receiptRes.status).toBe(200)
      const receiptJson = (await receiptRes.json()) as {
        project: { status: string }
        approvalStatus: string
        event: { actor: { role: string }; payload: { body: string; meta?: { callbackStatus?: string } } }
      }
      expect(receiptJson.project.status).toBe('completed')
      expect(receiptJson.approvalStatus).toBe('callback_sent')
      expect(receiptJson.event.actor.role).toBe('system')
      expect(receiptJson.event.payload.body).toContain('已回执')
      expect(receiptJson.event.payload.meta?.callbackStatus).toBe('sent')
    },
  )

  it(
    'dispatches webhook HMAC callbacks (distinct secret) and store_operator callbacks with 409 terminal failure, secret redaction, and 8-attempt abandonment',
    { timeout: 30_000 },
    async () => {
      // Part A: webhook mode
      const db1 = await createTestDatabase()
      cleanups.push(() => db1.close())
      const storageDir1 = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-cb-wh-'))
      cleanups.push(() => rm(storageDir1, { recursive: true, force: true }))
      const mockWebhook = await startMockCallbackServer()
      cleanups.push(() => mockWebhook.close())

      const inboundSecret = 'whsec_inbound_distinct'
      const outboundSecret = 'cbsec_outbound_distinct'
      const rtWebhook = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db1.databaseUrl,
        STORAGE_DIR: storageDir1,
        BRIDGE_TOKEN: 'ar_brg_cb1',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'loc_op1',
        SIGNAL_WEBHOOK_SECRET: inboundSecret,
        APPROVAL_CALLBACK_MODE: 'webhook',
        APPROVAL_CALLBACK_URL: mockWebhook.url,
        APPROVAL_CALLBACK_SECRET: outboundSecret,
        APPROVAL_CALLBACK_POLL_INTERVAL_MS: '80',
      })
      cleanups.push(() => rtWebhook.close())

      const bridge1 = new AgentBridgeClient({ baseUrl: rtWebhook.baseUrl, token: 'ar_brg_cb1', agentId: 'ops_agent_1' })
      const sig1 = makeSignedSignalRequest(makeSignalEnvelope({ event_id: 'evt_wh_1' }), inboundSecret)
      const { projectId: p1 } = (await (
        await fetch(`${rtWebhook.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sig1.headers,
          body: sig1.rawBody,
        })
      ).json()) as { projectId: string }

      await bridge1.postEvent(p1, {
        payload: {
          kind: 'card',
          cardId: 'crd_wh_gate',
          card: {
            type: 'approval_gate',
            title: '审批切换',
            summary: '请审批',
            scopeItems: [{ label: '切换线路', included: true }],
            proposedAction: { channelId: 101, expectedStatus: 1, status: 2 },
            approvalStatus: 'pending',
          },
        },
      })

      await fetch(`${rtWebhook.baseUrl}/api/container/v1/projects/${p1}/cards/crd_wh_gate/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op1' },
        body: JSON.stringify({ action: 'approve', comment: '批准通过' }),
      })

      // Wait briefly for worker nudge to complete
      for (let i = 0; i < 30 && mockWebhook.requests.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(mockWebhook.requests).toHaveLength(1)
      const whReq = mockWebhook.requests[0]!
      expect(whReq.json).toMatchObject({
        eventType: 'container.approval.decided.v1',
        projectId: p1,
        cardId: 'crd_wh_gate',
        decision: 'approved',
        operatorSubject: 'loc_op1',
        zeroSecretIsolated: true,
      })
      // Must verify with outboundSecret and MUST fail with inboundSecret
      expect(() =>
        verifyWebhookSignature({
          rawBody: whReq.rawBody,
          timestamp: String(whReq.headers['x-agentrouter-timestamp']),
          eventId: String(whReq.headers['x-agentrouter-event-id']),
          signature: String(whReq.headers['x-agentrouter-signature']),
          secret: outboundSecret,
          replayWindowSeconds: 300,
        }),
      ).not.toThrow()
      expect(() =>
        verifyWebhookSignature({
          rawBody: whReq.rawBody,
          timestamp: String(whReq.headers['x-agentrouter-timestamp']),
          eventId: String(whReq.headers['x-agentrouter-event-id']),
          signature: String(whReq.headers['x-agentrouter-signature']),
          secret: inboundSecret,
          replayWindowSeconds: 300,
        }),
      ).toThrow()

      // Wait for DB commit after callback 200
      let projAfterWh: { status: string } | null = null
      for (let i = 0; i < 30; i++) {
        const res = await fetch(`${rtWebhook.baseUrl}/api/container/v1/projects/${p1}`, {
          headers: { 'X-Subject': 'loc_op1' },
        })
        const j = (await res.json()) as {
          project: { status: string }
          events: Array<{ payload: { kind: string; body?: string; card?: { approvalStatus?: string } } }>
        }
        if (j.project.status === 'completed') {
          projAfterWh = j.project
          const gateEvt = j.events.find((e) => e.payload.kind === 'card')
          expect(gateEvt?.payload.card?.approvalStatus).toBe('callback_sent')
          const sysEvt = j.events.find(
            (e) => e.payload.kind === 'text' && e.payload.body?.includes('已回执'),
          )
          expect(sysEvt).toBeTruthy()
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(projAfterWh?.status).toBe('completed')

      // Part B: store_operator mode (200 + 409 non-retryable with secret redaction + 503 8-attempt abandon)
      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const storageDir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-cb-so-'))
      cleanups.push(() => rm(storageDir2, { recursive: true, force: true }))
      const mockStoreOp = await startMockCallbackServer()
      cleanups.push(() => mockStoreOp.close())

      const storeOpToken = 'st_admin_secret_token_do_not_leak'
      const rtStoreOp = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db2.databaseUrl,
        STORAGE_DIR: storageDir2,
        BRIDGE_TOKEN: 'ar_brg_cb2',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'loc_op2',
        SIGNAL_WEBHOOK_SECRET: inboundSecret,
        APPROVAL_CALLBACK_MODE: 'store_operator',
        APPROVAL_CALLBACK_URL: mockStoreOp.url,
        STORE_OPERATOR_API_TOKEN: storeOpToken,
        APPROVAL_CALLBACK_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => rtStoreOp.close())
      const bridge2 = new AgentBridgeClient({ baseUrl: rtStoreOp.baseUrl, token: 'ar_brg_cb2', agentId: 'ops_agent_2' })

      // 0) store_operator 200 success -> sent, resolved, completed, callback_sent, and SSE push
      mockStoreOp.setHandler(() => ({ status: 200, body: { accepted: true, operationId: 'op-200' } }))
      const sigSoOk = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_so_200', dedupe_key: 'supply:channel:300:cache_drop' }),
        inboundSecret,
      )
      const { projectId: p200 } = (await (
        await fetch(`${rtStoreOp.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sigSoOk.headers,
          body: sigSoOk.rawBody,
        })
      ).json()) as { projectId: string }

      await bridge2.postEvent(p200, {
        payload: {
          kind: 'card',
          cardId: 'crd_so_200',
          card: {
            type: 'approval_gate',
            title: '降级渠道 300',
            summary: '请审批',
            scopeItems: [{ label: '切换渠道 #300', included: true }],
            proposedAction: {
              operationId: '00000000-0000-4000-8000-000000000300',
              channelId: 300,
              expectedStatus: 1,
              status: 2,
            },
            approvalStatus: 'pending',
          },
        },
      })

      await fetch(`${rtStoreOp.baseUrl}/api/container/v1/projects/${p200}/cards/crd_so_200/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op2' },
        body: JSON.stringify({ action: 'approve' }),
      })

      for (let i = 0; i < 30; i++) {
        const cbRes = await rtStoreOp.store.pool.query(
          `SELECT status, attempts, http_status FROM approval_callbacks WHERE project_id = $1`,
          [p200],
        )
        if (cbRes.rows[0]?.status === 'sent') {
          expect(cbRes.rows[0]).toMatchObject({ status: 'sent', attempts: 1, http_status: 200 })
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      const p200Detail = (await (
        await fetch(`${rtStoreOp.baseUrl}/api/container/v1/projects/${p200}`, {
          headers: { 'X-Subject': 'loc_op2' },
        })
      ).json()) as {
        project: { status: string }
        events: Array<{ payload: { kind: string; body?: string; card?: { approvalStatus?: string } } }>
      }
      expect(p200Detail.project.status).toBe('completed')
      expect(p200Detail.events.find((e) => e.payload.kind === 'card')?.payload.card?.approvalStatus).toBe(
        'callback_sent',
      )
      expect(
        p200Detail.events.find((e) => e.payload.kind === 'text' && e.payload.body?.includes('已回执')),
      ).toBeTruthy()
      const sc200 = await rtStoreOp.store.pool.query(
        `SELECT status FROM signal_cases WHERE project_id = $1`,
        [p200],
      )
      expect(sc200.rows[0]?.status).toBe('resolved')
      mockStoreOp.requests.length = 0

      // 1) store_operator 409 non-retryable terminal failure + secret redaction
      mockStoreOp.setHandler(() => ({
        status: 409,
        body: { error: `conflict using Bearer ${storeOpToken}` },
      }))
      const sigSo1 = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_so_409', dedupe_key: 'supply:channel:301:cache_drop' }),
        inboundSecret,
      )
      const { projectId: p409 } = (await (
        await fetch(`${rtStoreOp.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sigSo1.headers,
          body: sigSo1.rawBody,
        })
      ).json()) as { projectId: string }

      await bridge2.postEvent(p409, {
        payload: {
          kind: 'card',
          cardId: 'crd_so_409',
          card: {
            type: 'approval_gate',
            title: '下线渠道 301',
            summary: '请审批',
            scopeItems: [{ label: '禁用渠道 #301', included: true }],
            proposedAction: {
              operationId: '11111111-1111-4111-8111-111111111111',
              channelId: 301,
              expectedStatus: 1,
              status: 2,
            },
            approvalStatus: 'pending',
          },
        },
      })

      await fetch(`${rtStoreOp.baseUrl}/api/container/v1/projects/${p409}/cards/crd_so_409/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op2' },
        body: JSON.stringify({ action: 'approve' }),
      })

      for (let i = 0; i < 30; i++) {
        const cbRes = await rtStoreOp.store.pool.query(
          `SELECT status, attempts, http_status, last_error FROM approval_callbacks WHERE project_id = $1`,
          [p409],
        )
        if (cbRes.rows[0]?.status === 'failed') {
          expect(cbRes.rows[0].attempts).toBe(1)
          expect(cbRes.rows[0].http_status).toBe(409)
          expect(String(cbRes.rows[0].last_error)).not.toContain(storeOpToken)
          expect(String(cbRes.rows[0].last_error)).toContain('[REDACTED]')
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(mockStoreOp.requests).toHaveLength(1)
      expect(mockStoreOp.requests[0]!.headers.authorization).toBe(`Bearer ${storeOpToken}`)
      expect(mockStoreOp.requests[0]!.json).toEqual({
        operationId: '11111111-1111-4111-8111-111111111111',
        channelId: 301,
        expectedStatus: 1,
        status: 2,
      })

      // 1b) store_operator 400 non-retryable terminal failure
      mockStoreOp.setHandler(() => ({ status: 400, body: { error: 'INVALID_REQUEST' } }))
      const sigSo400 = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_so_400', dedupe_key: 'supply:channel:303:cache_drop' }),
        inboundSecret,
      )
      const { projectId: p400 } = (await (
        await fetch(`${rtStoreOp.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sigSo400.headers,
          body: sigSo400.rawBody,
        })
      ).json()) as { projectId: string }
      await bridge2.postEvent(p400, {
        payload: {
          kind: 'card',
          cardId: 'crd_so_400',
          card: {
            type: 'approval_gate',
            title: '下线渠道 303',
            summary: '请审批',
            scopeItems: [{ label: '禁用渠道 #303', included: true }],
            proposedAction: {
              operationId: '33333333-3333-4333-8333-333333333333',
              channelId: 303,
              expectedStatus: 1,
              status: 2,
            },
            approvalStatus: 'pending',
          },
        },
      })
      await fetch(`${rtStoreOp.baseUrl}/api/container/v1/projects/${p400}/cards/crd_so_400/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op2' },
        body: JSON.stringify({ action: 'approve' }),
      })
      for (let i = 0; i < 30; i++) {
        const cbRes = await rtStoreOp.store.pool.query(
          `SELECT status, attempts, http_status FROM approval_callbacks WHERE project_id = $1`,
          [p400],
        )
        if (cbRes.rows[0]?.status === 'failed') {
          expect(cbRes.rows[0]).toMatchObject({ status: 'failed', attempts: 1, http_status: 400 })
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }

      // 2) store_operator 503 retryable -> abandoned after 8 attempts
      mockStoreOp.setHandler(() => ({ status: 503, body: { error: 'upstream_down' } }))
      const sigSo2 = makeSignedSignalRequest(
        makeSignalEnvelope({ event_id: 'evt_so_503', dedupe_key: 'supply:channel:302:cache_drop' }),
        inboundSecret,
      )
      const { projectId: p503 } = (await (
        await fetch(`${rtStoreOp.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sigSo2.headers,
          body: sigSo2.rawBody,
        })
      ).json()) as { projectId: string }

      await bridge2.postEvent(p503, {
        payload: {
          kind: 'card',
          cardId: 'crd_so_503',
          card: {
            type: 'approval_gate',
            title: '下线渠道 302',
            summary: '请审批',
            scopeItems: [{ label: '禁用渠道 #302', included: true }],
            proposedAction: {
              operationId: '22222222-2222-4222-8222-222222222222',
              channelId: 302,
              expectedStatus: 1,
              status: 2,
            },
            approvalStatus: 'pending',
          },
        },
      })
      await fetch(`${rtStoreOp.baseUrl}/api/container/v1/projects/${p503}/cards/crd_so_503/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op2' },
        body: JSON.stringify({ action: 'approve' }),
      })

      // Wait for initial attempt 1
      for (let i = 0; i < 30; i++) {
        const cbRes = await rtStoreOp.store.pool.query(
          `SELECT attempts FROM approval_callbacks WHERE project_id = $1`,
          [p503],
        )
        if (Number(cbRes.rows[0]?.attempts ?? 0) >= 1) break
        await new Promise((r) => setTimeout(r, 50))
      }

      // Fast-forward next_attempt_at and flush remaining 7 attempts -> abandoned
      for (let attempt = 2; attempt <= 8; attempt++) {
        await rtStoreOp.store.pool.query(
          `UPDATE approval_callbacks SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE project_id = $1`,
          [p503],
        )
        await flushApprovalCallbacks(rtStoreOp.store.pool, rtStoreOp.config, rtStoreOp.store)
      }
      const abandonedRow = await rtStoreOp.store.pool.query(
        `SELECT status, attempts FROM approval_callbacks WHERE project_id = $1`,
        [p503],
      )
      expect(abandonedRow.rows[0]).toMatchObject({ status: 'abandoned', attempts: 8 })
    },
  )

  it(
    'enforces shadow mode 403 block and single_rule_whitelist strict bounds & cooldown fallback',
    { timeout: 30_000 },
    async () => {
      // 1. Shadow mode blocks approve with 403 shadow_mode_read_only
      const db1 = await createTestDatabase()
      cleanups.push(() => db1.close())
      const storageDir1 = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-shadow-'))
      cleanups.push(() => rm(storageDir1, { recursive: true, force: true }))
      const inboundSecret = 'whsec_delegation_test'

      const rtShadow = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db1.databaseUrl,
        STORAGE_DIR: storageDir1,
        BRIDGE_TOKEN: 'ar_brg_shd',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'loc_op1',
        SIGNAL_WEBHOOK_SECRET: inboundSecret,
        DELEGATION_LEVEL_OVERRIDE: 'shadow',
      })
      cleanups.push(() => rtShadow.close())

      const sig = makeSignedSignalRequest(makeSignalEnvelope({ event_id: 'evt_shd_1' }), inboundSecret)
      const { projectId: pShadow } = (await (
        await fetch(`${rtShadow.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sig.headers,
          body: sig.rawBody,
        })
      ).json()) as { projectId: string }

      const brShadow = new AgentBridgeClient({ baseUrl: rtShadow.baseUrl, token: 'ar_brg_shd', agentId: 'ops_agent_shd' })
      await brShadow.postEvent(pShadow, {
        payload: {
          kind: 'card',
          cardId: 'crd_shd_1',
          card: {
            type: 'approval_gate',
            title: '影子模式门禁',
            summary: '只查不动',
            scopeItems: [{ label: '测试只读', included: true }],
            approvalStatus: 'pending',
          },
        },
      })
      const shdApprove = await fetch(
        `${rtShadow.baseUrl}/api/container/v1/projects/${pShadow}/cards/crd_shd_1/respond`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op1' },
          body: JSON.stringify({ action: 'approve' }),
        },
      )
      expect(shdApprove.status).toBe(403)
      expect(await shdApprove.json()).toMatchObject({ error: { code: 'shadow_mode_read_only' } })

      // 2. Single-Rule Whitelist bounds + cooldown fallback
      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const storageDir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-wl-'))
      cleanups.push(() => rm(storageDir2, { recursive: true, force: true }))

      const customRecipe = {
        ...SUPPLY_OPS_RECIPE_V1,
        id: 'supply-ops-wl-test',
        gatePolicy: {
          ...SUPPLY_OPS_RECIPE_V1.gatePolicy!,
          delegationLevel: 'single_rule_whitelist',
          whitelistedRules: [
            {
              ruleId: 'wl_disable_channel_101',
              eventType: 'supply.channel.degraded.v1',
              subjectPattern: 'channel:10*',
              actionKind: 'ops.channels.status',
              maxBlastRadius: 1,
              cooldownSeconds: 600,
            },
          ],
        },
      }
      const rtWl = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db2.databaseUrl,
        STORAGE_DIR: storageDir2,
        BRIDGE_TOKEN: 'ar_brg_wl',
        AUTH_MODE: 'dev_header',
        CONTAINER_DEFINITION_JSON: JSON.stringify(customRecipe),
        SIGNAL_WEBHOOK_SECRET: inboundSecret,
      })
      cleanups.push(() => rtWl.close())

      // Blast radius exceeded (2 > 1) -> falls back to approval_always
      const overBlast = makeSignedSignalRequest(
        makeSignalEnvelope({
          event_id: 'evt_wl_over_blast',
          subject: 'channel:101',
          dedupe_key: 'supply:channel:101:blast2',
          payload: { actionKind: 'ops.channels.status', blastRadius: 2 },
        }),
        inboundSecret,
      )
      const overBlastJson = (await (
        await fetch(`${rtWl.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: overBlast.headers,
          body: overBlast.rawBody,
        })
      ).json()) as { delegationLevel: string; whitelistMatched: boolean }
      expect(overBlastJson.delegationLevel).toBe('approval_always')
      expect(overBlastJson.whitelistMatched).toBe(false)

      // Within bounds -> matches whitelist
      const matchReq = makeSignedSignalRequest(
        makeSignalEnvelope({
          event_id: 'evt_wl_match_1',
          subject: 'channel:102',
          dedupe_key: 'supply:channel:102:wl',
          payload: { actionKind: 'ops.channels.status', blastRadius: 1 },
        }),
        inboundSecret,
      )
      const matchJson = (await (
        await fetch(`${rtWl.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: matchReq.headers,
          body: matchReq.rawBody,
        })
      ).json()) as { delegationLevel: string; whitelistMatched: boolean }
      expect(matchJson.delegationLevel).toBe('single_rule_whitelist')
      expect(matchJson.whitelistMatched).toBe(true)

      // Second matching event within 600s cooldown -> falls back to approval_always
      const cooldownReq = makeSignedSignalRequest(
        makeSignalEnvelope({
          event_id: 'evt_wl_cooldown_2',
          subject: 'channel:103',
          dedupe_key: 'supply:channel:103:wl',
          payload: { actionKind: 'ops.channels.status', blastRadius: 1 },
        }),
        inboundSecret,
      )
      const cooldownJson = (await (
        await fetch(`${rtWl.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: cooldownReq.headers,
          body: cooldownReq.rawBody,
        })
      ).json()) as { delegationLevel: string; whitelistMatched: boolean }
      expect(cooldownJson.delegationLevel).toBe('approval_always')
      expect(cooldownJson.whitelistMatched).toBe(false)
    },
  )

  it(
    'redacts APPROVAL_CALLBACK_URL from approval_callbacks.last_error, ProjectEvent payloads, and intakeData on terminal callback failure',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sig-url-redact-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const inboundSecret = 'whsec_url_redact_test'
      const outboundSecret = 'cbsec_url_redact_test'
      const privateCallbackUrl = 'https://internal-executor.private.local/ops/callback?token=url_leak_guard'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_redact',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'loc_op1',
        SIGNAL_WEBHOOK_SECRET: inboundSecret,
        APPROVAL_CALLBACK_MODE: 'webhook',
        APPROVAL_CALLBACK_URL: privateCallbackUrl,
        APPROVAL_CALLBACK_SECRET: outboundSecret,
        APPROVAL_CALLBACK_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const sig = makeSignedSignalRequest(makeSignalEnvelope({ event_id: 'evt_url_redact_1' }), inboundSecret)
      const { projectId } = (await (
        await fetch(`${runtime.baseUrl}/api/container/v1/signals/intake`, {
          method: 'POST',
          headers: sig.headers,
          body: sig.rawBody,
        })
      ).json()) as { projectId: string }

      const bridge = new AgentBridgeClient({ baseUrl: runtime.baseUrl, token: 'ar_brg_redact', agentId: 'ops_agent' })
      await bridge.postEvent(projectId, {
        payload: {
          kind: 'card',
          cardId: 'crd_url_redact',
          card: {
            type: 'approval_gate',
            title: '审批回调 URL 隔离校验',
            summary: '请审批',
            scopeItems: [{ label: '测试 URL 脱敏', included: true }],
            approvalStatus: 'pending',
          },
        },
      })

      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${projectId}/cards/crd_url_redact/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'loc_op1' },
        body: JSON.stringify({ action: 'approve' }),
      })

      // Force terminal abandonment via fetch throwing an error that embeds APPROVAL_CALLBACK_URL
      await runtime.store.pool.query(
        `UPDATE approval_callbacks SET attempts = 7, next_attempt_at = NOW() - INTERVAL '1 second' WHERE project_id = $1`,
        [projectId],
      )
      await flushApprovalCallbacks(runtime.store.pool, runtime.config, runtime.store, {
        fetchImpl: async () => {
          throw new Error(`connect ECONNREFUSED ${privateCallbackUrl}`)
        },
      })

      const cbRow = await runtime.store.pool.query(
        `SELECT status, last_error FROM approval_callbacks WHERE project_id = $1`,
        [projectId],
      )
      expect(cbRow.rows[0]?.status).toBe('abandoned')
      expect(String(cbRow.rows[0]?.last_error)).not.toContain('internal-executor.private.local')
      expect(String(cbRow.rows[0]?.last_error)).not.toContain('url_leak_guard')

      const projDetailRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${projectId}`, {
        headers: { 'X-Subject': 'loc_op1' },
      })
      const projDetailText = await projDetailRes.text()
      expect(projDetailText).not.toContain('internal-executor.private.local')
      expect(projDetailText).not.toContain('url_leak_guard')
    },
  )
})
