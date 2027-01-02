// Real Contract Tests for PR C (P1 Stability & Operator Discovery API):
//   1. claimProject commits PG transaction & releases FOR UPDATE row lock strictly BEFORE ctx.enrichProjectRows.
//   2. sse-stream.ts shares one 5s single-flight executor-liveness cache across concurrent SSE tabs.
//   3. GET /api/operator/v1/users?q=&limit= & GET /api/operator/v1/projects?subject=&status=&limit=
//      (strict AR_OPERATOR_TOKEN auth, zero password_hash/secret leak, wildcard escaping, pagination)
//      + real OperatorControlPlaneClient discovery & signal list/reply/ack end-to-end!
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
  OperatorProjectsListResponseSchema,
  OperatorUsersListResponseSchema,
} from '@agentrouter-top/container-protocol'
import { OperatorControlPlaneClient } from '../../../packages/agent-bridge/src/operator-client.ts'
import { claimProject } from '../server/domains/projects/repo/claim-project.ts'
import { getCachedExecutorLivenessSnapshot, openSseStream } from '../server/routes/streaming/sse-stream.ts'
import { startContainerRuntime } from '../server/index.ts'
import type { RouteContext } from '../server/routes/helpers.ts'

async function createTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGlite socket conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

describe('P1 Stability & Operator Discovery API', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('claimProject commits PG transaction & releases FOR UPDATE lock strictly BEFORE ctx.enrichProjectRows', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-claim-lock-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_claim_lock',
      OPERATOR_TOKEN: 'ar_op_claim_lock',
      AUTH_MODE: 'dev_header',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    const { project: created } = await runtime.store.createProject('usr_lock_check', {
      title: 'Lock Ordering Check',
      kind: 'space',
    })

    // Access the store's domain context through a targeted wrapper around enrichProjectRows
    // to prove: (1) no PoolClient (tx) is passed to enrichProjectRows, (2) with PG_POOL_MAX=1,
    // the transaction has already committed and returned the sole connection to the pool BEFORE
    // enrichProjectRows starts (calling pool.query inside tx would deadlock!), and (3) a fresh
    // SELECT ... FOR UPDATE NOWAIT immediately observes the committed claim & acquires the lock.
    let enrichCalledWithQueryable: unknown = 'UNSET'
    let poolIdleCountDuringEnrich = -1
    let rowVisibleOutsideTx: { claimed_by: string | null; status: string } | null = null

    const domainsCtx = (
      runtime.store as unknown as {
        projectsDomain: { ctx: Parameters<typeof claimProject>[0] }
      }
    ).projectsDomain.ctx

    const wrappedCtx: Parameters<typeof claimProject>[0] = {
      ...domainsCtx,
      enrichProjectRows: async (rows, queryable, balanceOverrides) => {
        enrichCalledWithQueryable = queryable
        poolIdleCountDuringEnrich = runtime.store.pool.idleCount
        // Because PG_POOL_MAX=1 and the tx has already committed + released its client,
        // executing FOR UPDATE NOWAIT via ctx.pool succeeds immediately and observes committed state!
        const check = await runtime.store.pool.query<{ claimed_by: string | null; status: string }>(
          `SELECT claimed_by, status FROM projects WHERE id = $1 FOR UPDATE NOWAIT`,
          [created.id],
        )
        rowVisibleOutsideTx = check.rows[0] ?? null
        return domainsCtx.enrichProjectRows(rows, queryable, balanceOverrides)
      },
    }

    const claimed = await claimProject(wrappedCtx, new Map(), created.id, {
      agentId: 'watch-lock-test',
      workerId: 'wk-lock-1',
      leaseTtlSeconds: 180,
    })

    expect(claimed.project.id).toBe(created.id)
    expect(claimed.project.claimedBy).toBe('watch-lock-test')
    expect(claimed.project.status).toBe('claimed')
    expect(claimed.workerId).toBe('wk-lock-1')
    expect(enrichCalledWithQueryable).toBeUndefined()
    expect(poolIdleCountDuringEnrich).toBeGreaterThanOrEqual(1)
    expect(rowVisibleOutsideTx).toEqual({ claimed_by: 'watch-lock-test', status: 'claimed' })
  })

  it('sse-stream.ts shares one 5s single-flight executor-liveness cache across concurrent tabs', async () => {
    const fakePoolA = {} as Pool
    const fakePoolB = {} as Pool

    let fetchCalls = 0
    let resolvePending!: (v: {
      executorOnlineCount: number
      executorOnline: boolean
      lastExecutorHeartbeatAt: string | null
    }) => void
    const pendingFetch = () =>
      new Promise<{
        executorOnlineCount: number
        executorOnline: boolean
        lastExecutorHeartbeatAt: string | null
      }>((resolve) => {
        fetchCalls += 1
        resolvePending = resolve
      })

    // 1. 10 concurrent SSE tabs hitting a cold cache coalesce onto 1 single-flight DB query
    const pAll = Array.from({ length: 10 }, () =>
      getCachedExecutorLivenessSnapshot(fakePoolA, 90_000, {
        nowMs: 1_000,
        cacheTtlMs: 5_000,
        fetchSnapshot: pendingFetch,
      }),
    )
    expect(fetchCalls).toBe(1)
    resolvePending({
      executorOnlineCount: 2,
      executorOnline: true,
      lastExecutorHeartbeatAt: '2027-01-02T11:00:00.000Z',
    })
    const snaps = await Promise.all(pAll)
    expect(snaps).toHaveLength(10)
    expect(snaps.every((s) => s.executorOnlineCount === 2 && s.executorOnline)).toBe(true)

    // 2. Hit within 5s window -> zero new DB queries
    const cached = await getCachedExecutorLivenessSnapshot(fakePoolA, 90_000, {
      nowMs: 5_999,
      cacheTtlMs: 5_000,
      fetchSnapshot: async () => {
        fetchCalls += 1
        return { executorOnlineCount: 99, executorOnline: true, lastExecutorHeartbeatAt: null }
      },
    })
    expect(fetchCalls).toBe(1)
    expect(cached.executorOnlineCount).toBe(2)

    // 3. After 5s expiry -> refreshes cleanly
    const refreshed = await getCachedExecutorLivenessSnapshot(fakePoolA, 90_000, {
      nowMs: 6_001,
      cacheTtlMs: 5_000,
      fetchSnapshot: async () => {
        fetchCalls += 1
        return { executorOnlineCount: 3, executorOnline: true, lastExecutorHeartbeatAt: null }
      },
    })
    expect(fetchCalls).toBe(2)
    expect(refreshed.executorOnlineCount).toBe(3)

    // 4. Separate Pool does not cross-contaminate, and errors do not poison cache
    let errAttempts = 0
    await expect(
      getCachedExecutorLivenessSnapshot(fakePoolB, 90_000, {
        nowMs: 10_000,
        fetchSnapshot: async () => {
          errAttempts += 1
          throw new Error('transient pg error')
        },
      }),
    ).rejects.toThrow('transient pg error')

    const recovered = await getCachedExecutorLivenessSnapshot(fakePoolB, 90_000, {
      nowMs: 10_050,
      fetchSnapshot: async () => {
        errAttempts += 1
        return { executorOnlineCount: 1, executorOnline: true, lastExecutorHeartbeatAt: null }
      },
    })
    expect(errAttempts).toBe(2)
    expect(recovered.executorOnlineCount).toBe(1)

    // 5. Live openSseStream keepalive across 3 concurrent tabs fires only 1 liveness query per 5s window
    let livenessSqlCount = 0
    const mockPool = {
      query: async (sql: string) => {
        if (sql.includes('watch_workers') || sql.includes('bridge_executors')) {
          livenessSqlCount += 1
          return { rows: [{ online_cnt: 1, last_heartbeat_at: new Date().toISOString() }] }
        }
        return { rows: [] }
      },
    } as unknown as Pool

    const sseCleanups = new Set<() => void>()
    const fakeCtx = {
      config: {
        sseKeepaliveIntervalMs: 30,
        ssePollIntervalMs: 60_000,
        executorOnlineTtlMs: 90_000,
        autoReleaseSubjects: [],
      },
      store: {
        pool: mockPool,
        eventsBus: new EventEmitter(),
        getEvents: async () => ({ events: [], lastSeq: 0, hasMore: false }),
        recordProjectTraffic: () => {},
        registerDeferredTrafficFlush: () => () => {},
      },
      activeSseCleanups: sseCleanups,
      getBuildHash: () => 'test-hash',
    } as unknown as RouteContext

    const responses: Array<{ frames: string[]; end: () => void }> = []
    for (let i = 0; i < 3; i += 1) {
      const req = new EventEmitter() as unknown as IncomingMessage
      const frames: string[] = []
      const resEmitter = new EventEmitter()
      const res = Object.assign(resEmitter, {
        writableEnded: false,
        destroyed: false,
        writableLength: 0,
        writeHead: () => res,
        write: (chunk: string) => {
          frames.push(String(chunk))
          return true
        },
        end: () => {
          ;(res as { writableEnded: boolean }).writableEnded = true
        },
      }) as unknown as ServerResponse
      responses.push({ frames, end: () => req.emit('close') })
      openSseStream(
        fakeCtx,
        'prj_sse_cache',
        0,
        req,
        res,
        undefined,
        'auto',
        undefined,
        true,
        {
          executorOnlineCount: 1,
          executorOnline: true,
          lastExecutorHeartbeatAt: null,
          lastTurnProgressAt: null,
        },
      )
    }

    await new Promise((r) => setTimeout(r, 110))
    for (const r of responses) r.end()

    // 3 tabs × ~3 keepalive ticks = ~9 ticks, yet shared 5s cache triggers strictly 1 PG query!
    expect(livenessSqlCount).toBe(1)
    for (const r of responses) {
      expect(r.frames.some((f) => f.includes('event: executor_status'))).toBe(true)
    }
  })

  it('GET /api/operator/v1/users & /projects + OperatorControlPlaneClient discovery & signal triage E2E', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-disc-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const opToken = 'ar_op_discovery_tok'
    const bridgeToken = 'ar_brg_discovery_tok'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: opToken,
      AUTH_MODE: 'dev_header',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    // Seed local customer accounts (verifying password_hash is NEVER leaked), projects, and credits
    await runtime.store.pool.query(
      `INSERT INTO customer_accounts (subject, username, display_name, password_hash)
       VALUES
         ('usr_luo_1', 'luo_yc', '罗宜超', 'salt:super_secret_hash_do_not_leak'),
         ('usr_bob_2', 'bob_dev', 'Bob Builder', 'salt:bob_secret_hash_do_not_leak')`,
    )
    await runtime.store.pool.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits)
       VALUES ('usr_luo_1', 2500, 100), ('gst_guest_9', 50, 0)
       ON CONFLICT (subject) DO UPDATE SET balance_credits = EXCLUDED.balance_credits, held_credits = EXCLUDED.held_credits`,
    )

    const { project: p1 } = await runtime.store.createProject('usr_luo_1', {
      title: 'WeChat Quote Workspace',
      kind: 'space',
    })
    const { project: p2 } = await runtime.store.createProject('usr_luo_1', {
      title: 'Archived Tender Draft',
      kind: 'space',
    })
    await runtime.store.archiveProject(p2.id, {
      subject: 'usr_luo_1',
      isGuest: false,
      isOperator: false,
      isExplicitOperator: false,
    })
    const { project: p3 } = await runtime.store.createProject('usr_bob_2', {
      title: 'Bronze Empire RTS',
      kind: 'space',
    })
    await runtime.store.claimProject(p3.id, { agentId: 'watch-eu', leaseTtlSeconds: 180 })

    // Security gates: unauthenticated -> 401, BRIDGE_TOKEN -> 403
    for (const ep of ['/api/operator/v1/users', '/api/operator/v1/projects']) {
      const noAuth = await fetch(`${runtime.baseUrl}${ep}`)
      expect(noAuth.status).toBe(401)
      expect(noAuth.headers.get(OPERATOR_PROTOCOL_VERSION_HEADER)).toBe(
        OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
      )
      expect(noAuth.headers.get('cache-control')).toBe('private, no-store')

      const brgRes = await fetch(`${runtime.baseUrl}${ep}`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      })
      expect(brgRes.status).toBe(403)
    }

    // Direct HTTP: GET /api/operator/v1/users (zero password_hash leak)
    const usersRawRes = await fetch(`${runtime.baseUrl}/api/operator/v1/users`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(usersRawRes.status).toBe(200)
    const usersRawText = await usersRawRes.text()
    expect(usersRawText).not.toContain('super_secret_hash_do_not_leak')
    expect(usersRawText).not.toContain('bob_secret_hash_do_not_leak')
    const usersParsed = OperatorUsersListResponseSchema.parse(JSON.parse(usersRawText))
    expect(usersParsed.items.length).toBeGreaterThanOrEqual(3)

    const luo = usersParsed.items.find((u) => u.subject === 'usr_luo_1')
    expect(luo).toMatchObject({
      subject: 'usr_luo_1',
      username: 'luo_yc',
      displayName: '罗宜超',
      accountName: '罗宜超',
      isGuest: false,
      balanceCredits: 2500,
      heldCredits: 100,
      activeProjectCount: 1,
      archivedProjectCount: 1,
      totalProjectCount: 2,
    })
    const guest = usersParsed.items.find((u) => u.subject === 'gst_guest_9')
    expect(guest?.isGuest).toBe(true)

    // LIKE wildcard escaping: q="%" must NOT match all users!
    const pctRes = await fetch(`${runtime.baseUrl}/api/operator/v1/users?q=%25`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(pctRes.status).toBe(200)
    const pctJson = OperatorUsersListResponseSchema.parse(await pctRes.json())
    expect(pctJson.items).toHaveLength(0)

    // Invalid status filter -> 400 validation_error
    const badStatusRes = await fetch(`${runtime.baseUrl}/api/operator/v1/projects?status=not_a_real_status`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(badStatusRes.status).toBe(400)

    // Full OperatorControlPlaneClient E2E (users discovery, projects discovery, signal list/reply/ack)
    const opClient = new OperatorControlPlaneClient({
      baseUrl: runtime.baseUrl,
      operatorToken: opToken,
      actor: 'ops-discovery-agent',
    })

    const searchLuo = await opClient.listUsers({ q: '罗宜超', limit: 10 })
    expect(searchLuo.items.map((u) => u.subject)).toEqual(['usr_luo_1'])

    const pageOne = await opClient.listUsers({ limit: 1 })
    expect(pageOne.items).toHaveLength(1)
    expect(pageOne.pagination.hasMore).toBe(true)

    const luoAllProjects = await opClient.listProjects({ subject: 'usr_luo_1' })
    expect(luoAllProjects.items.map((p) => p.projectId).sort()).toEqual([p1.id, p2.id].sort())
    expect(luoAllProjects.items.find((p) => p.projectId === p2.id)?.archived).toBe(true)

    const luoActiveOnly = await opClient.listProjects({
      subject: 'usr_luo_1',
      includeArchived: false,
    })
    expect(luoActiveOnly.items.map((p) => p.projectId)).toEqual([p1.id])

    const claimedOnly = await opClient.listProjects({ status: 'claimed' })
    expect(claimedOnly.items.map((p) => p.projectId)).toEqual([p3.id])
    expect(claimedOnly.items[0]?.claimedBy).toBe('watch-eu')

    const archivedOnly = await opClient.listProjects({ status: 'archived' })
    expect(archivedOnly.items.map((p) => p.projectId)).toEqual([p2.id])
    expect(archivedOnly.items[0]?.archived).toBe(true)

    // Emit a real platform signal on p1, then triage via OperatorControlPlaneClient list/reply/ack!
    const emitRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-Bridge-Project-Id': p1.id,
      },
      body: JSON.stringify({
        topic: 'user.feedback',
        severity: 'high',
        source: 'agent_mcp',
        projectId: p1.id,
        title: 'WeChat file routing question',
        summary: 'Customer asked where archived WeChat files landed',
      }),
    })
    expect(emitRes.status).toBe(201)
    const emitted = (await emitRes.json()) as { signal: { id: string } }

    const sigList = await opClient.listSignals({ status: 'pending', projectId: p1.id })
    expect(sigList.signals.some((s) => s.id === emitted.signal.id)).toBe(true)

    const sigReply = await opClient.replySignal(emitted.signal.id, {
      message: 'Verified: WeChat files are routed into Personal Space inbox.',
      status: 'acked',
      audience: 'agent_only',
      notifyCustomer: 'next_turn',
    })
    expect(sigReply.ok).toBe(true)
    expect(sigReply.sourceSignal.status).toBe('acked')

    const sigAck = await opClient.ackSignal(emitted.signal.id, {
      status: 'resolved',
      note: 'Handled via operator_signal_ack',
    })
    expect(sigAck.ok).toBe(true)
    expect(sigAck.signal.status).toBe('resolved')
    expect(sigAck.signal.ackNote).toBe('Handled via operator_signal_ack')
  })
})
