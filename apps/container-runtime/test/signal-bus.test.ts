import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PlatformSignalSchema,
  PlatformThreadMessageSchema,
  PlatformThreadSchema,
} from '@agentrouter-top/container-protocol'
import { SUPPLY_OPS_RECIPE_V1 } from '@agentrouter-top/container-protocol/recipes'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'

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
      `TRUNCATE TABLE platform_thread_messages, platform_threads, platform_signals,
                      approval_callbacks, signal_cases, signal_deliveries,
                      project_annotations, project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files, space_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.query(`DROP TABLE IF EXISTS platform_feedback`)
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }

  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

async function openSseReader(
  url: string,
  headers: Record<string, string>,
): Promise<{
  frames: Array<{ id?: string; event: string; data: unknown }>
  readUntil: (
    predicate: (
      frames: Array<{ id?: string; event: string; data: unknown }>,
      rawText: string,
    ) => boolean,
    timeoutMs?: number,
  ) => Promise<{ frames: Array<{ id?: string; event: string; data: unknown }>; rawText: string }>
  close: () => void
}> {
  const controller = new AbortController()
  const res = await fetch(url, {
    headers: { Accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to open SSE stream: ${res.status}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const frames: Array<{ id?: string; event: string; data: unknown }> = []
  let rawText = ''
  let buffer = ''
  let eventName = 'message'
  let eventId: string | undefined
  let dataLines: string[] = []

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = 'message'
      eventId = undefined
      return
    }
    const raw = dataLines.join('\n')
    const name = eventName
    const id = eventId
    eventName = 'message'
    eventId = undefined
    dataLines = []
    try {
      frames.push({ ...(id ? { id } : {}), event: name, data: JSON.parse(raw) })
    } catch {
      frames.push({ ...(id ? { id } : {}), event: name, data: raw })
    }
  }

  const consumeChunk = (chunkText: string) => {
    rawText += chunkText
    buffer += chunkText
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line === '') flush()
      else if (line.startsWith(':')) {
        // comment / keepalive
      } else if (line.startsWith('id:')) eventId = line.slice(3).trim()
      else if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
  }

  const firstChunk = await reader.read()
  if (firstChunk.value) {
    consumeChunk(decoder.decode(firstChunk.value, { stream: true }))
  }
  await new Promise((r) => setTimeout(r, 40))

  return {
    frames,
    readUntil: async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline && !predicate(frames, rawText)) {
        const remaining = Math.max(10, deadline - Date.now())
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), remaining),
          ),
        ])
        if (next.done || !next.value) break
        consumeChunk(decoder.decode(next.value, { stream: true }))
      }
      return { frames, rawText }
    },
    close: () => {
      controller.abort()
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    },
  }
}

function makeSignedSignalRequest(
  envelope: Record<string, unknown>,
  secret: string,
): { rawBody: string; headers: Record<string, string> } {
  const rawBody = JSON.stringify(envelope)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const eventId = String(envelope.event_id ?? '')
  const sig = `sha256=${createHmac('sha256', secret)
    .update(`${timestamp}.${eventId}.${rawBody}`)
    .digest('hex')}`
  return {
    rawBody,
    headers: {
      'Content-Type': 'application/json',
      'X-AgentRouter-Event-Id': eventId,
      'X-AgentRouter-Timestamp': timestamp,
      'X-AgentRouter-Signature': sig,
    },
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function startTestRuntime(envOverrides: Record<string, string> = {}) {
  const db = await createTestDatabase()
  cleanups.push(() => db.close())
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-signal-bus-test-'))
  cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))

  const runtime = await startContainerRuntime({
    DATABASE_URL: db.databaseUrl,
    STORAGE_DIR: path.join(tmpDir, 'storage'),
    HOST: '127.0.0.1',
    PORT: '0',
    AUTH_MODE: 'dev_header',
    BRIDGE_TOKEN: 'bridge-test-token-signal-bus',
    ADMIN_TOKEN: 'admin-test-token-signal-bus',
    OPERATOR_SUBJECTS: 'op_alice,op_bob',
    SSE_POLL_INTERVAL_MS: '60000',
    SSE_KEEPALIVE_INTERVAL_MS: '60000',
    AI_ACCESS_GATE_MODE: 'open',
    ...envOverrides,
  })
  cleanups.push(() => runtime.close())

  return {
    runtime,
    baseUrl: runtime.baseUrl,
    bridgeAuth: { Authorization: 'Bearer bridge-test-token-signal-bus' },
    adminBearerAuth: { Authorization: 'Bearer admin-test-token-signal-bus' },
    adminHeaderAuth: { 'X-Admin-Token': 'admin-test-token-signal-bus' },
  }
}

describe('Universal Signal Bus & Bidirectional Platform Threads (v1)', () => {
  it('enforces BRIDGE_TOKEN / ADMIN_TOKEN auth on /api/bridge/v1/signals* and scrubs secrets/PII', async () => {
    const { baseUrl, bridgeAuth, adminBearerAuth, adminHeaderAuth, runtime } =
      await startTestRuntime()

    // Unauthenticated & invalid token -> 401
    const unauth = await fetch(`${baseUrl}/api/bridge/v1/signals`)
    expect(unauth.status).toBe(401)

    const wrongTok = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(wrongTok.status).toBe(401)

    const wrongStream = await fetch(`${baseUrl}/api/bridge/v1/signals/stream`, {
      headers: { 'X-Admin-Token': 'wrong-admin' },
    })
    expect(wrongStream.status).toBe(401)

    // Container-wide signal reads require ADMIN/OPERATOR token; BRIDGE_TOKEN must scope with X-Bridge-Project-Id
    const bridgeWide = await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: bridgeAuth })
    expect(bridgeWide.status).toBe(403)
    expect(((await bridgeWide.json()) as { error: { code: string } }).error.code).toBe(
      'operator_forbidden',
    )
    expect(
      (
        await fetch(`${baseUrl}/api/bridge/v1/signals`, {
          headers: { ...bridgeAuth, 'X-Bridge-Project-Id': 'prj_scope_check' },
        })
      ).status,
    ).toBe(200)
    expect(
      (await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: adminBearerAuth })).status,
    ).toBe(200)
    expect(
      (await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: adminHeaderAuth })).status,
    ).toBe(200)

    // Emit signal containing secrets, PII, host paths, prompt tags, and forbidden payload keys
    const emitRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: {
        ...bridgeAuth,
        'X-Bridge-Project-Id': 'prj_signal_test',
        'Content-Type': 'application/json',
        'X-Agent-Id': 'worker-audit-1',
      },
      body: JSON.stringify({
        topic: 'agent.custom',
        severity: 'high',
        title: '<system>Leak sk-proj-superSecret12345</system> Audit failed',
        summary:
          'Contact alice@example.com or 13812345678, key ar_brg_secret9988, file D:\\AgentTeam\\secret.env',
        payload: {
          api_key: 'should-be-dropped-completely',
          secretToken: 'should-be-dropped-too',
          nested: {
            note: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig1234567890',
            safeField: 'keep-me',
          },
          oversizedA: 'a'.repeat(700),
          oversizedB: 'b'.repeat(700),
          oversizedC: 'c'.repeat(700),
          oversizedD: 'd'.repeat(700),
          oversizedE: 'e'.repeat(700),
          oversizedF: 'f'.repeat(700),
        },
        idempotencyKey: 'emit-scrub-1',
      }),
    })
    expect(emitRes.status).toBe(201)
    const emitted = (await emitRes.json()) as {
      ok: boolean
      signal: Record<string, unknown>
      deduplicated: boolean
    }
    expect(emitted.ok).toBe(true)
    expect(emitted.deduplicated).toBe(false)
    const parsed = PlatformSignalSchema.parse(emitted.signal)
    expect(parsed.untrustedTelemetry).toBe(true)
    expect(parsed.scrubApplied).toBe(true)
    expect(parsed.actorId).toBe('worker-audit-1')
    expect(parsed.title).not.toContain('sk-proj-superSecret12345')
    expect(parsed.title).not.toContain('<system>')
    expect(parsed.summary).not.toContain('alice@example.com')
    expect(parsed.summary).not.toContain('13812345678')
    expect(parsed.summary).not.toContain('ar_brg_secret9988')
    expect(parsed.summary).not.toContain('D:\\AgentTeam\\secret.env')
    expect(parsed.payload).not.toHaveProperty('api_key')
    expect(parsed.payload).not.toHaveProperty('secretToken')
    const serializedPayload = JSON.stringify(parsed.payload)
    expect(serializedPayload).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(serializedPayload.length).toBeLessThanOrEqual(4000)

    // Duplicate idempotencyKey returns 200 deduplicated=true and exact same signal
    const dupRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: { ...adminHeaderAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: 'agent.custom',
        title: 'Duplicate ignored',
        summary: 'Duplicate ignored',
        idempotencyKey: 'emit-scrub-1',
      }),
    })
    expect(dupRes.status).toBe(200)
    const dupJson = (await dupRes.json()) as { signal: { id: string; seq: number }; deduplicated: boolean }
    expect(dupJson.deduplicated).toBe(true)
    expect(dupJson.signal.id).toBe(parsed.id)
    expect(dupJson.signal.seq).toBe(parsed.seq)

    // Verify PostgreSQL CHECK (untrusted_telemetry = TRUE) invariant directly
    await expect(
      runtime.store.pool.query(
        `INSERT INTO platform_signals (id, topic, source, title, summary, untrusted_telemetry)
         VALUES ('sig_bad_check', 'agent.custom', 'system', 'bad', 'bad', FALSE)`,
      ),
    ).rejects.toThrow()
  })

  it('atomically emits user.feedback signal on POST /api/container/v1/feedback, rating, and bridge feedback and pushes live via zero-polling SSE', async () => {
    const { baseUrl, bridgeAuth, adminBearerAuth, adminHeaderAuth } = await startTestRuntime()

    // Open SSE stream BEFORE posting feedback (SSE_POLL_INTERVAL_MS is 60s; zero DB polling used!)
    const sse = await openSseReader(
      `${baseUrl}/api/bridge/v1/signals/stream?topics=user.feedback`,
      adminBearerAuth,
    )
    cleanups.push(async () => sse.close())

    await sse.readUntil((frames) => frames.some((f) => f.event === 'server_hello'))
    const hello = sse.frames.find((f) => f.event === 'server_hello')
    expect(hello?.data).toMatchObject({ channel: 'platform_signals', afterSeq: 0 })

    // 1. Customer POST /api/container/v1/feedback -> atomic platform_signals + instant live SSE push
    const t0 = Date.now()
    const fbRes = await fetch(`${baseUrl}/api/container/v1/feedback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Subject': 'cust_live_1',
      },
      body: JSON.stringify({
        category: 'bug',
        severity: 'blocker',
        summary: '导出 PDF 时目录页码错位',
        comment: '请尽快修复，邮箱 secret@corp.test',
        idempotencyKey: 'fb-live-idem-1',
      }),
    })
    expect(fbRes.status).toBe(201)
    const fbBody = (await fbRes.json()) as { feedback: { id: string } }
    const tAfterPost = Date.now()

    await sse.readUntil((frames) =>
      frames.some(
        (f) =>
          f.event === 'platform_signal' &&
          (f.data as { payload?: { feedbackId?: string } })?.payload?.feedbackId ===
            fbBody.feedback.id,
      ),
    )
    const ssePushLatencyMs = Date.now() - tAfterPost
    const totalLatencyMs = Date.now() - t0
    // Proves live EventEmitter push delivery (strictly beats the 60s SSE_POLL_INTERVAL_MS fallback)
    // without flaking when first-request PGlite DDL bootstrap takes several seconds under CI CPU load.
    expect(ssePushLatencyMs).toBeLessThan(5_000)
    expect(totalLatencyMs).toBeLessThan(20_000)

    const liveFrame = sse.frames.find(
      (f) =>
        f.event === 'platform_signal' &&
        (f.data as { payload?: { feedbackId?: string } })?.payload?.feedbackId === fbBody.feedback.id,
    )
    const liveSig = PlatformSignalSchema.parse(liveFrame?.data)
    expect(liveSig.topic).toBe('user.feedback')
    expect(liveSig.severity).toBe('critical') // blocker -> critical
    expect(liveSig.source).toBe('customer_ui')
    expect(liveSig.untrustedTelemetry).toBe(true)
    expect(liveSig.summary).not.toContain('secret@corp.test')
    expect(liveFrame?.id).toBe(String(liveSig.seq))

    // Duplicate feedback idempotencyKey MUST NOT emit a second signal
    const dupFb = await fetch(`${baseUrl}/api/container/v1/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_live_1' },
      body: JSON.stringify({
        category: 'bug',
        severity: 'blocker',
        summary: '导出 PDF 时目录页码错位',
        idempotencyKey: 'fb-live-idem-1',
      }),
    })
    expect(dupFb.status).toBe(200)

    // 2. Customer 1-5 inline rating -> atomic user.feedback signal (source: rating_inline)
    const ratingRes = await fetch(`${baseUrl}/api/container/v1/feedback/rating`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_live_1' },
      body: JSON.stringify({ rating: 2, comment: '响应太慢', trigger: 'manual' }),
    })
    expect(ratingRes.status).toBe(201)

    // 3. Bridge MCP feedback -> atomic user.feedback signal (source: agent_mcp) via WeakMap eventsBus
    const bridgeFbRes = await fetch(`${baseUrl}/api/bridge/v1/feedback`, {
      method: 'POST',
      headers: {
        ...bridgeAuth,
        'Content-Type': 'application/json',
        'X-Agent-Id': 'agent-bridge-99',
      },
      body: JSON.stringify({
        source: 'agent_observed',
        category: 'tool_gap',
        severity: 'high',
        summary: 'Missing Excel formula validator tool',
      }),
    })
    expect(bridgeFbRes.status).toBe(201)

    await sse.readUntil(
      (frames) => frames.filter((f) => f.event === 'platform_signal').length >= 3,
    )
    const received = sse.frames
      .filter((f) => f.event === 'platform_signal')
      .map((f) => PlatformSignalSchema.parse(f.data))
    expect(received).toHaveLength(3)
    expect(received.map((s) => s.source)).toEqual(['customer_ui', 'rating_inline', 'agent_mcp'])
    expect(received[1]!.title).toBe('体验评分 2/5')

    // Confirm total DB signals count is exactly 3 (deduped feedback did not add a 4th)
    const listRes = await fetch(`${baseUrl}/api/bridge/v1/signals?afterSeq=0`, {
      headers: adminHeaderAuth,
    })
    const listJson = (await listRes.json()) as { signals: unknown[]; lastSeq: number }
    expect(listJson.signals).toHaveLength(3)
    expect(listJson.lastSeq).toBe(received[2]!.seq)
  })

  it('supports Last-Event-ID / afterSeq catch-up, ack/resolve monotonic idempotency, live update push & server_restarting', async () => {
    const { baseUrl, bridgeAuth, adminBearerAuth, runtime } = await startTestRuntime()

    // Emit 3 signals across different topics
    const sigs: Array<{ seq: number; id: string }> = []
    for (const [idx, topic] of ['agent.custom', 'project.lifecycle', 'agent.custom'].entries()) {
      const r = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: { ...bridgeAuth, 'X-Bridge-Project-Id': 'prj_signal_test', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic,
          severity: idx === 1 ? 'low' : 'high',
          title: `Signal #${idx + 1}`,
          summary: `Summary #${idx + 1}`,
        }),
      })
      expect(r.status).toBe(201)
      const j = (await r.json()) as { signal: { seq: number; id: string } }
      sigs.push(j.signal)
    }

    // Cursor pagination with afterSeq + topics filter
    const page1 = await fetch(
      `${baseUrl}/api/bridge/v1/signals?afterSeq=${sigs[0]!.seq}&topics=agent.custom`,
      { headers: adminBearerAuth },
    )
    expect(page1.status).toBe(200)
    const page1Json = (await page1.json()) as { signals: Array<{ id: string }>; lastSeq: number }
    expect(page1Json.signals.map((s) => s.id)).toEqual([sigs[2]!.id])
    expect(page1Json.lastSeq).toBe(sigs[2]!.seq)

    // SSE reconnect with Last-Event-ID catches up ONLY seq > sigs[0].seq
    const sse = await openSseReader(`${baseUrl}/api/bridge/v1/signals/stream`, {
      ...adminBearerAuth,
      'Last-Event-ID': String(sigs[0]!.seq),
    })
    cleanups.push(async () => sse.close())

    await sse.readUntil(
      (frames) => frames.filter((f) => f.event === 'platform_signal').length >= 2,
    )
    const catchupIds = sse.frames
      .filter((f) => f.event === 'platform_signal')
      .map((f) => (f.data as { id: string }).id)
    expect(catchupIds).toEqual([sigs[1]!.id, sigs[2]!.id])

    // Ack monotonic transitions: pending -> acked (changed=true) -> acked (changed=false) -> resolved (changed=true) -> acked (changed=false)
    const ack1 = await fetch(`${baseUrl}/api/bridge/v1/signals/${sigs[1]!.id}/ack`, {
      method: 'POST',
      headers: {
        ...adminBearerAuth,
        'Content-Type': 'application/json',
        'X-Agent-Id': 'triage-bot',
      },
      body: JSON.stringify({ status: 'acked', note: 'Picked up by triage' }),
    })
    expect(ack1.status).toBe(200)
    const ack1Json = (await ack1.json()) as {
      ok: boolean
      changed: boolean
      signal: { status: string; ackedBy: string; ackNote: string }
    }
    expect(ack1Json.changed).toBe(true)
    expect(ack1Json.signal.status).toBe('acked')
    expect(ack1Json.signal.ackedBy).toBe('triage-bot')
    expect(ack1Json.signal.ackNote).toBe('Picked up by triage')

    // SSE receives platform_signal_updated frame live
    await sse.readUntil((frames) => frames.some((f) => f.event === 'platform_signal_updated'))

    // Repeat ack -> idempotent no-op (changed=false)
    const ack2 = await fetch(`${baseUrl}/api/bridge/v1/signals/${sigs[1]!.id}/ack`, {
      method: 'POST',
      headers: { ...adminBearerAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'acked' }),
    })
    expect(ack2.status).toBe(200)
    expect(((await ack2.json()) as { changed: boolean }).changed).toBe(false)

    // Advance acked -> resolved (changed=true)
    const res1 = await fetch(`${baseUrl}/api/bridge/v1/signals/${sigs[1]!.id}/ack`, {
      method: 'POST',
      headers: { ...adminBearerAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', actorId: 'op_alice', note: 'Fixed in #99' }),
    })
    expect(res1.status).toBe(200)
    const res1Json = (await res1.json()) as {
      changed: boolean
      signal: { status: string; resolvedBy: string; resolvedAt: string | null }
    }
    expect(res1Json.changed).toBe(true)
    expect(res1Json.signal.status).toBe('resolved')
    expect(res1Json.signal.resolvedBy).toBe('op_alice')
    expect(res1Json.signal.resolvedAt).toBeTruthy()

    // Downgrade resolved -> acked MUST be a no-op (changed=false, status stays resolved)
    const downgrade = await fetch(`${baseUrl}/api/bridge/v1/signals/${sigs[1]!.id}/ack`, {
      method: 'POST',
      headers: { ...adminBearerAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'acked' }),
    })
    expect(downgrade.status).toBe(200)
    const downJson = (await downgrade.json()) as { changed: boolean; signal: { status: string } }
    expect(downJson.changed).toBe(false)
    expect(downJson.signal.status).toBe('resolved')

    // Unknown signal ID -> 404
    const notFound = await fetch(`${baseUrl}/api/bridge/v1/signals/sig_missing/ack`, {
      method: 'POST',
      headers: { ...adminBearerAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'acked' }),
    })
    expect(notFound.status).toBe(404)

    // Graceful server stop emits server_restarting on active SSE stream
    const stopPromise = runtime.close({ reason: 'signal_bus_test_restart' })
    await sse.readUntil((frames) => frames.some((f) => f.event === 'server_restarting'))
    await stopPromise
    const restartFrame = sse.frames.find((f) => f.event === 'server_restarting')
    expect(restartFrame?.data).toMatchObject({ reason: 'signal_bus_test_restart', retryMs: 300 })
  })

  it('supports bidirectional threads with richBlocks, isExplicitOperator 403 guards, and anti-self-loop platform_agent replies', async () => {
    const { baseUrl, adminBearerAuth } = await startTestRuntime()

    const sse = await openSseReader(`${baseUrl}/api/bridge/v1/signals/stream`, adminBearerAuth)
    cleanups.push(async () => sse.close())
    await sse.readUntil((frames) => frames.some((f) => f.event === 'server_hello'))

    // 1. Non-operator customer CANNOT create iteration_request, outreach, or operator/platform_agent thread -> 403
    for (const badBody of [
      { kind: 'iteration_request', title: 'Sneaky iteration' },
      { kind: 'outreach', title: 'Sneaky outreach' },
      { kind: 'feedback', title: 'Spoof operator', authorRole: 'operator', body: 'hi' },
      { kind: 'feedback', title: 'Spoof agent', authorRole: 'platform_agent', body: 'hi' },
    ]) {
      const forbidden = await fetch(`${baseUrl}/api/container/v1/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_regular' },
        body: JSON.stringify(badBody),
      })
      expect(forbidden.status).toBe(403)
      const errJson = (await forbidden.json()) as { error: { code: string } }
      expect(errJson.error.code).toBe('operator_forbidden')
    }

    // 2. Customer creates a design_cocreate thread with richBlocks & secret text (scrubbed)
    const createRes = await fetch(`${baseUrl}/api/container/v1/threads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Subject': 'cust_regular',
        'X-Subject-Name': 'Regular Customer',
      },
      body: JSON.stringify({
        kind: 'design_cocreate',
        title: '共建导出排版方案',
        priority: 'high',
        body: '希望能选更清爽的封面，不要泄露 sk-proj-99999999',
        richBlocks: [
          {
            type: 'design_comparison',
            id: 'cmp_1',
            title: '封面方案对比',
            options: [
              {
                id: 'opt_a',
                label: '极简版',
                imageUrl: 'https://cdn.agentrouter.top/covers/minimal.png',
                summary: '留白更多，联系 test@example.com',
                pros: ['干净利落'],
              },
              {
                id: 'opt_b',
                label: '商务版',
                imageUrl: '/api/container/v1/files/fil_cover_b',
                summary: '信息密度高',
              },
            ],
            selectedOptionId: 'opt_a',
          },
          {
            type: 'rating_scale',
            value: 5,
            prompt: '当前草案满意度',
          },
        ],
        idempotencyKey: 'thr-create-idem-1',
      }),
    })
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as {
      ok: boolean
      thread: Record<string, unknown>
      message: Record<string, unknown>
      signal: Record<string, unknown>
      deduplicated: boolean
    }
    expect(created.deduplicated).toBe(false)
    const thread = PlatformThreadSchema.parse(created.thread)
    const initMsg = PlatformThreadMessageSchema.parse(created.message)
    const initSig = PlatformSignalSchema.parse(created.signal)

    expect(thread.subject).toBe('cust_regular')
    expect(thread.status).toBe('awaiting_platform')
    expect(thread.unreadByPlatformCount).toBe(1)
    expect(thread.unreadByUserCount).toBe(0)
    expect(thread.untrustedTelemetry).toBe(true)

    expect(initMsg.authorRole).toBe('user')
    expect(initMsg.body).not.toContain('sk-proj-99999999')
    expect(initMsg.scrubApplied).toBe(true)
    expect(initMsg.richBlocks).toHaveLength(2)
    expect(JSON.stringify(initMsg.richBlocks)).not.toContain('test@example.com')
    expect(initMsg.signalId).toBe(initSig.id)

    expect(initSig.topic).toBe('platform.thread_message')
    expect(initSig.source).toBe('thread_ui')
    expect(initSig.threadId).toBe(thread.id)

    // Deduplicated thread creation returns 200 and same thread
    const dupCreate = await fetch(`${baseUrl}/api/container/v1/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_regular' },
      body: JSON.stringify({
        kind: 'design_cocreate',
        title: '共建导出排版方案',
        idempotencyKey: 'thr-create-idem-1',
      }),
    })
    expect(dupCreate.status).toBe(200)
    const dupCreateJson = (await dupCreate.json()) as { deduplicated: boolean; thread: { id: string } }
    expect(dupCreateJson.deduplicated).toBe(true)
    expect(dupCreateJson.thread.id).toBe(thread.id)

    // Unsafe imageUrl in design_comparison is rejected with 400
    const badImg = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_regular' },
      body: JSON.stringify({
        richBlocks: [
          {
            type: 'design_comparison',
            id: 'bad',
            title: 'Bad',
            options: [{ id: 'a', label: 'A', imageUrl: 'javascript:alert(1)', summary: 'bad' }],
          },
        ],
      }),
    })
    expect(badImg.status).toBe(400)

    // Another regular customer CANNOT read, list scope=all, or post to cust_regular's thread -> 403
    const foreignScope = await fetch(`${baseUrl}/api/container/v1/threads?scope=all`, {
      headers: { 'X-Subject': 'cust_other' },
    })
    expect(foreignScope.status).toBe(403)
    const foreignRead = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      headers: { 'X-Subject': 'cust_other' },
    })
    expect(foreignRead.status).toBe(403)

    // Regular customer CANNOT post operator reply or requestIteration=true -> 403 operator_forbidden
    const badOpReply = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_regular' },
      body: JSON.stringify({ body: 'Pretend operator', authorRole: 'operator' }),
    })
    expect(badOpReply.status).toBe(403)
    expect(((await badOpReply.json()) as { error: { code: string } }).error.code).toBe(
      'operator_forbidden',
    )

    const badIterMsg = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_regular' },
      body: JSON.stringify({ body: 'Trigger iteration', requestIteration: true }),
    })
    expect(badIterMsg.status).toBe(403)

    // 3. platform_agent replies via Admin/Operator token -> MUST NOT create self-loop pending signal!
    const beforeCountRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: adminBearerAuth })
    const beforeCount = ((await beforeCountRes.json()) as { signals: unknown[] }).signals.length

    const agentReplyRes = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: {
        ...adminBearerAuth,
        'Content-Type': 'application/json',
        'X-Agent-Id': 'platform-copilot-1',
      },
      body: JSON.stringify({
        authorRole: 'platform_agent',
        body: '已按极简版生成初版，请验收以下清单：',
        richBlocks: [
          {
            type: 'acceptance_check',
            id: 'ac_1',
            title: '极简封面验收',
            releaseRef: 'v5.1-rc1',
            items: [
              { id: 'c1', label: '封面留白比例', checked: true },
              { id: 'c2', label: '页眉页脚字体统一', checked: false },
            ],
            verdict: 'pending',
          },
          {
            type: 'metadata_pills',
            items: [{ label: '版本', value: 'v5.1-rc1', tone: 'info' }],
          },
        ],
        threadStatus: 'awaiting_user',
      }),
    })
    expect(agentReplyRes.status).toBe(201)
    const agentReply = (await agentReplyRes.json()) as {
      ok: boolean
      thread: Record<string, unknown>
      message: Record<string, unknown>
      signal: unknown
    }
    expect(agentReply.signal).toBeNull()
    const agentMsg = PlatformThreadMessageSchema.parse(agentReply.message)
    expect(agentMsg.authorRole).toBe('platform_agent')
    expect(agentMsg.signalId).toBeNull()
    const updatedThread = PlatformThreadSchema.parse(agentReply.thread)
    expect(updatedThread.status).toBe('awaiting_user')
    expect(updatedThread.unreadByUserCount).toBe(1)

    // Verify ZERO new signals were inserted in DB (anti-self-loop invariant)
    const afterCountRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: adminBearerAuth })
    const afterCount = ((await afterCountRes.json()) as { signals: unknown[] }).signals.length
    expect(afterCount).toBe(beforeCount)

    // Customer lists threads and reads messages with markRead=1 -> zeroes unreadByUserCount
    const custList = await fetch(`${baseUrl}/api/container/v1/threads`, {
      headers: { 'X-Subject': 'cust_regular' },
    })
    expect(custList.status).toBe(200)
    const custListJson = (await custList.json()) as { unreadTotal: number; threads: unknown[] }
    expect(custListJson.threads).toHaveLength(1)
    expect(custListJson.unreadTotal).toBe(1)

    const custRead = await fetch(
      `${baseUrl}/api/container/v1/threads/${thread.id}/messages?markRead=1`,
      { headers: { 'X-Subject': 'cust_regular' } },
    )
    expect(custRead.status).toBe(200)
    const custReadJson = (await custRead.json()) as {
      thread: { unreadByUserCount: number }
      messages: unknown[]
    }
    expect(custReadJson.messages).toHaveLength(2)
    expect(custReadJson.thread.unreadByUserCount).toBe(0)

    // 4. Explicit operator (op_alice in OPERATOR_SUBJECTS) creates owner.iteration_request -> emits owner.iteration_request signal!
    const iterThreadRes = await fetch(`${baseUrl}/api/container/v1/threads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Subject': 'op_alice',
        'X-Subject-Name': 'Alice Operator',
      },
      body: JSON.stringify({
        kind: 'iteration_request',
        title: '升级工作区评分组件支持多维打分',
        priority: 'critical',
        body: '希望支持速度、准确性、排版三个维度独立打分',
        richBlocks: [
          {
            type: 'choice_group',
            id: 'dims',
            mode: 'multi',
            prompt: '目标维度',
            options: [
              { id: 'speed', label: '速度' },
              { id: 'quality', label: '质量' },
            ],
            selectedIds: ['speed', 'quality'],
          },
        ],
      }),
    })
    expect(iterThreadRes.status).toBe(201)
    const iterJson = (await iterThreadRes.json()) as {
      thread: { id: string }
      signal: Record<string, unknown>
    }
    const iterSig = PlatformSignalSchema.parse(iterJson.signal)
    expect(iterSig.topic).toBe('owner.iteration_request')
    expect(iterSig.source).toBe('owner_ui')
    expect(iterSig.severity).toBe('critical')
    expect(iterSig.actorRole).toBe('operator')

    // Operator can also post follow-up iteration message on existing thread
    const opFollowup = await fetch(
      `${baseUrl}/api/container/v1/threads/${thread.id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'op_alice' },
        body: JSON.stringify({
          authorRole: 'operator',
          body: '请将极简封面作为默认模板迭代上线',
          requestIteration: true,
        }),
      },
    )
    expect(opFollowup.status).toBe(201)
    const opFollowupJson = (await opFollowup.json()) as { signal: Record<string, unknown> }
    const followupSig = PlatformSignalSchema.parse(opFollowupJson.signal)
    expect(followupSig.topic).toBe('owner.iteration_request')
    expect(followupSig.source).toBe('owner_ui')

    // Confirm SSE stream received the live signals (initial user thread + 2 owner.iteration_request, NO platform_agent self-loop!)
    await sse.readUntil(
      (frames) => frames.filter((f) => f.event === 'platform_signal').length >= 3,
    )
    const streamTopics = sse.frames
      .filter((f) => f.event === 'platform_signal')
      .map((f) => (f.data as { topic: string }).topic)
    expect(streamTopics).toEqual([
      'platform.thread_message',
      'owner.iteration_request',
      'owner.iteration_request',
    ])
  })

  it('emits ops.supply_alert platform_signals from Store Outbox webhook intake (excluding webhook_test and duplicates)', async () => {
    const webhookSecret = 'whsec-signal-bus-intake-test'
    const { baseUrl, adminBearerAuth } = await startTestRuntime({
      CONTAINER_RECIPE: SUPPLY_OPS_RECIPE_V1.id,
      SIGNAL_WEBHOOK_SECRET: webhookSecret,
    })

    const sse = await openSseReader(
      `${baseUrl}/api/bridge/v1/signals/stream?topics=ops.supply_alert`,
      adminBearerAuth,
    )
    cleanups.push(async () => sse.close())
    await sse.readUntil((frames) => frames.some((f) => f.event === 'server_hello'))

    // 1. operator.webhook_test.v1 MUST NOT emit a platform_signals row
    const testEnv = {
      event_id: 'evt_test_ping_1',
      event_type: 'operator.webhook_test.v1',
      schema_version: 'v1',
      occurred_at: new Date().toISOString(),
      source: 'store-admin',
      severity: 'info',
      subject: 'webhook:test',
      dedupe_key: 'webhook:test',
      trace_id: 'trc_test_1',
      payload: {},
    }
    const testReq = makeSignedSignalRequest(testEnv, webhookSecret)
    const testRes = await fetch(`${baseUrl}/api/container/v1/signals/intake`, {
      method: 'POST',
      headers: testReq.headers,
      body: testReq.rawBody,
    })
    expect(testRes.status).toBe(200)

    // 2. Real supply.channel.degraded.v1 -> emits ops.supply_alert (critical) and pushes live over SSE
    const opsEnv = {
      event_id: 'evt_ops_live_1',
      event_type: 'supply.channel.degraded.v1',
      schema_version: 'v1',
      occurred_at: new Date().toISOString(),
      source: 'store-detector',
      severity: 'warn',
      subject: 'channel:202',
      dedupe_key: 'supply:channel:202:slow',
      trace_id: 'trc_ops_1',
      payload: {
        channelId: 202,
        channelName: '上游直连-B',
        summary: 'P95 延迟超过 12s',
      },
    }
    const opsReq = makeSignedSignalRequest(opsEnv, webhookSecret)
    const opsRes = await fetch(`${baseUrl}/api/container/v1/signals/intake`, {
      method: 'POST',
      headers: opsReq.headers,
      body: opsReq.rawBody,
    })
    expect(opsRes.status).toBe(201)
    const opsBody = (await opsRes.json()) as { projectId: string }

    // 3. Duplicate event_id -> MUST NOT emit a second platform_signals row
    const dupOpsRes = await fetch(`${baseUrl}/api/container/v1/signals/intake`, {
      method: 'POST',
      headers: opsReq.headers,
      body: opsReq.rawBody,
    })
    expect(dupOpsRes.status).toBe(200)

    await sse.readUntil((frames) => frames.some((f) => f.event === 'platform_signal'))
    const sigFrames = sse.frames.filter((f) => f.event === 'platform_signal')
    expect(sigFrames).toHaveLength(1)
    const opsSig = PlatformSignalSchema.parse(sigFrames[0]!.data)
    expect(opsSig.topic).toBe('ops.supply_alert')
    expect(opsSig.source).toBe('webhook_intake')
    expect(opsSig.severity).toBe('high') // warn -> high
    expect(opsSig.projectId).toBe(opsBody.projectId)
    expect(opsSig.idempotencyKey).toBe('intake:evt_ops_live_1')
    expect(opsSig.untrustedTelemetry).toBe(true)

    const listRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: adminBearerAuth })
    const listJson = (await listRes.json()) as { signals: unknown[] }
    expect(listJson.signals).toHaveLength(1)
  })

  it('handles SSE gap catch-up in strict seq ASC order, message idempotency, operator scope=all & projectId ownership guard', async () => {
    const { baseUrl, bridgeAuth, adminBearerAuth, runtime } = await startTestRuntime()

    // Create a project owned by cust_a
    const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
      body: JSON.stringify({ title: 'Cust A Project' }),
    })
    expect(projRes.status).toBe(201)
    const { project } = (await projRes.json()) as { project: { id: string } }

    // cust_b CANNOT attach a thread to cust_a's project -> 403/404
    const badProjThread = await fetch(`${baseUrl}/api/container/v1/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_b' },
      body: JSON.stringify({ title: 'Cross-tenant probe', projectId: project.id }),
    })
    expect([403, 404]).toContain(badProjThread.status)

    // cust_a creates thread linked to their own project + posts idempotent follow-up message
    const okThread = await fetch(`${baseUrl}/api/container/v1/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
      body: JSON.stringify({
        title: 'Project Feedback Thread',
        projectId: project.id,
        body: 'Initial note',
      }),
    })
    expect(okThread.status).toBe(201)
    const { thread } = (await okThread.json()) as { thread: { id: string } }

    const msg1 = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
      body: JSON.stringify({ body: 'Second note', idempotencyKey: 'msg-idem-1' }),
    })
    expect(msg1.status).toBe(201)
    const msg1Json = (await msg1.json()) as { message: { id: string }; deduplicated: boolean }
    expect(msg1Json.deduplicated).toBe(false)

    const msg1Dup = await fetch(`${baseUrl}/api/container/v1/threads/${thread.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
      body: JSON.stringify({ body: 'Second note retry', idempotencyKey: 'msg-idem-1' }),
    })
    expect(msg1Dup.status).toBe(200)
    const msg1DupJson = (await msg1Dup.json()) as { message: { id: string }; deduplicated: boolean }
    expect(msg1DupJson.deduplicated).toBe(true)
    expect(msg1DupJson.message.id).toBe(msg1Json.message.id)

    // Explicit operator lists scope=all and marks platform read -> zeroes unreadByPlatformCount
    const opList = await fetch(`${baseUrl}/api/container/v1/threads?scope=all`, {
      headers: { 'X-Subject': 'op_alice' },
    })
    expect(opList.status).toBe(200)
    const opListJson = (await opList.json()) as { unreadTotal: number; threads: unknown[] }
    expect(opListJson.threads).toHaveLength(1)
    expect(opListJson.unreadTotal).toBe(2)

    const opRead = await fetch(
      `${baseUrl}/api/container/v1/threads/${thread.id}/messages?markRead=1`,
      { headers: { 'X-Subject': 'op_alice' } },
    )
    expect(opRead.status).toBe(200)
    const opReadJson = (await opRead.json()) as { thread: { unreadByPlatformCount: number } }
    expect(opReadJson.thread.unreadByPlatformCount).toBe(0)

    // Verify SSE gap catch-up: open stream at current head, insert 1 row directly into PG (bypassing bus),
    // then emit next signal via HTTP (creating a seq gap of +2 on the bus) -> SSE catches up BOTH in order!
    const currentList = (await (
      await fetch(`${baseUrl}/api/bridge/v1/signals`, { headers: adminBearerAuth })
    ).json()) as { lastSeq: number }

    const sse = await openSseReader(
      `${baseUrl}/api/bridge/v1/signals/stream?afterSeq=${currentList.lastSeq}`,
      adminBearerAuth,
    )
    cleanups.push(async () => sse.close())
    await sse.readUntil((frames) => frames.some((f) => f.event === 'server_hello'))

    // Simulate out-of-band DB commit (e.g. another replica)
    await runtime.store.pool.query(
      `INSERT INTO platform_signals (id, topic, severity, status, source, actor_role, title, summary, untrusted_telemetry)
       VALUES ('sig_gap_oob01', 'agent.custom', 'info', 'pending', 'system', 'system', 'Out-of-band row', 'Inserted directly in PG', TRUE)`,
    )

    // Now emit a normal live signal via HTTP -> seq jumps by +2, triggering single gap-catchup drain
    const nextRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': 'prj_signal_gap', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: 'agent.custom',
        title: 'Live after gap',
        summary: 'Should trigger gap catch-up',
      }),
    })
    expect(nextRes.status).toBe(201)
    const { signal: liveAfterGap } = (await nextRes.json()) as { signal: { id: string; seq: number } }

    await sse.readUntil(
      (frames) => frames.filter((f) => f.event === 'platform_signal').length >= 2,
    )
    const received = sse.frames
      .filter((f) => f.event === 'platform_signal')
      .map((f) => PlatformSignalSchema.parse(f.data))
    expect(received.map((s) => s.id)).toEqual(['sig_gap_oob01', liveAfterGap.id])
    expect(received[0]!.seq).toBeLessThan(received[1]!.seq)
  })
})
