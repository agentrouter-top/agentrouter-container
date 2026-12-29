import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import {
  StoreBusinessSyncReporter,
  buildChunkedBusinessSyncBatches,
  computeFifoLotBalances,
  sanitizeSyncError,
  type BusinessSyncPayload,
} from '../server/business-sync.ts'
import type { RuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'

async function createTestPool() {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  const pool = createDatabasePool(`postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`)
  await bootstrapSchema(pool)
  return {
    pool,
    close: async () => {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    databaseUrl: 'postgres://localhost/test',
    storageDir: '/tmp/ar-bsync-resilience',
    authMode: 'dev_header',
    bridgeToken: 'brg_test',
    sessionSecret: 'sec_test',
    cookieSecure: false,
    operatorSubjects: [],
    container: BID_DELIVERY_RECIPE_V1,
    catalog: { containerId: BID_DELIVERY_RECIPE_V1.id, services: [] },
    containerAppId: 'xuzhang',
    storeTelemetryUrl: 'https://store.example',
    storeProjectId: 'prj_store_1',
    storeTelemetryToken: 'art_super_secret_token_987654',
    telemetryFlushIntervalMs: 0,
    businessSyncIntervalMs: 60_000,
    ssePollIntervalMs: 60_000,
    sseKeepaliveIntervalMs: 15_000,
    maxUploadBytes: 10 * 1024 * 1024,
    allowDevSimulatedPayment: false,
    allowDevSelfTopup: false,
    executionMode: 'local_bridge',
    aiAccessGate: {
      mode: 'open',
      allowlistAccounts: [],
      inviteCodes: [],
      rateLimitTurnsPerMinute: 12,
      rateLimitIpTurnsPerMinute: 30,
      concurrentTurnLockEnabled: true,
      inFlightTurnTtlSeconds: 600,
      dailyAccountTokenCap: 0,
      dailyProjectTurnCap: 0,
      globalDailyTokenCap: 0,
      paidDailyAccountTokenCap: 0,
    },
    ...overrides,
  } as unknown as RuntimeConfig
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('StoreBusinessSyncReporter Resilience, Redaction & Chunking', () => {
  it('redacts raw/encoded telemetry tokens, Bearer headers, art_/sk- keys, and query secrets', () => {
    const secret = 'art_live_secret_token_123456'
    const raw =
      `HTTP 500 Authorization: Bearer ${secret}\n` +
      `echo=${encodeURIComponent(secret)} other=Bearer another_tok_xyz\t` +
      `alt=art_other_99999999 key=sk-proj-secret123456 token=plain_secret_77`
    const sanitized = sanitizeSyncError(raw, secret)
    expect(sanitized).not.toContain(secret)
    expect(sanitized).not.toContain('another_tok_xyz')
    expect(sanitized).not.toContain('art_other_99999999')
    expect(sanitized).not.toContain('sk-proj-secret123456')
    expect(sanitized).not.toContain('plain_secret_77')
    expect(sanitized).not.toMatch(/[\r\n\t]/)
    expect(sanitized).toContain('[REDACTED]')
  })

  it('enforces bounded AbortSignal timeout on hanging fetch and redacts tokens in persisted errors', async () => {
    const { pool, close } = await createTestPool()
    cleanups.push(close)
    const cfg = makeConfig()

    // 1. Hanging fetch is aborted within bounded timeoutMs (no hanging socket, no unhandled rejection)
    let observedSignal: AbortSignal | undefined
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        observedSignal = init?.signal ?? undefined
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error(`aborted with Bearer ${cfg.storeTelemetryToken}`)),
          { once: true },
        )
      })

    const reporter = new StoreBusinessSyncReporter(pool, cfg, {
      fetchImpl: hangingFetch,
      timeoutMs: 60,
    })
    const t0 = Date.now()
    const timedOut = await reporter.syncNow({ syncMode: 'incremental' })
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(observedSignal?.aborted).toBe(true)
    expect(timedOut.ok).toBe(false)
    expect(timedOut.error).not.toContain(cfg.storeTelemetryToken!)
    expect(timedOut.error).toContain('[REDACTED]')

    // 2. HTTP 500 echoing secret token is redacted in both response and business_sync_state.last_error
    const errorReporter = new StoreBusinessSyncReporter(pool, cfg, {
      fetchImpl: async () =>
        new Response(`upstream rejected Bearer ${cfg.storeTelemetryToken} sk-leak-99999999`, {
          status: 500,
        }),
    })
    const errRes = await errorReporter.syncNow({ syncMode: 'incremental' })
    expect(errRes.ok).toBe(false)
    expect(errRes.status).toBe(500)
    expect(errRes.error).not.toContain(cfg.storeTelemetryToken!)
    expect(errRes.error).not.toContain('sk-leak-99999999')
    const stateRow = await pool.query(`SELECT last_error FROM business_sync_state WHERE id = 'store_business_sync'`)
    expect(String(stateRow.rows[0]?.last_error ?? '')).not.toContain(cfg.storeTelemetryToken!)
    expect(String(stateRow.rows[0]?.last_error ?? '')).toContain('[REDACTED]')
  })

  it('clears initTimer, debounceTimer, interval timer and aborts in-flight fetch cleanly on stop()/close()', async () => {
    const { pool, close } = await createTestPool()
    cleanups.push(close)
    const cfg = makeConfig({ businessSyncIntervalMs: 50 })

    let fetchCount = 0
    const reporter = new StoreBusinessSyncReporter(pool, cfg, {
      fetchImpl: async () => {
        fetchCount += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      initialDelayMs: 40,
      debounceDelayMs: 40,
    })
    reporter.start()
    reporter.notifyMutation()
    reporter.stop() // Must cancel initTimer, interval timer, AND debounceTimer immediately!
    await new Promise((r) => setTimeout(r, 120))
    expect(fetchCount).toBe(0)

    // In-flight fetch is cleanly aborted when close() is called mid-request
    let inFlightAborted = false
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve
    })
    const inFlightReporter = new StoreBusinessSyncReporter(pool, cfg, {
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          markFetchStarted()
          const onAbort = () => {
            inFlightAborted = true
            reject(new Error('stopped_in_flight'))
          }
          if (init?.signal?.aborted) {
            onAbort()
            return
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
        }),
      timeoutMs: 10_000,
    })
    const pending = inFlightReporter.syncNow({ syncMode: 'incremental' })
    await fetchStarted
    inFlightReporter.close()
    const stoppedRes = await pending
    expect(inFlightAborted).toBe(true)
    expect(stoppedRes.ok).toBe(false)
  })

  it('preserves FIFO lot accounting and customers-first chunk ordering for large snapshots', () => {
    const fifo = computeFifoLotBalances(
      [
        { type: 'topup', amountCredits: 100, idempotencyKey: 'epay:order1', metadata: null },
        { type: 'topup', amountCredits: 50, idempotencyKey: 'dev_topup:1', metadata: { simulated: true } },
        { type: 'grant', amountCredits: 30, idempotencyKey: 'starter:1', metadata: null },
        { type: 'charge', amountCredits: 120, idempotencyKey: 'usage:1', metadata: null },
      ],
      60,
    )
    expect(fifo.split).toEqual({ paidCreditsBalance: 0, grantCreditsBalance: 60 })
    expect(fifo.deltasByIndex[3]).toEqual({ paidCreditsDelta: -100, grantCreditsDelta: -20 })

    const bigSnapshot: BusinessSyncPayload = {
      appId: 'xuzhang',
      syncMode: 'snapshot_backfill',
      sourceSeq: 7,
      sourceEpoch: 'xuzhang:v1',
      checksum: 'sha256:0000',
      pendingOutboxCount: 0,
      manifest: { recipe: 'bid-delivery-v1' },
      customers: Array.from({ length: 125 }, (_, i) => ({ customerRef: `cust_${i}` })),
      plans: [{ planId: 'p1' }],
      members: [{ memberRef: 'm1' }],
      financialEntries: [{ entryId: 'e1' }],
      dailyActivity: [{ dayUtc: '2026-12-29' }],
    }
    const batches = buildChunkedBusinessSyncBatches(bigSnapshot)
    expect(batches).toHaveLength(3)
    expect((batches[0]!.customers as unknown[]).length).toBe(100)
    expect(batches[0]!.manifest).toBeDefined()
    expect(batches[0]!.plans).toBeUndefined()
    expect((batches[1]!.customers as unknown[]).length).toBe(25)
    expect(batches[2]!.plans).toHaveLength(1)
    expect(batches[2]!.financialEntries).toHaveLength(1)
  })
})
