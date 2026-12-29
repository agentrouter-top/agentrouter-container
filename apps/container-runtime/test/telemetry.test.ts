import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { buildBusinessSyncSnapshot, StoreBusinessSyncReporter } from '../server/business-sync.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'
import { epaySigned } from '../server/payment.ts'
import { backfillTelemetryOutbox, flushTelemetryOutbox, type TelemetrySummary } from '../server/telemetry.ts'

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
      `TRUNCATE TABLE telemetry_outbox, project_usage_reports, project_usage_conversations,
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

  // PGLiteSocketServer defaults to maxConnections=1; pin PG_POOL_MAX=1 so pg.Pool queues
  // concurrent queries instead of opening a second socket that PGlite rejects with ECONNRESET.
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) {
    if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
    else process.env.PG_POOL_MAX = prevPoolMax
    throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  }
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      try {
        await socketServer.stop()
        await pglite.close()
      } finally {
        if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
        else process.env.PG_POOL_MAX = prevPoolMax
      }
    },
  }
}

interface CapturedStoreRequest {
  method: string
  url: string
  authorization: string | undefined
  requestId: string | undefined
  body: {
    appId: string
    events: Array<Record<string, unknown>>
  }
}

async function startMockStoreServer(options: {
  handler?: (req: CapturedStoreRequest) => { status: number; body: unknown }
} = {}): Promise<{
  baseUrl: string
  requests: CapturedStoreRequest[]
  setMode: (mode: 'ok' | 'fail503') => void
  close: () => Promise<void>
}> {
  const requests: CapturedStoreRequest[] = []
  let mode: 'ok' | 'fail503' = 'ok'

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const parsed = raw ? (JSON.parse(raw) as CapturedStoreRequest['body']) : { appId: '', events: [] }
      const captured: CapturedStoreRequest = {
        method: (req.method ?? 'GET').toUpperCase(),
        url: req.url ?? '/',
        authorization: req.headers.authorization,
        requestId:
          typeof req.headers['agentrouter-request-id'] === 'string'
            ? req.headers['agentrouter-request-id']
            : undefined,
        body: parsed,
      }
      requests.push(captured)

      if (options.handler) {
        const result = options.handler(captured)
        const payload = JSON.stringify(result.body)
        res.writeHead(result.status, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        })
        res.end(payload)
        return
      }

      if (mode === 'fail503') {
        const payload = JSON.stringify({ error: 'store_temporarily_unavailable' })
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        })
        res.end(payload)
        return
      }

      const payload = JSON.stringify({
        accepted: captured.body.events.length,
        deduplicated: 0,
      })
      res.writeHead(200, {
        'Content-Type': 'application/json',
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
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    setMode: (next) => {
      mode = next
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('Container Runtime Telemetry Outbox, Summary & Push Reporting', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('parses optional telemetry config fields cleanly with safe defaults', () => {
    const baseCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_test_1',
      CONTAINER_RECIPE: 'bid-delivery-v1',
    })
    expect(baseCfg.storeTelemetryUrl).toBeNull()
    expect(baseCfg.storeTelemetryToken).toBeNull()
    expect(baseCfg.storeProjectId).toBeNull()
    expect(baseCfg.containerAppId).toBe('bid-delivery-v1')
    expect(baseCfg.executionMode).toBe('local_bridge')
    expect(baseCfg.telemetryFlushIntervalMs).toBe(15_000)

    const derivedCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_test_1',
      PUBLIC_BASE_URL: 'https://dev-app-ad-5sg5vnk2pl.agentrouter.art',
      STORE_TELEMETRY_URL: 'https://api-dev.agentrouter.page/',
      STORE_TELEMETRY_TOKEN: 'art_secret_123',
      STORE_PROJECT_ID: 'pj-pilot-01',
      EXECUTION_MODE: 'cloud_sandbox',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
    })
    expect(derivedCfg.containerAppId).toBe('ad-5sg5vnk2pl')
    expect(derivedCfg.storeTelemetryUrl).toBe('https://api-dev.agentrouter.page')
    expect(derivedCfg.storeTelemetryToken).toBe('art_secret_123')
    expect(derivedCfg.storeProjectId).toBe('pj-pilot-01')
    expect(derivedCfg.executionMode).toBe('cloud_sandbox')
    expect(derivedCfg.telemetryFlushIntervalMs).toBe(0)

    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_test_1',
        EXECUTION_MODE: 'invalid_mode',
      }),
    ).toThrow(/EXECUTION_MODE/)

    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_test_1',
        TELEMETRY_FLUSH_INTERVAL_MS: '-5',
      }),
    ).toThrow(/TELEMETRY_FLUSH_INTERVAL_MS/)
  })

  it(
    'emits accurate outbox events across lifecycle, prevents revenueFen double-counting, enforces route auth ordering, and pushes to store with backoff',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-telemetry-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const mockStore = await startMockStoreServer()
      cleanups.push(() => mockStore.close())

      const bridgeToken = 'brg_telemetry_secret'
      const adminToken = 'adm_telemetry_secret'
      const epayKey = 'epay_telemetry_key'
      const telemetryToken = 'art_pilot_token_9f2a'

      // Start unconfigured first to verify 503 telemetry_not_configured
      const unconfiguredRuntime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
      })
      const unconfiguredReportRes = await fetch(
        `${unconfiguredRuntime.baseUrl}/api/container/v1/telemetry/report`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      )
      expect(unconfiguredReportRes.status).toBe(503)
      const unconfiguredBody = (await unconfiguredReportRes.json()) as {
        error: { code: string }
      }
      expect(unconfiguredBody.error.code).toBe('telemetry_not_configured')
      await unconfiguredRuntime.close()

      // Start configured runtime (AUTH_MODE=local_account so customer session is enforced on customer routes!)
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'local_account',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        CONTAINER_APP_ID: 'ad-5sg5vnk2pl',
        EXECUTION_MODE: 'local_bridge',
        PUBLIC_BASE_URL: 'https://dev-app-ad-5sg5vnk2pl.agentrouter.art',
        EPAY_URL: 'https://epay.example.test',
        EPAY_PID: '1001',
        EPAY_KEY: epayKey,
        STORE_TELEMETRY_URL: mockStore.baseUrl,
        STORE_TELEMETRY_TOKEN: telemetryToken,
        STORE_PROJECT_ID: 'pj-pilot-001',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-tel-1' })

      // Verify summary & bridge endpoints require proper auth and work WITHOUT customer session cookie
      expect((await fetch(`${baseUrl}/api/container/v1/telemetry/summary`)).status).toBe(401)
      expect((await fetch(`${baseUrl}/api/bridge/v1/telemetry`)).status).toBe(401)
      expect(
        (
          await fetch(`${baseUrl}/api/bridge/v1/telemetry`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          })
        ).status,
      ).toBe(401)

      const summaryAdminRes = await fetch(`${baseUrl}/api/container/v1/telemetry/summary`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      expect(summaryAdminRes.status).toBe(200)
      const summaryBridgeRes = await fetch(`${baseUrl}/api/container/v1/telemetry/summary`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      })
      expect(summaryBridgeRes.status).toBe(200)

      // Register local_account customer to obtain session cookie
      const regRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tel_customer_1', password: 'password123', name: 'Customer 1' }),
      })
      expect(regRes.status).toBe(201)
      const sessionCookie = (regRes.headers.get('set-cookie') ?? '').split(';')[0]!
      const customerHeaders = (extra: Record<string, string> = {}) => ({
        Cookie: sessionCookie,
        ...extra,
      })

      // 1. Epay top-up -> topup.paid once, replay emits 0 duplicate outbox rows
      const topupOrderRes = await fetch(`${baseUrl}/api/container/v1/credits/topup-orders`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ amountYuan: 50, paymentType: 'alipay', idempotencyKey: 'topup_tel_1' }),
      })
      expect(topupOrderRes.status).toBe(201)
      const topupOrder = (await topupOrderRes.json()) as { outTradeNo: string; amountFen: number }
      expect(topupOrder.amountFen).toBe(5000)

      const notifyParams = epaySigned(
        {
          pid: '1001',
          trade_no: 'epay_tr_001',
          out_trade_no: topupOrder.outTradeNo,
          type: 'alipay',
          name: 'Credits',
          money: '50.00',
          trade_status: 'TRADE_SUCCESS',
        },
        epayKey,
      )
      const notifyUrl = `${baseUrl}/api/container/v1/payments/epay/notify?${new URLSearchParams(notifyParams).toString()}`
      expect((await fetch(notifyUrl)).status).toBe(200)
      // Replay Epay notify -> must not duplicate topup.paid
      expect((await fetch(notifyUrl)).status).toBe(200)

      // 2. Create Project #1 (consult mode with approval_gate hold -> publish -> accept)
      const proj1Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ title: 'Tender Project 1', workflowMode: 'consult' }),
      })
      expect(proj1Res.status).toBe(201)
      const { project: proj1 } = (await proj1Res.json()) as { project: { id: string } }

      // Post approval_gate card requiring credit hold = 1200
      const gateRes = await bridge.postEvent(proj1.id, {
        idempotencyKey: 'gate_1',
        payload: {
          kind: 'card',
          cardId: 'crd_gate_1',
          card: {
            type: 'approval_gate',
            title: 'Confirm Proposal',
            summary: 'Hold 1200 credits',
            scopeItems: [{ label: 'Drafting', included: true }],
            quote: { credits: 1200, currency: 'CNY', breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Reject',
          },
        },
      })
      expect(gateRes.deduplicated).toBe(false)

      // Customer approves gate (holds 1200 credits from prior topup; NOT a cash event)
      const approveRes = await fetch(`${baseUrl}/api/container/v1/projects/${proj1.id}/cards/crd_gate_1/respond`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'approve', idempotencyKey: 'resp_gate_1' }),
      })
      expect(approveRes.status).toBe(200)

      // Upload Project Space files (input + deliverable)
      const inputFileRes = await fetch(`${baseUrl}/api/container/v1/projects/${proj1.id}/files`, {
        method: 'POST',
        headers: customerHeaders({
          'X-Sandbox-Path': 'spec/tender.txt',
          'X-Sandbox-Filename': 'tender.txt',
          'X-Sandbox-Mime-Type': 'text/plain',
        }),
        body: 'Tender specification content',
      })
      expect(inputFileRes.status).toBe(201)

      const delivUpload = await bridge.uploadFile(proj1.id, {
        area: 'deliverables',
        path: 'v1/proposal.md',
        filename: 'proposal.md',
        mimeType: 'text/markdown',
        data: new TextEncoder().encode('# Proposal v1'),
      })

      // Report usage with token counts -> usage.reported (revenueFen = 0), replay emits 0 duplicates
      const usage1 = await bridge.reportUsage(proj1.id, {
        idempotencyKey: 'usage_tel_1',
        lane: 'worker',
        runner: 'claude',
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        cacheReadTokens: 500,
        outputTokens: 300,
        turnCount: 2,
      })
      expect(usage1.deduplicated).toBe(false)
      const usage1Dup = await bridge.reportUsage(proj1.id, {
        idempotencyKey: 'usage_tel_1',
        lane: 'worker',
        runner: 'claude',
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        cacheReadTokens: 500,
        outputTokens: 300,
        turnCount: 2,
      })
      expect(usage1Dup.deduplicated).toBe(true)

      // Publish deliverables (settleOnDeliverablePublish is true on bid-delivery-v1 -> settles hold)
      const pubRes = await bridge.publishDeliverables(proj1.id, {
        version: 'v1.0',
        title: 'Final Proposal',
        summary: 'Ready for review',
        files: [{ fileId: delivUpload.file.id }],
        idempotencyKey: 'pub_tel_1',
      })
      expect(pubRes.settledHold?.amountCredits).toBe(1200)
      const delivCardId = pubRes.event.payload.kind === 'card' ? pubRes.event.payload.cardId : ''
      expect(delivCardId).toBeTruthy()

      // Customer accepts deliverables -> order.completed (revenueFen = 0), replay emits 0 duplicates
      const acceptRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${proj1.id}/cards/${delivCardId}/respond`,
        {
          method: 'POST',
          headers: customerHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'accept', idempotencyKey: 'accept_tel_1' }),
        },
      )
      expect(acceptRes.status).toBe(200)
      const acceptReplay = await fetch(
        `${baseUrl}/api/container/v1/projects/${proj1.id}/cards/${delivCardId}/respond`,
        {
          method: 'POST',
          headers: customerHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'accept', idempotencyKey: 'accept_tel_1' }),
        },
      )
      expect(acceptReplay.status).toBe(200)

      // 3. Create Project #2 -> purgeProject (order.cancelled once)
      const proj2Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ title: 'Cancelled Project 2', workflowMode: 'direct' }),
      })
      expect(proj2Res.status).toBe(201)
      const { project: proj2 } = (await proj2Res.json()) as { project: { id: string } }

      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${proj2.id}/purge`, {
            method: 'DELETE',
            headers: customerHeaders(),
          })
        ).status,
      ).toBe(200)
      // Second purge must NOT emit a second order.cancelled
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${proj2.id}/purge`, {
            method: 'DELETE',
            headers: customerHeaders(),
          })
        ).status,
      ).toBe(200)

      // 4. Create Project #3 by a fresh customer (0 balance) -> devSimulatedCheckout -> order.paid with revenueFen = 1500
      const reg2Res = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tel_customer_2', password: 'password123', name: 'Customer 2' }),
      })
      expect(reg2Res.status).toBe(201)
      const sessionCookie2 = (reg2Res.headers.get('set-cookie') ?? '').split(';')[0]!

      const proj3Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: sessionCookie2, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'DevSim Project 3', workflowMode: 'consult' }),
      })
      expect(proj3Res.status).toBe(201)
      const { project: proj3 } = (await proj3Res.json()) as { project: { id: string } }

      await bridge.postEvent(proj3.id, {
        idempotencyKey: 'gate_3',
        payload: {
          kind: 'card',
          cardId: 'crd_gate_3',
          card: {
            type: 'approval_gate',
            title: 'Pay Gate 3',
            summary: 'Direct simulated checkout',
            scopeItems: [{ label: 'Work', included: true }],
            quote: { credits: 1500, currency: 'CNY', breakdown: [] },
            requireCreditHold: true,
            approveLabel: 'Approve',
            reviseLabel: 'Revise',
            rejectLabel: 'Reject',
          },
        },
      })

      const devSimRes = await fetch(
        `${baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
        {
          method: 'POST',
          headers: { Cookie: sessionCookie2, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: proj3.id,
            cardId: 'crd_gate_3',
            paymentMethod: 'wxpay',
            idempotencyKey: 'devsim_tel_3',
          }),
        },
      )
      expect(devSimRes.status).toBe(200)
      // Replay devSimulatedCheckout -> 0 duplicate outbox rows
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/payments/dev-simulated/checkout`, {
            method: 'POST',
            headers: { Cookie: sessionCookie2, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId: proj3.id,
              cardId: 'crd_gate_3',
              paymentMethod: 'wxpay',
              idempotencyKey: 'devsim_tel_3',
            }),
          })
        ).status,
      ).toBe(200)

      // Check telemetry_outbox rows before pushing
      const outboxBefore = await runtime.store.pool.query(
        `SELECT idempotency_key, event_type, external_order_id, payload, sent_at
         FROM telemetry_outbox
         ORDER BY id ASC`,
      )
      const events = outboxBefore.rows.map((r) => ({
        idempotencyKey: String(r.idempotency_key),
        eventType: String(r.event_type),
        externalOrderId: r.external_order_id ? String(r.external_order_id) : null,
        payload: r.payload as Record<string, unknown>,
      }))

      // Exact expected event types:
      // topup.paid (1), order.created (3), usage.reported (1), order.delivered (1),
      // outcome.settled (1), order.completed (1), order.cancelled (1), order.paid (1)
      expect(events.filter((e) => e.eventType === 'topup.paid')).toHaveLength(1)
      expect(events.filter((e) => e.eventType === 'order.created')).toHaveLength(3)
      expect(events.filter((e) => e.eventType === 'usage.reported')).toHaveLength(1)
      expect(events.filter((e) => e.eventType === 'order.delivered')).toHaveLength(1)
      expect(events.filter((e) => e.eventType === 'outcome.settled')).toHaveLength(1)
      expect(events.filter((e) => e.eventType === 'order.completed')).toHaveLength(1)
      expect(events.filter((e) => e.eventType === 'order.cancelled')).toHaveLength(1)
      expect(events.filter((e) => e.eventType === 'order.paid')).toHaveLength(1)

      // Revenue Double-Count Guard assertions:
      const topupEvt = events.find((e) => e.eventType === 'topup.paid')!
      expect(topupEvt.payload.revenueFen).toBe(5000)
      expect(topupEvt.payload.creditsDelta).toBe(5000)

      const orderPaidEvt = events.find((e) => e.eventType === 'order.paid')!
      expect(orderPaidEvt.payload.revenueFen).toBe(1500)
      expect(orderPaidEvt.payload.creditsDelta).toBe(1500)

      const settledEvt = events.find((e) => e.eventType === 'outcome.settled')!
      expect(settledEvt.payload.revenueFen).toBe(0)
      expect(settledEvt.payload.creditsDelta).toBe(1200)

      const completedEvt = events.find((e) => e.eventType === 'order.completed')!
      expect(completedEvt.payload.revenueFen).toBe(0)

      const usageEvt = events.find((e) => e.eventType === 'usage.reported')!
      expect(usageEvt.payload.revenueFen).toBe(0)
      expect(usageEvt.payload.inputTokens).toBe(1000)
      expect(usageEvt.payload.cacheReadTokens).toBe(500)
      expect(usageEvt.payload.outputTokens).toBe(300)
      expect(usageEvt.payload.turnCount).toBe(2)
      expect((usageEvt.payload.dimensions as Record<string, unknown>).executionMode).toBe(
        'local_bridge',
      )

      const totalRevenueFen = events.reduce((acc, e) => acc + Number(e.payload.revenueFen ?? 0), 0)
      expect(totalRevenueFen).toBe(6500) // 5000 (epay topup) + 1500 (devsim direct) = 6500, zero double-count!

      // Check GET /api/bridge/v1/telemetry & /api/container/v1/telemetry/summary
      const bridgeTelRes = await fetch(`${baseUrl}/api/bridge/v1/telemetry`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      })
      expect(bridgeTelRes.status).toBe(200)
      const bridgeTelText = await bridgeTelRes.text()
      expect(bridgeTelText).not.toContain(telemetryToken)
      const summary = JSON.parse(bridgeTelText) as TelemetrySummary
      expect(summary.recipe).toBe('bid-delivery-v1')
      expect(summary.executionMode).toBe('local_bridge')
      expect(summary.appId).toBe('ad-5sg5vnk2pl')
      expect(summary.orders.total).toBe(2) // proj1 (delivered — continuous repo) + proj3 (in_progress); proj2 was purged!
      expect(summary.orders.byStatus).toEqual({ delivered: 1, in_progress: 1 })
      expect(summary.deliveries.publishedCount).toBe(1)
      expect(summary.projectSpace.fileCount).toBe(2)
      expect(summary.projectSpace.totalBytes).toBeGreaterThan(0)
      expect(summary.outcomes).toEqual({
        heldCredits: 1500, // proj3 still held
        settledCredits: 1200, // proj1 settled
        chargedCredits: 0,
        topupPaidFen: 5000,
        topupPaidCount: 1,
      })
      expect(summary.usage).toMatchObject({
        inputTokens: 1000,
        cacheReadTokens: 500,
        outputTokens: 300,
        turnCount: 2,
        reportCount: 1,
      })
      expect(summary.outbox.pending).toBe(events.length)
      expect(summary.outbox.sent).toBe(0)
      expect(summary.outbox.lastSentAt).toBeNull()

      // 5. Simulate Store 503 failure -> verify backoff & zero token leakage & runtime remains healthy
      mockStore.setMode('fail503')
      const failReportRes = await fetch(`${baseUrl}/api/container/v1/telemetry/report`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      })
      expect(failReportRes.status).toBe(502)
      const failBody = (await failReportRes.json()) as {
        ok: boolean
        sent: number
        remaining: number
        error?: string
      }
      expect(failBody.ok).toBe(false)
      expect(failBody.sent).toBe(0)
      expect(failBody.remaining).toBe(events.length)
      expect(failBody.error).toContain('503')
      expect(failBody.error).not.toContain(telemetryToken)

      // Health check must still be 200 OK
      expect((await fetch(`${baseUrl}/api/health`)).status).toBe(200)

      // Verify attempts incremented and next_attempt_at pushed into future
      const backedOffRows = await runtime.store.pool.query(
        `SELECT attempts, next_attempt_at, last_error FROM telemetry_outbox WHERE sent_at IS NULL`,
      )
      expect(backedOffRows.rows.every((r) => Number(r.attempts) === 1)).toBe(true)
      expect(
        backedOffRows.rows.every((r) => new Date(r.next_attempt_at as string | Date).getTime() > Date.now()),
      ).toBe(true)
      expect(backedOffRows.rows.every((r) => !String(r.last_error).includes(telemetryToken))).toBe(true)

      // Immediate retry while backed off should NOT hit mockStore again
      const reqCountBeforeBackoffRetry = mockStore.requests.length
      const skippedRes = await flushTelemetryOutbox(runtime.store.pool, runtime.config)
      expect(skippedRes.ok).toBe(true)
      expect(skippedRes.sent).toBe(0)
      expect(skippedRes.remaining).toBe(events.length)
      expect(mockStore.requests.length).toBe(reqCountBeforeBackoffRetry)

      // Reset next_attempt_at to NOW() and restore mockStore to 200 OK -> flush succeeds
      await runtime.store.pool.query(`UPDATE telemetry_outbox SET next_attempt_at = NOW()`)
      mockStore.setMode('ok')

      const okReportRes = await fetch(`${baseUrl}/api/container/v1/telemetry/report`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ backfill: true }),
      })
      expect(okReportRes.status).toBe(200)
      const okReport = (await okReportRes.json()) as {
        ok: boolean
        sent: number
        deduplicated: number
        remaining: number
      }
      expect(okReport.ok).toBe(true)
      expect(okReport.sent).toBe(events.length)
      expect(okReport.remaining).toBe(0)

      // Verify mockStore received exact endpoint, Bearer token, AgentRouter-Request-Id, and appId
      const lastStoreReq = mockStore.requests[mockStore.requests.length - 1]!
      expect(lastStoreReq.method).toBe('POST')
      expect(lastStoreReq.url).toBe('/api/agentrouter/v1/projects/pj-pilot-001/telemetry')
      expect(lastStoreReq.authorization).toBe(`Bearer ${telemetryToken}`)
      expect(lastStoreReq.requestId).toMatch(/^tel_[0-9a-f]{16}$/)
      expect(lastStoreReq.body.appId).toBe('ad-5sg5vnk2pl')
      expect(lastStoreReq.body.events).toHaveLength(events.length)

      // Verify outbox summary reflects sent state
      const afterSummary = (await (
        await fetch(`${baseUrl}/api/container/v1/telemetry/summary`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json()) as TelemetrySummary
      expect(afterSummary.outbox.pending).toBe(0)
      expect(afterSummary.outbox.sent).toBe(events.length)
      expect(afterSummary.outbox.lastSentAt).not.toBeNull()

      // Verify backfill is 100% idempotent (0 new rows added when called again)
      const backfillRepeat = await backfillTelemetryOutbox(runtime.store.pool, runtime.config)
      expect(backfillRepeat.enqueued).toBe(0)
    },
  )

  it(
    'backfills pre-existing rows idempotently when telemetry_outbox starts empty',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-telemetry-backfill-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const mockStore = await startMockStoreServer()
      cleanups.push(() => mockStore.close())

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_bf_secret',
        ADMIN_TOKEN: 'adm_bf_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        STORE_TELEMETRY_URL: mockStore.baseUrl,
        STORE_TELEMETRY_TOKEN: 'art_bf_token',
        STORE_PROJECT_ID: 'pj-bf-01',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // Create a project + report usage, then clear telemetry_outbox to simulate pre-upgrade legacy rows
      const pRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'bf_user_1' },
        body: JSON.stringify({ title: 'Legacy Project', workflowMode: 'direct' }),
      })
      const { project } = (await pRes.json()) as { project: { id: string } }

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_bf_secret',
        agentId: 'agent-bf',
      })
      await bridge.reportUsage(project.id, {
        idempotencyKey: 'legacy_usage_1',
        inputTokens: 200,
        outputTokens: 100,
        turnCount: 1,
      })

      await runtime.store.pool.query(`DELETE FROM telemetry_outbox`)

      const reportRes = await fetch(`${runtime.baseUrl}/api/container/v1/telemetry/report`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer adm_bf_secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ backfill: true }),
      })
      expect(reportRes.status).toBe(200)
      const body = (await reportRes.json()) as { ok: boolean; sent: number; remaining: number }
      expect(body.ok).toBe(true)
      expect(body.sent).toBe(2) // order.created + usage.reported
      expect(body.remaining).toBe(0)
      expect(mockStore.requests).toHaveLength(1)
      expect(mockStore.requests[0]!.body.events.map((e) => e.eventType).sort()).toEqual([
        'order.created',
        'usage.reported',
      ])
    },
  )

  it(
    'preserves buildBusinessSyncSnapshot default parity (includeTrafficFields=false), handles multi-batch 400/422 _compat fallback, and does not latch on empty probe',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-bsync-compat-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_bs_compat',
        ADMIN_TOKEN: 'adm_bs_compat',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        STORE_TELEMETRY_URL: 'https://store.example.test',
        STORE_TELEMETRY_TOKEN: 'art_bs_compat_token',
        STORE_PROJECT_ID: 'pj-bs-compat',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // 1. Empty-probe non-latching: 0 customers & 0 dailyActivity -> 200 does NOT latch trafficFieldsSupported=true
      const probeReqs: Array<{ requestId: string; body: Record<string, unknown> }> = []
      let strictRejectTraffic = true
      const probeFetch: typeof fetch = async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const reqId = headers['AgentRouter-Request-Id'] ?? ''
        probeReqs.push({ requestId: reqId, body })

        if (strictRejectTraffic) {
          const customers = (body.customers as Array<Record<string, unknown>> | undefined) ?? []
          const daily = (body.dailyActivity as Array<Record<string, unknown>> | undefined) ?? []
          const hasTraffic =
            customers.some((c) => 'totalTrafficBytesIn' in c) ||
            daily.some((d) => 'trafficBytesIn' in d)
          if (hasTraffic) {
            return new Response(JSON.stringify({ error: 'unrecognized_keys' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            })
          }
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const emptyProbeReporter = new StoreBusinessSyncReporter(
        runtime.store.pool,
        runtime.config,
        { fetchImpl: probeFetch },
      )
      const emptyProbeRes = await emptyProbeReporter.syncNow({ syncMode: 'snapshot_backfill' })
      expect(emptyProbeRes.ok).toBe(true)
      expect(probeReqs).toHaveLength(1)

      // Now seed 1 project + usage + traffic, and verify emptyProbeReporter still detects HTTP 400 & falls back via _compat!
      const pRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'bs_user_1' },
        body: JSON.stringify({ title: 'Strict Compat Project', workflowMode: 'direct' }),
      })
      const { project } = (await pRes.json()) as { project: { id: string } }
      runtime.store.recordProjectTraffic(project.id, { fileBytesIn: 4096, bridgeEventsBytesOut: 1024 })
      await runtime.store.flushTrafficWrites()

      // Verify buildBusinessSyncSnapshot default (includeTrafficFields=false) omits traffic fields completely
      const defaultSnap = await buildBusinessSyncSnapshot(runtime.store.pool, runtime.config)
      expect('totalTrafficBytesIn' in defaultSnap.customers[0]!).toBe(false)
      expect('totalTrafficBytesOut' in defaultSnap.customers[0]!).toBe(false)
      expect('totalSubagentRunsCount' in defaultSnap.customers[0]!).toBe(false)
      expect('trafficBytesIn' in defaultSnap.dailyActivity[0]!).toBe(false)
      expect('trafficBytesOut' in defaultSnap.dailyActivity[0]!).toBe(false)
      expect('subagentRunsCount' in defaultSnap.dailyActivity[0]!).toBe(false)

      const trafficSnap = await buildBusinessSyncSnapshot(runtime.store.pool, runtime.config, {
        includeTrafficFields: true,
      })
      expect(trafficSnap.customers[0]!.totalTrafficBytesIn).toBe(4096)
      expect(trafficSnap.customers[0]!.totalTrafficBytesOut).toBe(1024)
      expect(trafficSnap.dailyActivity[0]!.trafficBytesIn).toBe(4096)
      expect(trafficSnap.dailyActivity[0]!.trafficBytesOut).toBe(1024)
      expect(trafficSnap.checksum).not.toBe(defaultSnap.checksum)

      // Next sync on emptyProbeReporter hits 400 on strict traffic fields -> falls back with _compat -> 200
      probeReqs.length = 0
      const postEmptyRes = await emptyProbeReporter.syncNow({ syncMode: 'incremental' })
      expect(postEmptyRes.ok).toBe(true)
      expect(probeReqs).toHaveLength(2)
      expect(probeReqs[1]!.requestId).toMatch(/_compat$/)
      expect('totalTrafficBytesIn' in ((probeReqs[1]!.body.customers as Array<Record<string, unknown>>)[0]!)).toBe(false)

      // 2. Multi-batch rollback test: seed 105 customers so buildChunkedBusinessSyncBatches emits >= 2 batches.
      // Simulate Store accepting batch 0 (customers) and rejecting batch 1 (dailyActivity or 2nd customer chunk) with HTTP 422!
      const multiSubjects = Array.from({ length: 105 }, (_, i) => `multi_cust_${i}`)
      await runtime.store.pool.query(
        `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
         VALUES ${multiSubjects.map((_, i) => `($${i + 1}, 0, 0, 'CNY', 100, NOW())`).join(', ')}
         ON CONFLICT (subject) DO NOTHING`,
        multiSubjects,
      )

      const multiReqs: Array<{ requestId: string; body: Record<string, unknown> }> = []
      const multiBatchFetch: typeof fetch = async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const reqId = headers['AgentRouter-Request-Id'] ?? ''
        multiReqs.push({ requestId: reqId, body })

        // Accept batch 0 even with traffic fields, reject batch >= 1 (e.g. dailyActivity) with 422 if traffic fields exist!
        const daily = (body.dailyActivity as Array<Record<string, unknown>> | undefined) ?? []
        const customers = (body.customers as Array<Record<string, unknown>> | undefined) ?? []
        if (daily.some((d) => 'trafficBytesIn' in d)) {
          return new Response(JSON.stringify({ error: 'strict_daily_rejected' }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        // Also verify batch 0 didn't fail; once rolled back, customers & dailyActivity both lack traffic fields
        if (reqId.endsWith('_compat')) {
          expect(customers.some((c) => 'totalTrafficBytesIn' in c)).toBe(false)
          expect(daily.some((d) => 'trafficBytesIn' in d)).toBe(false)
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const multiReporter = new StoreBusinessSyncReporter(
        runtime.store.pool,
        runtime.config,
        { fetchImpl: multiBatchFetch },
      )
      const multiRes = await multiReporter.syncNow({ syncMode: 'snapshot_backfill' })
      expect(multiRes.ok).toBe(true)
      expect(multiRes.batchesSent).toBeGreaterThanOrEqual(3)

      // Verify batch 0 + batch 1 succeeded, batch 2 (dailyActivity) returned 422, then ALL batches 0..N-1 replayed from index 0 with _compat and recomputed checksum!
      const compatReqs = multiReqs.filter((r) => r.requestId.endsWith('_compat'))
      const nonCompatReqs = multiReqs.filter((r) => !r.requestId.endsWith('_compat'))
      expect(nonCompatReqs.length).toBeGreaterThanOrEqual(2)
      expect(compatReqs.length).toBe(multiRes.batchesSent)
      expect(compatReqs[0]!.requestId).toBe(`bsync_${multiRes.sourceSeq}_0_compat`)
      expect(compatReqs[0]!.body.sourceSeq).toBe(nonCompatReqs[0]!.body.sourceSeq)
      expect(compatReqs[0]!.body.checksum).not.toBe(nonCompatReqs[0]!.body.checksum)

      // Subsequent sync within 1h cooldown skips traffic fields immediately (0 422 rejections)
      multiReqs.length = 0
      const cooldownRes = await multiReporter.syncNow({ syncMode: 'incremental' })
      expect(cooldownRes.ok).toBe(true)
      expect(multiReqs.every((r) => !r.requestId.endsWith('_compat'))).toBe(true)
      expect(
        multiReqs.every((r) => {
          const cs = (r.body.customers as Array<Record<string, unknown>> | undefined) ?? []
          const ds = (r.body.dailyActivity as Array<Record<string, unknown>> | undefined) ?? []
          return cs.every((c) => !('totalTrafficBytesIn' in c)) && ds.every((d) => !('trafficBytesIn' in d))
        }),
      ).toBe(true)
    },
  )

  it(
    'POST /projects/:id/intake-notify enforces project auth, emits idempotent fire-and-forget intake_submitted telemetry, and rate-limits spam',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-intake-notify-storage-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const mockStore = await startMockStoreServer()
      cleanups.push(() => mockStore.close())

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_intake_secret',
        ADMIN_TOKEN: 'adm_intake_secret',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'manual_release',
        STORE_TELEMETRY_URL: mockStore.baseUrl,
        STORE_TELEMETRY_TOKEN: 'art_intake_token_1234',
        STORE_PROJECT_ID: 'pj-intake-live',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // Create two distinct customer sessions via local_account registration
      const sessionA = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'intake_alice', password: 'password123', name: 'Alice' }),
      })
      expect(sessionA.status).toBe(201)
      const cookieA = sessionA.headers.get('set-cookie')?.split(';')[0] ?? ''

      const sessionB = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'intake_bob', password: 'password123', name: 'Bob' }),
      })
      expect(sessionB.status).toBe(201)
      const cookieB = sessionB.headers.get('set-cookie')?.split(';')[0] ?? ''

      // Create a manual_release project owned by customer A
      const createProjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: 'Tender Drop Alpha' }),
      })
      expect(createProjRes.status).toBe(201)
      const { project } = (await createProjRes.json()) as { project: { id: string; subject: string } }

      // 1. Unauthenticated caller -> 401
      const unauthRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batchId: 'batch-unauth', fileCount: 2, totalBytes: 100 }),
        },
      )
      expect(unauthRes.status).toBe(401)

      // 2. Cross-tenant caller (customer B) -> 403/404
      const crossTenantRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieB },
          body: JSON.stringify({ batchId: 'batch-cross', fileCount: 2, totalBytes: 100 }),
        },
      )
      expect([403, 404]).toContain(crossTenantRes.status)

      // 3. Valid intake-notify emits intake_submitted and fires background flush to Mock Store
      mockStore.requests.length = 0
      const okRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            batchId: 'batch-drop-001',
            fileCount: 7,
            totalBytes: 12_345_678,
            entry: 'concierge_drop',
          }),
        },
      )
      expect(okRes.status).toBe(202)
      expect(await okRes.json()).toEqual({
        accepted: true,
        deduplicated: false,
        batchId: 'batch-drop-001',
      })

      // Wait briefly for fire-and-forget flush to hit Mock Store
      for (let i = 0; i < 40; i += 1) {
        if (mockStore.requests.some((r) => r.body.events.some((e) => e.eventType === 'intake_submitted'))) {
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      const intakeEvents = mockStore.requests
        .flatMap((r) => r.body.events)
        .filter((e) => e.eventType === 'intake_submitted')
      expect(intakeEvents).toHaveLength(1)
      expect(intakeEvents[0]!.externalOrderId).toBe(project.id)
      expect(intakeEvents[0]!.customerRef).toBe(project.subject)
      expect(intakeEvents[0]!.dimensions).toMatchObject({
        batchId: 'batch-drop-001',
        externalProjectId: project.id,
        title: 'Tender Drop Alpha',
        fileCount: 7,
        totalBytes: 12_345_678,
        releaseMode: 'manual_release',
        entry: 'concierge_drop',
      })

      // 4. Retry with same batchId -> 202 deduplicated: true, zero extra telemetry_outbox rows
      const dupRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            batchId: 'batch-drop-001',
            fileCount: 7,
            totalBytes: 12_345_678,
          }),
        },
      )
      expect(dupRes.status).toBe(202)
      expect(await dupRes.json()).toEqual({
        accepted: true,
        deduplicated: true,
        batchId: 'batch-drop-001',
      })

      const outboxCnt = await runtime.store.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE event_type = 'intake_submitted'`,
      )
      expect(Number(outboxCnt.rows[0]?.cnt ?? 0)).toBe(1)

      // 5. Store outage does NOT block POST /intake-notify (still returns 202 immediately)
      mockStore.setMode('fail503')
      const outageRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            batchId: 'batch-drop-002',
            fileCount: 1,
            totalBytes: 512,
          }),
        },
      )
      expect(outageRes.status).toBe(202)

      // 6. Rate limiting: exceed 5 requests/minute for same (projectId, subject) -> 429
      // Already sent 3 requests for this project; send 2 more (4, 5) then 6th must return 429
      for (const id of ['batch-drop-003', 'batch-drop-004']) {
        const r = await fetch(
          `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieA },
            body: JSON.stringify({ batchId: id, fileCount: 1, totalBytes: 64 }),
          },
        )
        const rBody = await r.text()
        expect(r.status, rBody).toBe(202)
      }
      const limitedRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/intake-notify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ batchId: 'batch-drop-005', fileCount: 1, totalBytes: 64 }),
        },
      )
      expect(limitedRes.status).toBe(429)
    },
  )
})
