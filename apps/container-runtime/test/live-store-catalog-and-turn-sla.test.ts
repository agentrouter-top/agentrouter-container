// Regression tests for #1610 Track 2:
// 1. Live Store catalog (`?includeCatalog=1`) mapped cleanly into `/billing/plans` & `/billing/summary`
//    with 60s caching, real Store offers (`month-1..4`), real checkout URLs, and ZERO hardcoded prices.
// 2. Unclaimed-turn / zero-Watch-online SLA watchdog (`turn-sla-watchdog.ts`): deduplicated `ops.supply_alert`
//    with live SSE push + `executorOnlineCount` exposed on `/api/container/v1/me` and `/api/projects/:id`.
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { mapStoreCatalogToPlansAndEntries } from '../server/domains/billing/store-catalog-mapper.ts'
import { countOnlineExecutors, runTurnSlaSweepOnce } from '../server/domains/signals/turn-sla-watchdog.ts'
import { isBrowserSafeStoreOrigin, PlatformStoreClient } from '../server/domains/billing/platform-store-client.ts'
import { startContainerRuntime } from '../server/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function createTestDbUrl(): Promise<string> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  await server.start()
  const port = server.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  cleanups.push(async () => {
    await server.stop()
    await db.close()
    if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
    else process.env.PG_POOL_MAX = prevPoolMax
  })
  return `postgres://postgres@127.0.0.1:${port}/postgres`
}

const LIVE_STORE_OFFERS = [
  { offerId: 'month-1', revision: 'r1', title: '启航月卡', amountFen: 19900, points: 20000, days: 30, reset: 'monthly', scope: 'platform_universal', walletOverflow: true },
  { offerId: 'month-2', revision: 'r1', title: '巡航月卡', amountFen: 39900, points: 45000, days: 30, reset: 'monthly', scope: 'platform_universal', walletOverflow: true },
  { offerId: 'month-3', revision: 'r1', title: '加速月卡', amountFen: 59900, points: 75000, days: 30, reset: 'monthly', scope: 'platform_universal', walletOverflow: true },
  { offerId: 'month-4', revision: 'r1', title: '跃迁月卡', amountFen: 119900, points: 160000, days: 30, reset: 'monthly', scope: 'platform_universal', walletOverflow: true },
]

async function startStubStoreCatalogServer() {
  const appId = 'xuzhang'
  const appSecret = 'stsec_catalog_test_secret_123'
  const calls: Array<{ pathname: string; includeCatalog: boolean }> = []
  let offersToReturn: unknown[] = [...LIVE_STORE_OFFERS]

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const includeCatalog = url.searchParams.get('includeCatalog') === '1'
    calls.push({ pathname: url.pathname, includeCatalog })
    const account = decodeURIComponent(url.pathname.split('/').slice(-2, -1)[0] ?? 'acc_unknown')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        schemaVersion: '2.0',
        appId,
        account,
        accountOpened: account !== 'acc_catalog_probe',
        accountStatus: account !== 'acc_catalog_probe' ? 'ok' : 'not_opened',
        currency: 'CNY',
        pointsPerYuan: 100,
        quotaUnitsPerPoint: 5000,
        wallet: { balancePoints: 500, exactBalancePoints: 500, quotaUnits: 2_500_000 },
        pools: [],
        activePlan: null,
        dailyAppBurn: { dayKey: '2026-12-29', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
        ...(includeCatalog ? { catalog: offersToReturn } : {}),
        fetchedAt: new Date().toISOString(),
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    appId,
    appSecret,
    calls,
    setOffers: (next: unknown[]) => { offersToReturn = next },
  }
}

describe('Live Store Catalog + Unclaimed-Turn / Executor-Offline SLA Watchdog (#1610)', () => {
  it('maps live Store FulfillableOffer DTOs cleanly with sorted tiers and real checkout URLs', () => {
    const mapped = mapStoreCatalogToPlansAndEntries([...LIVE_STORE_OFFERS].reverse(), {
      creditsPerYuan: 100,
      checkoutBuilder: (offerId, revision) => `https://api.agentrouter.top/plans?offerId=${offerId}&revision=${revision}`,
    })
    expect(mapped.source).toBe('store_live')
    expect(mapped.plans.map((p) => p.id)).toEqual(['month-1', 'month-2', 'month-3', 'month-4'])
    expect(mapped.plans.map((p) => p.label)).toEqual(['启航月卡', '巡航月卡', '加速月卡', '跃迁月卡'])
    expect(mapped.plans.map((p) => p.monthlyPrice)).toEqual([199, 399, 599, 1199])
    expect(mapped.plans.map((p) => p.priceFen)).toEqual([19900, 39900, 59900, 119900])
    expect(mapped.plans[0]?.checkoutUrl).toBe('https://api.agentrouter.top/plans?offerId=month-1&revision=r1')
    expect(mapped.planCatalog).toHaveLength(4)
  })

  it('serves live Store offers in GET /billing/plans and /billing/summary (cached 60s) when BILLING_AUTHORITY_MODE=platform_shared', async () => {
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-store-cat-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const storeStub = await startStubStoreCatalogServer()

    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: 'ar_brg_cat_test_tok',
      BILLING_AUTHORITY_MODE: 'platform_shared',
      CONTAINER_APP_ID: storeStub.appId,
      STORE_BILLING_BASE_URL: storeStub.baseUrl,
      STORE_BILLING_APP_SECRET: storeStub.appSecret,
      STORE_BILLING_CHECKOUT_ORIGIN: 'https://api.agentrouter.top',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    // 1. Unauthenticated GET /billing/plans fetches ?includeCatalog=1 via acc_catalog_probe and returns all 4 real Store offers
    const plansRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/plans`)
    expect(plansRes.status).toBe(200)
    const plansJson = (await plansRes.json()) as {
      catalogSource: string
      storeCheckout?: { planOffersUrl: string; planOrdersApiUrl: string; topUpsOffersUrl: string; checkoutUrl: string; topUpUrl: string }
      plans: Array<{ id: string; label: string; monthlyPrice: number; checkoutUrl?: string }>
      planCatalog: Array<{ planId: string; priceFen: number }>
    }
    expect(plansJson.catalogSource).toBe('store_live')
    expect(plansJson.plans.map((p) => [p.id, p.label, p.monthlyPrice])).toEqual([
      ['month-1', '启航月卡', 199],
      ['month-2', '巡航月卡', 399],
      ['month-3', '加速月卡', 599],
      ['month-4', '跃迁月卡', 1199],
    ])
    expect(plansJson.plans[0]?.checkoutUrl).toContain('https://api.agentrouter.top/plans')
    expect(plansJson.plans[0]?.checkoutUrl).toContain('offerId=month-1')
    expect(plansJson.planCatalog).toHaveLength(4)
    // DESK-3: public storeCheckout URLs must derive from checkoutOrigin, NEVER server-internal STORE_BILLING_BASE_URL
    expect(plansJson.storeCheckout).toBeTruthy()
    for (const urlVal of Object.values(plansJson.storeCheckout!)) {
      expect(urlVal).toMatch(/^https:\/\/api\.agentrouter\.top\//)
      expect(urlVal).not.toContain(storeStub.baseUrl)
    }

    const catalogCallsAfterFirst = storeStub.calls.filter((c) => c.includeCatalog).length
    expect(catalogCallsAfterFirst).toBe(1)

    // 2. Authenticated GET /billing/summary reuses warm 60s catalog cache (0 extra ?includeCatalog=1 calls!)
    const summaryRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/summary`, {
      headers: { 'X-Subject': 'alice' },
    })
    expect(summaryRes.status).toBe(200)
    const summaryJson = (await summaryRes.json()) as {
      catalogSource: string
      storeCheckout?: { planOffersUrl: string; planOrdersApiUrl: string; topUpsOffersUrl: string; checkoutUrl: string; topUpUrl: string }
      monthlyPlans: Array<{ id: string; monthlyPrice: number }>
    }
    expect(summaryJson.catalogSource).toBe('store_live')
    expect(summaryJson.monthlyPlans.map((p) => p.id)).toEqual(['month-1', 'month-2', 'month-3', 'month-4'])
    expect(storeStub.calls.filter((c) => c.includeCatalog).length).toBe(1)
    expect(summaryJson.storeCheckout).toBeTruthy()
    for (const urlVal of Object.values(summaryJson.storeCheckout!)) {
      expect(urlVal).toMatch(/^https:\/\/api\.agentrouter\.top\//)
      expect(urlVal).not.toContain(storeStub.baseUrl)
    }

    // DESK-3 defense-in-depth: internal Docker hostnames never leak when checkoutOrigin is unset
    expect(isBrowserSafeStoreOrigin('http://store-control-production:8080')).toBe(false)
    expect(isBrowserSafeStoreOrigin('http://10.0.0.5:8080')).toBe(false)
    expect(isBrowserSafeStoreOrigin('http://store.internal:8080')).toBe(false)
    expect(isBrowserSafeStoreOrigin('https://api.agentrouter.top')).toBe(true)
    expect(isBrowserSafeStoreOrigin('http://127.0.0.1:43210')).toBe(true)
    const internalOnly = new PlatformStoreClient({
      baseUrl: 'http://store-control-production:8080',
      appId: 'xuzhang',
      appSecret: 'test-secret',
    })
    expect(internalOnly.buildPublicCheckoutLinks()).toBeNull()
  })

  it('emits deduplicated ops.supply_alert on stalled/unclaimed customer turns and exposes executorOnlineCount on /me & /projects/:id', async () => {
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-turn-sla-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: 'ar_brg_sla_test_tok',
      OPERATOR_TOKEN: 'ar_op_sla_test_tok',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    // 1. Initially 0 online executors -> exposed on /me and /projects/:id
    const me0 = (await (await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'alice' } })).json()) as {
      executorOnlineCount: number
    }
    expect(me0.executorOnlineCount).toBe(0)

    const createRes = await fetch(`${rt.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: 'Stalled Turn Test' }),
    })
    expect(createRes.status).toBe(201)
    const projectId = ((await createRes.json()) as { project: { id: string } }).project.id

    const detail0 = (await (
      await fetch(`${rt.baseUrl}/api/projects/${projectId}`, { headers: { 'X-Subject': 'alice' } })
    ).json()) as { executorOnlineCount: number }
    expect(detail0.executorOnlineCount).toBe(0)

    // 2. Post customer "你好" message -> immediately NOT stalled (0s < 45s)
    const msgRes = await fetch(`${rt.baseUrl}/api/projects/${projectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ body: '你好' }),
    })
    expect(msgRes.status).toBe(201)
    const msgSeq = ((await msgRes.json()) as { event: { seq: number } }).event.seq

    const sweepEarly = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
    })
    expect(sweepEarly.stalledCount).toBe(0)
    expect(sweepEarly.emittedCount).toBe(0)

    // 3. Fast-forward sweep clock by +60s -> emits strictly 1 critical ops.supply_alert (executor_offline) + pushes live SSE event
    const livePushed: Array<Record<string, unknown>> = []
    rt.store.eventsBus.on('platform_signal', (sig: Record<string, unknown>) => livePushed.push(sig))

    const futureNow = new Date(Date.now() + 60_000)
    const sweep1 = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
      now: futureNow,
    })
    expect(sweep1.executorOnlineCount).toBe(0)
    expect(sweep1.stalledCount).toBe(1)
    expect(sweep1.emittedCount).toBe(1)
    expect(livePushed).toHaveLength(1)
    expect(livePushed[0]).toMatchObject({
      topic: 'ops.supply_alert',
      severity: 'critical',
      projectId,
      idempotencyKey: `turn_stalled:${projectId}:${msgSeq}`,
    })

    // 4. Second sweep for the exact same customer message deduplicates cleanly (0 duplicate alerts!)
    const sweep2 = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
      now: new Date(futureNow.getTime() + 15_000),
    })
    expect(sweep2.emittedCount).toBe(0)
    expect(sweep2.deduplicatedCount).toBe(1)
    expect(livePushed).toHaveLength(1)

    // 5. Register an online executor heartbeat -> executorOnlineCount becomes 1 on /me and /projects/:id
    await rt.store.pool.query(
      `INSERT INTO bridge_executors (executor_id, last_seen_at, active_runs, max_concurrent, status, updated_at)
       VALUES ('watch-host-1', NOW(), 0, 3, 'online', NOW())`,
    )
    expect(await countOnlineExecutors(rt.store.pool, 90_000)).toBe(1)
    const me1 = (await (await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'alice' } })).json()) as {
      executorOnlineCount: number
    }
    expect(me1.executorOnlineCount).toBe(1)

    // 6. Once agent replies after customerSeq, turn is no longer reported as stalled
    await rt.store.pool.query(
      `INSERT INTO project_events (id, project_id, actor_role, actor_id, actor_name, payload)
       VALUES ('evt_agent_reply_1', $1, 'agent', 'frontdesk', '主协作者', '{"kind":"text","text":"您好，已收到"}'::jsonb)`,
      [projectId],
    )
    const sweepResolved = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
      now: new Date(futureNow.getTime() + 30_000),
    })
    expect(sweepResolved.stalledCount).toBe(0)
  })

  it('suppresses 45s turn_stalled false alarms while Watch holds an active post-message lease (PR #294 slimming), yet alerts on stale pre-message leases, offline executors, or >300s hung runs', async () => {
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-turn-sla-active-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'ar_brg_sla_active_tok'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: 'ar_op_sla_active_tok',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    // Create 2 projects: one actively claimed AFTER customer message, one with a stale lease claimed BEFORE customer message
    const createActive = await fetch(`${rt.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: 'Active 70s Multi-Step Turn' }),
    })
    expect(createActive.status).toBe(201)
    const activeProjectId = ((await createActive.json()) as { project: { id: string } }).project.id

    const createStale = await fetch(`${rt.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'bob' },
      body: JSON.stringify({ title: 'Stale Pre-Message Lease Turn' }),
    })
    expect(createStale.status).toBe(201)
    const staleProjectId = ((await createStale.json()) as { project: { id: string } }).project.id

    // Register an online Watch executor
    await rt.store.pool.query(
      `INSERT INTO bridge_executors (executor_id, last_seen_at, active_runs, max_concurrent, status, updated_at)
       VALUES ('watch-prod-1', NOW(), 1, 6, 'online', NOW())`,
    )

    // Stale scenario: claimed 10s BEFORE customer message, then worker stopped renewing for this turn
    await rt.store.pool.query(
      `UPDATE projects
       SET claimed_by = 'old-worker',
           lease_expires_at = NOW() + INTERVAL '5 minutes',
           last_executor_seen_at = NOW() - INTERVAL '10 seconds'
       WHERE id = $1`,
      [staleProjectId],
    )

    // Customers send messages on both projects
    const msgActive = await fetch(`${rt.baseUrl}/api/projects/${activeProjectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ body: '请帮我分析整套标书并重构章节结构' }),
    })
    expect(msgActive.status).toBe(201)

    const msgStale = await fetch(`${rt.baseUrl}/api/projects/${staleProjectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'bob' },
      body: JSON.stringify({ body: '有人在吗？' }),
    })
    expect(msgStale.status).toBe(201)
    const staleMsgSeq = ((await msgStale.json()) as { event: { seq: number } }).event.seq

    // Watch claims activeProjectId right AFTER customer message (writes ZERO intermediate project_events!)
    const claimRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${activeProjectId}/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({
        agentId: 'prod-desk-team',
        workerId: 'watch-prod-1',
        leaseTtlSeconds: 600,
        activeRuns: 1,
        maxConcurrent: 6,
      }),
    })
    expect(claimRes.status).toBe(200)

    const livePushed: Array<Record<string, unknown>> = []
    rt.store.eventsBus.on('platform_signal', (sig: Record<string, unknown>) => livePushed.push(sig))

    // Sweep at +65s (simulating 65s cold-start/multi-step inference after PR #294):
    // - activeProjectId MUST NOT fire a false turn_stalled alert!
    // - staleProjectId MUST STILL fire turn_stalled (its last_executor_seen_at predates customer_at)!
    const t65 = new Date(Date.now() + 65_000)
    const sweep65 = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
      activeRunStalledThresholdMs: 300_000,
      now: t65,
    })
    expect(sweep65.executorOnlineCount).toBe(1)
    expect(sweep65.stalledCount).toBe(1)
    expect(sweep65.emittedCount).toBe(1)
    expect(livePushed).toHaveLength(1)
    expect(livePushed[0]).toMatchObject({
      projectId: staleProjectId,
      severity: 'high',
      idempotencyKey: `turn_stalled:${staleProjectId}:${staleMsgSeq}`,
    })

    // Sweep at +310s (genuinely hung inference even with active lease still held):
    // - activeProjectId MUST now alert with activelyClaimed=true!
    const t310 = new Date(Date.now() + 310_000)
    const sweep310 = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
      activeRunStalledThresholdMs: 300_000,
      now: t310,
    })
    expect(sweep310.stalledCount).toBe(2)
    expect(sweep310.emittedCount).toBe(1)
    const hungAlert = livePushed.find((s) => s.projectId === activeProjectId)
    expect(hungAlert).toBeTruthy()
    expect(hungAlert?.severity).toBe('high')
    expect((hungAlert?.payload as Record<string, unknown>)?.activelyClaimed).toBe(true)

    // Offline executor check: when online executors drop to 0, even a fresh claimed turn alerts at +60s as critical executor_offline
    const createOffline = await fetch(`${rt.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'carol' },
      body: JSON.stringify({ title: 'Offline Executor Turn' }),
    })
    const offlineProjectId = ((await createOffline.json()) as { project: { id: string } }).project.id
    await fetch(`${rt.baseUrl}/api/projects/${offlineProjectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'carol' },
      body: JSON.stringify({ body: '请处理这份文件' }),
    })
    await rt.store.pool.query(
      `UPDATE projects
       SET claimed_by = 'prod-desk-team',
           lease_expires_at = NOW() + INTERVAL '5 minutes',
           last_executor_seen_at = NOW() + INTERVAL '1 second'
       WHERE id = $1`,
      [offlineProjectId],
    )
    await rt.store.pool.query(`UPDATE bridge_executors SET status = 'offline'`)
    await rt.store.pool.query(`UPDATE watch_workers SET status = 'offline'`)

    const sweepOffline = await runTurnSlaSweepOnce({
      pool: rt.store.pool,
      eventsBus: rt.store.eventsBus,
      stalledThresholdMs: 45_000,
      activeRunStalledThresholdMs: 300_000,
      now: new Date(Date.now() + 65_000),
    })
    const offlineAlert = livePushed.find((s) => s.projectId === offlineProjectId)
    expect(sweepOffline.executorOnlineCount).toBe(0)
    expect(offlineAlert?.severity).toBe('critical')
    expect((offlineAlert?.payload as Record<string, unknown>)?.kind).toBe('executor_offline')
  })
})
