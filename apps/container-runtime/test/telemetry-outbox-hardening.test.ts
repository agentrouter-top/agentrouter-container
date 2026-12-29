import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { loadRuntimeConfig, type RuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { claimDueTelemetryBatch } from '../server/domains/telemetry/outbox-flusher.ts'
import {
  enqueueTelemetryEvent,
  flushTelemetryOutbox,
  sanitizeTelemetryError,
  startTelemetryWorker,
  type TelemetryPayload,
} from '../server/telemetry.ts'

interface TestDbHandle {
  pool: Pool
  config: RuntimeConfig
  close: () => Promise<void>
}

async function createTestDb(
  overrides: Record<string, string> = {},
): Promise<TestDbHandle> {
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
  const pool = createDatabasePool(databaseUrl)
  await bootstrapSchema(pool)

  const config = loadRuntimeConfig({
    DATABASE_URL: databaseUrl,
    BRIDGE_TOKEN: 'brg_test_token',
    ADMIN_TOKEN: 'adm_test_token',
    CONTAINER_RECIPE: 'bid-delivery-v1',
    CONTAINER_APP_ID: 'ad-hardening-01',
    STORE_TELEMETRY_URL: 'https://store.example.test',
    STORE_TELEMETRY_TOKEN: 'art_live+sec/ret=token99',
    STORE_PROJECT_ID: 'pj-hardening-01',
    TELEMETRY_FLUSH_INTERVAL_MS: '0',
    ...overrides,
  })

  return {
    pool,
    config,
    close: async () => {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

describe('telemetry outbox hardening', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('sanitizes raw/URL-encoded tokens, Bearer/Basic headers, art_/sk- keys, query secrets, and control chars', () => {
    const token = 'art_live+sec/ret=token99'
    const encoded = encodeURIComponent(token)
    const raw =
      `HTTP 503:\r\nfailed https://user:pass@store.test/hook?token=abc123&api_key=k999&apikey=z888&secret=s777&authorization=raw9` +
      ` literal=${token} encoded=${encoded} Bearer eyJabc.def.ghi Basic dXNlcjpwYXNz` +
      ` keys art_other_1234 sk-proj-abcd1234 sk_live_xyz987\u0000\u0007`

    const clean = sanitizeTelemetryError(raw, token)
    expect(clean).toContain('HTTP 503:')
    expect(clean).not.toContain(token)
    expect(clean).not.toContain(encoded)
    expect(clean).not.toContain('user:pass')
    expect(clean).not.toContain('abc123')
    expect(clean).not.toContain('k999')
    expect(clean).not.toContain('z888')
    expect(clean).not.toContain('s777')
    expect(clean).not.toContain('raw9')
    expect(clean).not.toContain('eyJabc.def.ghi')
    expect(clean).not.toContain('dXNlcjpwYXNz')
    expect(clean).not.toContain('art_other_1234')
    expect(clean).not.toContain('sk-proj-abcd1234')
    expect(clean).not.toContain('sk_live_xyz987')
    expect(clean).not.toMatch(/[\u0000-\u001f\u007f]/)
    expect(sanitizeTelemetryError('x'.repeat(800), null)).toHaveLength(500)
  })

  it('claims disjoint batches across overlapping flushers via SKIP LOCKED + claim lease (zero duplicates)', async () => {
    const db = await createTestDb()
    cleanups.push(() => db.close())

    for (let i = 1; i <= 4; i += 1) {
      await enqueueTelemetryEvent(db.pool, {
        idempotencyKey: `evt:concurrent:${i}`,
        occurredAt: new Date(Date.now() - (10 - i) * 1000),
        eventType: 'custom',
        status: 'ok',
      })
    }

    const deliveredKeys: string[] = []
    const batches: string[][] = []
    const releases: Array<() => void> = []

    const delayedFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: TelemetryPayload[] }
      const keys = parsed.events.map((e) => e.idempotencyKey)
      batches.push(keys)
      deliveredKeys.push(...keys)
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return new Response(JSON.stringify({ accepted: keys.length, deduplicated: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const flushA = flushTelemetryOutbox(db.pool, db.config, {
      batchSize: 2,
      claimLeaseMs: 10_000,
      fetchImpl: delayedFetch,
    })
    while (releases.length < 1) await new Promise((r) => setTimeout(r, 10))

    const flushB = flushTelemetryOutbox(db.pool, db.config, {
      batchSize: 2,
      claimLeaseMs: 10_000,
      fetchImpl: delayedFetch,
    })
    while (releases.length < 2) await new Promise((r) => setTimeout(r, 10))

    // Third concurrent caller sees 0 claimable rows while A and B hold leases.
    const flushC = await flushTelemetryOutbox(db.pool, db.config, {
      batchSize: 2,
      claimLeaseMs: 10_000,
      fetchImpl: delayedFetch,
    })
    expect(flushC).toEqual({
      ok: true,
      configured: true,
      sent: 0,
      deduplicated: 0,
      remaining: 4,
    })

    for (const release of releases) release()
    const [resA, resB] = await Promise.all([flushA, flushB])

    expect(resA.ok).toBe(true)
    expect(resB.ok).toBe(true)
    expect(resA.sent + resB.sent).toBe(4)
    expect(batches).toEqual([
      ['evt:concurrent:1', 'evt:concurrent:2'],
      ['evt:concurrent:3', 'evt:concurrent:4'],
    ])
    expect(new Set(deliveredKeys).size).toBe(4)
  })

  it('auto-recovers crash-abandoned claimed rows once claimLeaseMs expires', async () => {
    const db = await createTestDb()
    cleanups.push(() => db.close())

    await enqueueTelemetryEvent(db.pool, {
      idempotencyKey: 'evt:lease:1',
      occurredAt: new Date(),
      eventType: 'custom',
    })
    await enqueueTelemetryEvent(db.pool, {
      idempotencyKey: 'evt:lease:2',
      occurredAt: new Date(),
      eventType: 'custom',
    })

    // Simulate a replica claiming a batch with a short lease and crashing before sending.
    const claimed = await claimDueTelemetryBatch(db.pool, 2, 120)
    expect(claimed.map((r) => r.idempotencyKey)).toEqual(['evt:lease:1', 'evt:lease:2'])

    let fetchCalls = 0
    const mockFetch: typeof fetch = async (_url, init) => {
      fetchCalls += 1
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { events: TelemetryPayload[] }
      return new Response(JSON.stringify({ accepted: parsed.events.length, deduplicated: 0 }), {
        status: 200,
      })
    }

    const whileLeased = await flushTelemetryOutbox(db.pool, db.config, { fetchImpl: mockFetch })
    expect(whileLeased.sent).toBe(0)
    expect(whileLeased.remaining).toBe(2)
    expect(fetchCalls).toBe(0)

    await new Promise((r) => setTimeout(r, 170))

    const afterExpiry = await flushTelemetryOutbox(db.pool, db.config, { fetchImpl: mockFetch })
    expect(afterExpiry.ok).toBe(true)
    expect(afterExpiry.sent).toBe(2)
    expect(afterExpiry.remaining).toBe(0)
    expect(fetchCalls).toBe(1)
  })

  it('updates multi-row failures in one batched SQL query with per-row backoff and redacted last_error', async () => {
    const db = await createTestDb()
    cleanups.push(() => db.close())

    for (let i = 0; i < 3; i += 1) {
      await enqueueTelemetryEvent(db.pool, {
        idempotencyKey: `evt:fail:${i}`,
        occurredAt: new Date(),
        eventType: 'custom',
      })
      await db.pool.query(
        `UPDATE telemetry_outbox SET attempts = $2 WHERE idempotency_key = $1`,
        [`evt:fail:${i}`, i],
      )
    }

    const failFetch: typeof fetch = async () =>
      new Response(
        `upstream error token=${db.config.storeTelemetryToken} sk-live-secret999\nBearer jwt.secret.tok`,
        { status: 503 },
      )

    const res = await flushTelemetryOutbox(db.pool, db.config, { fetchImpl: failFetch })
    expect(res.ok).toBe(false)
    expect(res.status).toBe(503)
    expect(res.remaining).toBe(3)
    expect(res.error).toContain('503')
    expect(res.error).not.toContain(db.config.storeTelemetryToken!)
    expect(res.error).not.toContain('sk-live-secret999')
    expect(res.error).not.toContain('jwt.secret.tok')

    const rowsRes = await db.pool.query(
      `SELECT idempotency_key, attempts, next_attempt_at, last_error
       FROM telemetry_outbox
       ORDER BY id ASC`,
    )
    expect(rowsRes.rows.map((r) => Number(r.attempts))).toEqual([1, 2, 3])
    const times = rowsRes.rows.map((r) => new Date(r.next_attempt_at as string | Date).getTime())
    expect(times[0]!).toBeGreaterThan(Date.now())
    expect(times[1]!).toBeGreaterThan(times[0]!)
    expect(times[2]!).toBeGreaterThan(times[1]!)
    for (const row of rowsRes.rows) {
      const err = String(row.last_error ?? '')
      expect(err).toContain('503')
      expect(err).not.toContain(db.config.storeTelemetryToken!)
      expect(err).not.toContain('sk-live-secret999')
      expect(err).not.toMatch(/[\r\n]/)
    }
  })

  it('startTelemetryWorker().stop() clears interval and aborts in-flight fetch cleanly with zero unhandled rejections', async () => {
    const db = await createTestDb({ TELEMETRY_FLUSH_INTERVAL_MS: '25' })
    cleanups.push(() => db.close())

    await enqueueTelemetryEvent(db.pool, {
      idempotencyKey: 'evt:worker:abort:1',
      occurredAt: new Date(),
      eventType: 'custom',
    })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    cleanups.push(async () => {
      process.off('unhandledRejection', onUnhandled)
    })

    let fetchCalls = 0
    let abortObserved = false
    let markStarted!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    const hangingFetch: typeof fetch = (_url, init) => {
      fetchCalls += 1
      markStarted()
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          abortObserved = true
          reject(new DOMException('The operation was aborted', 'AbortError'))
        }
        if (init?.signal?.aborted) {
          onAbort()
          return
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const worker = startTelemetryWorker(db.pool, db.config, {
      fetchImpl: hangingFetch,
      claimLeaseMs: 10_000,
    })

    await fetchStarted
    worker.stop()
    await new Promise((r) => setTimeout(r, 90))

    expect(abortObserved).toBe(true)
    expect(fetchCalls).toBe(1)
    expect(unhandled).toHaveLength(0)

    // Lease was cleanly released on graceful stop, so an immediate follow-up flush delivers the row.
    const recoveryRes = await flushTelemetryOutbox(db.pool, db.config, {
      fetchImpl: async () => new Response(JSON.stringify({ accepted: 1, deduplicated: 0 }), { status: 200 }),
    })
    expect(recoveryRes.ok).toBe(true)
    expect(recoveryRes.sent).toBe(1)
    expect(recoveryRes.remaining).toBe(0)
  })
})
