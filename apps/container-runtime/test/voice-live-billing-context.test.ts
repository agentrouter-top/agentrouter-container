import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { signToken } from '../server/domains/auth/token-crypto.ts'
import {
  VoiceLiveTranscriptCollector,
  buildVoiceLiveSystemInstruction,
} from '../server/domains/voice/live/context-and-transcript.ts'
import {
  computeVoiceLiveAudioFallbackUsage,
  createGeminiLiveUsageTracker,
} from '../server/domains/voice/live/gemini-live-adapter.ts'
import { VoiceLiveSessionStore } from '../server/domains/voice/live/session-store.ts'
import { AuthService } from '../server/auth.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { startContainerRuntime } from '../server/index.ts'

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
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

interface MockGeminiLiveServer {
  wsUrl: string
  connections: number
  capturedSetups: Array<Record<string, unknown>>
  setMessageHandler: (fn: (ws: WebSocket, msg: Record<string, unknown>) => void) => void
  close: () => Promise<void>
}

async function createMockGeminiLiveServer(
  initialHandler?: (ws: WebSocket, msg: Record<string, unknown>) => void,
): Promise<MockGeminiLiveServer> {
  const httpServer: Server = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  const capturedSetups: Array<Record<string, unknown>> = []
  let connections = 0
  let handler =
    initialHandler ??
    ((ws: WebSocket, msg: Record<string, unknown>) => {
      if (msg.setup) {
        ws.send(JSON.stringify({ setupComplete: {} }))
      }
    })

  wss.on('connection', (ws) => {
    connections += 1
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
      if (parsed.setup) {
        capturedSetups.push(parsed.setup as Record<string, unknown>)
      }
      handler(ws, parsed)
    })
  })

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (httpServer.address() as AddressInfo).port

  return {
    wsUrl: `ws://127.0.0.1:${port}/ws/bidi`,
    get connections() {
      return connections
    },
    capturedSetups,
    setMessageHandler: (fn) => {
      handler = fn
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          try {
            client.terminate()
          } catch {
            // ignore
          }
        }
        wss.close()
        httpServer.close(() => resolve())
      }),
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('Voice Live Unit Contracts: usageMetadata deltas, audio fallback, stateless HMAC tickets & transcript coalescing', () => {
  it('computes safe incremental deltas for both cumulative and per-turn Gemini usageMetadata and deterministic audio fallback', () => {
    const tracker = createGeminiLiveUsageTracker()

    // 1. Cumulative Turn 1 (prompt includes cachedContentTokenCount)
    expect(
      tracker.ingest({
        promptTokenCount: 120,
        cachedContentTokenCount: 20,
        responseTokenCount: 40,
        totalTokenCount: 160,
      }),
    ).toEqual({
      inputTokens: 100,
      cacheReadTokens: 20,
      outputTokens: 40,
      totalTokens: 160,
    })

    // Exact duplicate snapshot -> null (zero double-billing)
    expect(
      tracker.ingest({
        promptTokenCount: 120,
        cachedContentTokenCount: 20,
        responseTokenCount: 40,
        totalTokenCount: 160,
      }),
    ).toBeNull()

    // Cumulative Turn 2 -> incremental delta only
    expect(
      tracker.ingest({
        promptTokenCount: 270,
        cachedContentTokenCount: 50,
        responseTokenCount: 110,
        totalTokenCount: 380,
      }),
    ).toEqual({
      inputTokens: 120,
      cacheReadTokens: 30,
      outputTokens: 70,
      totalTokens: 220,
    })

    // Per-turn reset where counters drop (using candidatesTokenCount)
    expect(
      tracker.ingest({
        promptTokenCount: 90,
        cachedContentTokenCount: 10,
        candidatesTokenCount: 35,
        totalTokenCount: 125,
      }),
    ).toEqual({
      inputTokens: 80,
      cacheReadTokens: 10,
      outputTokens: 35,
      totalTokens: 125,
    })

    // Deterministic PCM16 audio fallback: 2s @ 16kHz in (64,000B -> 60t) + 3s @ 24kHz out (144,000B -> 90t)
    const fb = computeVoiceLiveAudioFallbackUsage({
      inputAudioBytes: 64_000,
      outputAudioBytes: 144_000,
      sampleRateIn: 16_000,
      sampleRateOut: 24_000,
      elapsedSeconds: 5,
    })
    expect(fb).toMatchObject({
      inputTokens: 60,
      cacheReadTokens: 0,
      outputTokens: 90,
      totalTokens: 150,
      source: 'audio_fallback',
      inputAudioSeconds: 2,
      outputAudioSeconds: 3,
    })
  })

  it('mints and verifies stateless HMAC-signed single-use tickets across pods while rejecting ar_session, tampered, wrong-secret, expired & replayed tokens', () => {
    const sharedSecret = 'shared_rolling_pod_secret_0123456789'
    const storePodA = new VoiceLiveSessionStore({ ticketTtlMs: 60_000 })
    const storePodB = new VoiceLiveSessionStore({ ticketTtlMs: 60_000 })

    const ticket = storePodA.mintTicket(
      {
        projectId: 'prj_cross_pod_1',
        projectTitle: 'Cross Pod Space',
        subject: 'usr_alice',
        model: 'gemini-3.8-live',
        provider: 'gemini',
        sampleRateIn: 16_000,
        sampleRateOut: 24_000,
      },
      sharedSecret,
    )

    // Wrong secret, wrong project, wrong sessionId, tampered signature MUST fail
    expect(storePodB.consumeTicket(ticket.sessionId, 'prj_cross_pod_1', ticket.sessionToken, 'wrong_secret')).toBeNull()
    expect(storePodB.consumeTicket(ticket.sessionId, 'prj_other', ticket.sessionToken, sharedSecret)).toBeNull()
    expect(storePodB.consumeTicket('vl_wrong_sid', 'prj_cross_pod_1', ticket.sessionToken, sharedSecret)).toBeNull()
    expect(
      storePodB.consumeTicket(
        ticket.sessionId,
        'prj_cross_pod_1',
        `${ticket.sessionToken.slice(0, -4)}AAAA`,
        sharedSecret,
      ),
    ).toBeNull()

    // Customer ar_session token signed with the SAME sessionSecret MUST NOT verify as a voice live ticket
    const forgedSessionCookie = signToken(
      {
        typ: 'voice_live_ticket',
        jti: 'forged_jti',
        sid: ticket.sessionId,
        pid: 'prj_cross_pod_1',
        sub: 'usr_alice',
        ttl: 'Forged',
        mdl: 'gemini-3.8-live',
        prv: 'gemini',
        sri: 16_000,
        sro: 24_000,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 60,
        expMs: Date.now() + 60_000,
      },
      sharedSecret, // directly using sessionSecret without domain derivation MUST fail
    )
    expect(
      storePodB.consumeTicket(ticket.sessionId, 'prj_cross_pod_1', forgedSessionCookie, sharedSecret),
    ).toBeNull()

    // Valid consumption on Pod B (completely separate instance) succeeds!
    const consumed = storePodB.consumeTicket(
      ticket.sessionId,
      'prj_cross_pod_1',
      ticket.sessionToken,
      sharedSecret,
    )
    expect(consumed).toMatchObject({
      sessionId: ticket.sessionId,
      projectId: 'prj_cross_pod_1',
      projectTitle: 'Cross Pod Space',
      subject: 'usr_alice',
      model: 'gemini-3.8-live',
      provider: 'gemini',
      sampleRateIn: 16_000,
      sampleRateOut: 24_000,
    })

    // Single-use replay guard on Pod B rejects second consumption!
    expect(
      storePodB.consumeTicket(ticket.sessionId, 'prj_cross_pod_1', ticket.sessionToken, sharedSecret),
    ).toBeNull()

    // Expired ticket rejected cleanly
    vi.useFakeTimers()
    const baseNow = new Date('2027-01-02T12:00:00Z')
    vi.setSystemTime(baseNow)
    const expStore = new VoiceLiveSessionStore({ ticketTtlMs: 5_000, secret: sharedSecret })
    const shortTicket = expStore.mintTicket({
      projectId: 'prj_exp',
      projectTitle: 'Exp',
      subject: 'usr_alice',
      model: 'gemini-3.8-live',
      provider: 'gemini',
      sampleRateIn: 16_000,
      sampleRateOut: 24_000,
    })
    vi.setSystemTime(new Date(baseNow.getTime() + 6_000))
    expect(expStore.consumeTicket(shortTicket.sessionId, 'prj_exp', shortTicket.sessionToken)).toBeNull()
  })

  it('coalesces incremental & cumulative transcript chunks and skips persistence when 0 user turns occurred', () => {
    const emptyCollector = new VoiceLiveTranscriptCollector()
    emptyCollector.pushTranscriptChunk('assistant', '您好，请问有什么可以帮您？', true)
    expect(
      emptyCollector.buildPersistencePayload({
        sessionId: 'vl_empty',
        model: 'gemini-3.8-live',
        startedAtMs: 1000,
        endedAtMs: 5000,
        completedTurnCount: 0,
      }),
    ).toBeNull()

    const collector = new VoiceLiveTranscriptCollector()
    collector.pushTranscriptChunk('user', '帮我', false)
    collector.pushTranscriptChunk('user', '检查预算表', true)
    collector.pushTranscriptChunk('assistant', '好的，', false)
    collector.pushTranscriptChunk('assistant', '好的，我来帮您核对预算表。', true)
    const payload = collector.buildPersistencePayload({
      sessionId: 'vl_active_1',
      model: 'gemini-3.8-live',
      startedAtMs: 1000,
      endedAtMs: 16_000,
      completedTurnCount: 1,
    })
    expect(payload).not.toBeNull()
    expect(payload!.body).toContain('帮我检查预算表')
    expect(payload!.body).toContain('好的，我来帮您核对预算表。')
    expect(payload!.body).not.toContain('好的，好的，')
    expect(payload!.meta).toEqual({
      channel: 'voice_live',
      sessionId: 'vl_active_1',
      turnCount: 1,
      durationSeconds: 15,
      model: 'gemini-3.8-live',
    })

    // Strict < 2048 byte system instruction guarantee even with huge context
    const hugeInstruction = buildVoiceLiveSystemInstruction(
      '超长项目空间标题',
      '序章',
      '测试上下文内容'.repeat(600),
    )
    expect(Buffer.byteLength(hugeInstruction, 'utf8')).toBeLessThan(2048)
  })
})

describe('Voice Live End-to-End Contract Tests (Billing/Quota Guard, Metering/Cutoff, Rolling-Pod Tickets, Context & Persistence)', () => {
  it(
    'enforces pre-flight PAYG 0-credit, blocked_hard_cap, org blocked_member_limit, member_disabled, cancelled/purged 409, reconcile recovery & manual_release exemption',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-vl-guards-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockGemini = await createMockGeminiLiveServer()
      cleanups.push(() => mockGemini.close())

      const adminToken = 'adm_vl_guards_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_vl_guards_secret',
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
        BILLING_MODE: 'payg',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '100',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '10',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '10',
        USAGE_QUOTA_HARD_CAP_TOKENS: '500',
        VOICE_LIVE_ENABLED: 'true',
        VOICE_LIVE_PROVIDER: 'gemini',
        VOICE_LIVE_BASE_URL: mockGemini.wsUrl,
        VOICE_LIVE_MODEL: 'gemini-3.8-live',
        GEMINI_API_KEY: 'AQ.TestGuardKey001',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const alice = 'vl_guard_alice'
      const orgOwner = 'vl_guard_org_owner'
      const orgMember = 'vl_guard_org_member'

      const createProject = async (subject: string, title: string) => {
        const res = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ title }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string } }).project
      }

      const mintSession = (subject: string, projectId: string) =>
        fetch(`${base}/api/container/v1/projects/${projectId}/voice/live/session`, {
          method: 'POST',
          headers: { 'X-Subject': subject },
        })

      // 1. PAYG 0-credit user blocked with 402 insufficient_credits_for_overage
      const pAlice = await createProject(alice, 'Alice 0-credit PAYG')
      const zeroRes = await mintSession(alice, pAlice.id)
      expect(zeroRes.status).toBe(402)
      expect(((await zeroRes.json()) as { error: { code: string } }).error.code).toBe(
        'insufficient_credits_for_overage',
      )

      // 2. Manual-release concierge mode exempts 0-credit pilot project -> 201
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
        [pAlice.id],
      )
      const conciergeRes = await mintSession(alice, pAlice.id)
      expect(conciergeRes.status).toBe(201)

      // Restore auto_release & verify reconcileBlockedProjectsForSubject unblocks after top-up
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'auto_release', quota_status = 'blocked_insufficient_credits' WHERE id = $1`,
        [pAlice.id],
      )
      await runtime.store.grantCredits({
        subject: alice,
        amountCredits: 100,
        reason: 'Reconcile test topup',
      })
      const reconciledRes = await mintSession(alice, pAlice.id)
      expect(reconciledRes.status).toBe(201)

      // 3. blocked_hard_cap -> 402 project_quota_hard_cap
      await runtime.store.reportProjectUsage(pAlice.id, 'test', {
        idempotencyKey: 'hard_cap_trip',
        lane: 'frontdesk',
        inputTokens: 500,
        outputTokens: 0,
        turnCount: 1,
      })
      const hardCapRes = await mintSession(alice, pAlice.id)
      expect(hardCapRes.status).toBe(402)
      expect(((await hardCapRes.json()) as { error: { code: string } }).error.code).toBe(
        'project_quota_hard_cap',
      )

      // 4. Org blocked_member_limit (402) AND member_disabled (403)
      const { organization } = await runtime.store.createOrganization(orgOwner, 'Org Owner', {
        name: 'Voice Guard Org',
        switchContext: true,
      })
      await runtime.store.grantCredits({
        subject: `org:${organization.id}`,
        amountCredits: 500,
        reason: 'Org funded wallet',
      })
      await runtime.store.addOrganizationMember(orgOwner, organization.id, {
        subject: orgMember,
        role: 'member',
        monthlyTokenLimit: 100,
      })
      await runtime.store.switchBillingContext(orgMember, 'Org Member', {
        billingAccountId: organization.id,
      })
      const pMember = await createProject(orgMember, 'Org Member Space')
      // Exceed member monthly token limit (100)
      await runtime.store.reportProjectUsage(pMember.id, 'test', {
        idempotencyKey: 'member_limit_trip',
        lane: 'frontdesk',
        inputTokens: 120,
        outputTokens: 0,
        turnCount: 1,
      })
      const memberLimitRes = await mintSession(orgMember, pMember.id)
      expect(memberLimitRes.status).toBe(402)
      expect(((await memberLimitRes.json()) as { error: { code: string } }).error.code).toBe(
        'member_monthly_limit_reached',
      )

      // Lift limit & disable member -> 403 member_disabled
      await runtime.store.updateOrganizationMember(orgOwner, organization.id, orgMember, {
        monthlyTokenLimit: 10_000,
        status: 'disabled',
      })
      const disabledRes = await mintSession(orgMember, pMember.id)
      expect(disabledRes.status).toBe(403)
      expect(((await disabledRes.json()) as { error: { code: string } }).error.code).toBe(
        'member_disabled',
      )

      // 5. Cancelled (409 project_closed) and Purged (409 project_purged)
      const pLifecycle = await createProject(alice, 'Lifecycle Project')
      await runtime.store.pool.query(`UPDATE projects SET status = 'cancelled' WHERE id = $1`, [
        pLifecycle.id,
      ])
      const cancelledRes = await mintSession(alice, pLifecycle.id)
      expect(cancelledRes.status).toBe(409)
      expect(((await cancelledRes.json()) as { error: { code: string } }).error.code).toBe(
        'project_closed',
      )

      await runtime.store.pool.query(
        `UPDATE projects SET status = 'in_progress', purged_at = NOW() WHERE id = $1`,
        [pLifecycle.id],
      )
      const purgedRes = await mintSession(alice, pLifecycle.id)
      expect(purgedRes.status).toBe(409)
      expect(((await purgedRes.json()) as { error: { code: string } }).error.code).toBe(
        'project_purged',
      )

      // Zero upstream WS connections should have been opened during all pre-flight checks
      expect(mockGemini.connections).toBe(0)
    },
  )

  it(
    'meters multi-turn cumulative usageMetadata & audio fallback without double-billing, and cuts off WS mid-session on balance depletion',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-vl-metering-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockGemini = await createMockGeminiLiveServer()
      cleanups.push(() => mockGemini.close())

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_vl_meter_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
        BILLING_MODE: 'payg',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '100',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '10',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '10',
        VOICE_LIVE_ENABLED: 'true',
        VOICE_LIVE_PROVIDER: 'gemini',
        VOICE_LIVE_BASE_URL: mockGemini.wsUrl,
        VOICE_LIVE_MODEL: 'gemini-3.8-live',
        GEMINI_API_KEY: 'AQ.TestMeterKey002',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const wsBase = base.replace(/^http:/, 'ws:')

      // ---- Scenario A: Multi-turn cumulative usageMetadata, exact credit billing, zero double-bill on close ----
      const alice = 'vl_meter_alice'
      await runtime.store.grantCredits({ subject: alice, amountCredits: 200, reason: 'Metering test' })
      const projA = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
            body: JSON.stringify({ title: 'Multi-turn Metering' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      let turnIdx = 0
      mockGemini.setMessageHandler((ws, msg) => {
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }))
          return
        }
        if (msg.clientContent) {
          turnIdx += 1
          if (turnIdx === 1) {
            // Turn 1 cumulative: uncached 100 + cache 20 (weighted 2) + output 30 = 132 billable -> 20 credits
            ws.send(
              JSON.stringify({
                usageMetadata: {
                  promptTokenCount: 120,
                  cachedContentTokenCount: 20,
                  responseTokenCount: 30,
                  totalTokenCount: 150,
                },
                serverContent: {
                  inputTranscription: { text: '第一轮测试', finished: true },
                  outputTranscription: { text: '收到第一轮', finished: true },
                  turnComplete: true,
                },
              }),
            )
          } else {
            // Turn 2 cumulative: delta uncached 100 + cache 20 (2) + output 40 = 142 billable -> total 274 -> 30 credits total (+10)
            ws.send(
              JSON.stringify({
                usageMetadata: {
                  promptTokenCount: 240,
                  cachedContentTokenCount: 40,
                  responseTokenCount: 70,
                  totalTokenCount: 310,
                },
                serverContent: {
                  inputTranscription: { text: '第二轮测试', finished: true },
                  outputTranscription: { text: '收到第二轮', finished: true },
                  turnComplete: true,
                },
              }),
            )
          }
        }
      })

      const mintA = (await (
        await fetch(`${base}/api/container/v1/projects/${projA.id}/voice/live/session`, {
          method: 'POST',
          headers: { 'X-Subject': alice },
        })
      ).json()) as { sessionId: string; wsPath: string; sessionToken: string }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Scenario A timeout')), 10_000)
        const ws = new WebSocket(`${wsBase}${mintA.wsPath}?token=${mintA.sessionToken}`)
        let seenTurns = 0
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as { type: string }
          if (m.type === 'ready') {
            ws.send(JSON.stringify({ type: 'text', text: '第一轮测试' }))
          } else if (m.type === 'turn_complete') {
            seenTurns += 1
            if (seenTurns === 1) {
              ws.send(JSON.stringify({ type: 'text', text: '第二轮测试' }))
            } else {
              ws.send(JSON.stringify({ type: 'close' }))
            }
          }
        })
        ws.on('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })

      const usageA = (await (
        await fetch(`${base}/api/container/v1/projects/${projA.id}/usage`, {
          headers: { 'X-Subject': alice },
        })
      ).json()) as {
        usageSummary: {
          inputTokens: number
          cacheReadTokens: number
          outputTokens: number
          billableTokens: number
          overageCreditsCharged: number
        }
        history: Array<{ lane: string | null; inputTokens: number; outputTokens: number; chargedCredits: number }>
      }
      expect(usageA.history).toHaveLength(2) // strictly 2 turns, zero duplicate close report!
      expect(usageA.history[0]?.lane).toBe('frontdesk')
      expect(usageA.usageSummary.inputTokens).toBe(200)
      expect(usageA.usageSummary.cacheReadTokens).toBe(40)
      expect(usageA.usageSummary.outputTokens).toBe(70)
      expect(usageA.usageSummary.overageCreditsCharged).toBe(30)

      const reportRows = await runtime.store.pool.query(
        `SELECT lane, runner, model, idempotency_key FROM project_usage_reports WHERE project_id = $1 ORDER BY created_at ASC`,
        [projA.id],
      )
      expect(reportRows.rows).toHaveLength(2)
      expect(reportRows.rows[0]).toMatchObject({
        lane: 'frontdesk',
        runner: 'gemini-live',
        model: 'gemini-3.8-live',
      })

      const creditsA = (await (
        await fetch(`${base}/api/container/v1/credits`, { headers: { 'X-Subject': alice } })
      ).json()) as { account: { balanceCredits: number } }
      expect(creditsA.account.balanceCredits).toBe(170)

      // ---- Scenario B: Audio-second fallback (NO usageMetadata) on turn_complete AND on abrupt close ----
      const bob = 'vl_meter_bob'
      await runtime.store.grantCredits({ subject: bob, amountCredits: 200, reason: 'Fallback test' })
      const projB = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': bob },
            body: JSON.stringify({ title: 'Audio Fallback Metering' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      mockGemini.setMessageHandler((ws, msg) => {
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }))
          return
        }
        if ((msg.realtimeInput as Record<string, unknown>)?.audioStreamEnd === true) {
          // Respond with 1.0s of 24kHz PCM16 (48,000 bytes) and NO usageMetadata
          ws.send(
            JSON.stringify({
              serverContent: {
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/pcm;rate=24000',
                        data: Buffer.alloc(48_000, 1).toString('base64'),
                      },
                    },
                  ],
                },
                turnComplete: true,
              },
            }),
          )
        }
      })

      const mintB = (await (
        await fetch(`${base}/api/container/v1/projects/${projB.id}/voice/live/session`, {
          method: 'POST',
          headers: { 'X-Subject': bob },
        })
      ).json()) as { sessionId: string; wsPath: string; sessionToken: string }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Scenario B timeout')), 10_000)
        const ws = new WebSocket(`${wsBase}${mintB.wsPath}?token=${mintB.sessionToken}`)
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as { type: string }
          if (m.type === 'ready') {
            // 2.0s of 16kHz PCM16 (64,000 bytes -> 60 input tokens)
            ws.send(Buffer.alloc(64_000, 2))
            ws.send(JSON.stringify({ type: 'end_turn' }))
          } else if (m.type === 'turn_complete') {
            // Stream 1.0s more audio (32,000 bytes -> 30 input tokens) then close WITHOUT turn_complete!
            ws.send(Buffer.alloc(32_000, 3))
            ws.send(JSON.stringify({ type: 'close' }))
          }
        })
        ws.on('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })

      const usageB = (await (
        await fetch(`${base}/api/container/v1/projects/${projB.id}/usage`, {
          headers: { 'X-Subject': bob },
        })
      ).json()) as {
        usageSummary: { inputTokens: number; outputTokens: number; billableTokens: number }
        history: Array<{ inputTokens: number; outputTokens: number }>
      }
      // Turn 1: 60 in + 30 out = 90; Close remainder: 30 in + 0 out = 30 -> total 90 in + 30 out = 120
      expect(usageB.history).toHaveLength(2)
      expect(usageB.usageSummary.inputTokens).toBe(90)
      expect(usageB.usageSummary.outputTokens).toBe(30)
      expect(usageB.usageSummary.billableTokens).toBe(120)

      // ---- Scenario C: Mid-session balance depletion immediately emits error frame & closes WS ----
      const carol = 'vl_meter_carol'
      // Exactly 10 credits -> 100 tokens drains wallet to 0 -> blocked_insufficient_credits!
      await runtime.store.grantCredits({ subject: carol, amountCredits: 10, reason: 'Exact depletion test' })
      const projC = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': carol },
            body: JSON.stringify({ title: 'Balance Depletion Cutoff' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      mockGemini.setMessageHandler((ws, msg) => {
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }))
          return
        }
        if (msg.clientContent) {
          ws.send(
            JSON.stringify({
              usageMetadata: {
                promptTokenCount: 80,
                responseTokenCount: 20,
                totalTokenCount: 100,
              },
              serverContent: {
                inputTranscription: { text: '消耗完最后十积分', finished: true },
                outputTranscription: { text: '好的', finished: true },
                turnComplete: true,
              },
            }),
          )
        }
      })

      const mintC = (await (
        await fetch(`${base}/api/container/v1/projects/${projC.id}/voice/live/session`, {
          method: 'POST',
          headers: { 'X-Subject': carol },
        })
      ).json()) as { sessionId: string; wsPath: string; sessionToken: string }

      const receivedC: Array<Record<string, unknown>> = []
      const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Scenario C cutoff timeout')), 10_000)
        const ws = new WebSocket(`${wsBase}${mintC.wsPath}?token=${mintC.sessionToken}`)
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          receivedC.push(m)
          if (m.type === 'ready') {
            ws.send(JSON.stringify({ type: 'text', text: '消耗完最后十积分' }))
          }
        })
        ws.on('close', (code, reasonBuf) => {
          clearTimeout(timer)
          resolve({ code, reason: reasonBuf.toString('utf8') })
        })
      })

      expect(closeInfo.code).toBe(1000)
      expect(
        receivedC.some(
          (m) => m.type === 'error' && m.code === 'insufficient_credits_for_overage',
        ),
      ).toBe(true)

      // Opening another session right after cutoff MUST be rejected with 402
      const afterDepletionRes = await fetch(
        `${base}/api/container/v1/projects/${projC.id}/voice/live/session`,
        { method: 'POST', headers: { 'X-Subject': carol } },
      )
      expect(afterDepletionRes.status).toBe(402)
    },
  )

  it(
    'supports rolling-pod stateless WS upgrades (mint on Pod A -> connect on Pod B -> replay rejected 401)',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-vl-pods-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockGemini = await createMockGeminiLiveServer()
      cleanups.push(() => mockGemini.close())

      const sharedEnv = {
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_vl_pods_secret',
        SESSION_SECRET: 'rolling_pod_shared_hmac_secret_9876543210',
        AUTH_MODE: 'dev_header',
        VOICE_LIVE_ENABLED: 'true',
        VOICE_LIVE_PROVIDER: 'gemini',
        VOICE_LIVE_BASE_URL: mockGemini.wsUrl,
        VOICE_LIVE_MODEL: 'gemini-3.8-live',
        GEMINI_API_KEY: 'AQ.TestRollingPodKey003',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      }

      // 1. Rolling pod replacement: mint on Pod A -> shut down Pod A (wiping RAM) -> start Pod B -> connect on Pod B!
      const podA = await startContainerRuntime(sharedEnv)

      const subject = 'vl_rolling_user'
      const proj = (
        (await (
          await fetch(`${podA.baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({ title: 'Rolling Pod Space' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      const mintResA = await fetch(
        `${podA.baseUrl}/api/container/v1/projects/${proj.id}/voice/live/session`,
        { method: 'POST', headers: { 'X-Subject': subject } },
      )
      expect(mintResA.status).toBe(201)
      const mintedA = (await mintResA.json()) as {
        sessionId: string
        wsPath: string
        sessionToken: string
      }

      // Terminate Pod A cleanly before booting Pod B (single-socket PGlite + real rolling deploy replacement)
      await podA.close()

      const podB = await startContainerRuntime(sharedEnv)
      cleanups.push(() => podB.close())

      // Connect WS to Pod B using Pod A's stateless HMAC ticket -> MUST SUCCEED!
      const podBWsBase = podB.baseUrl.replace(/^http:/, 'ws:')
      const readyMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Pod B WS connect timeout')), 10_000)
        const ws = new WebSocket(`${podBWsBase}${mintedA.wsPath}?token=${mintedA.sessionToken}`)
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          if (m.type === 'ready') {
            clearTimeout(timer)
            ws.send(JSON.stringify({ type: 'close' }))
            resolve(m)
          }
        })
      })
      expect(readyMsg).toMatchObject({ type: 'ready', sessionId: mintedA.sessionId })

      // Replaying the consumed ticket on Pod B MUST fail with 401
      const replayStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${podBWsBase}${mintedA.wsPath}?token=${mintedA.sessionToken}`)
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        ws.on('error', () => {})
      })
      expect(replayStatus).toBe(401)

      // 2. Simultaneous two-replica HTTP/WS servers with completely separate VoiceLiveSessionStore instances
      const replicaAuth = new AuthService(podB.config)
      const replicaC = createContainerRuntimeServer({
        config: podB.config,
        store: podB.store,
        auth: replicaAuth,
        accessGate: podB.accessGate,
      })
      const replicaCBase = await replicaC.start()
      cleanups.push(() => replicaC.stop({ maxDrainMs: 1000 }))

      const mintResB = await fetch(
        `${podB.baseUrl}/api/container/v1/projects/${proj.id}/voice/live/session`,
        { method: 'POST', headers: { 'X-Subject': subject } },
      )
      expect(mintResB.status).toBe(201)
      const mintedB = (await mintResB.json()) as {
        sessionId: string
        wsPath: string
        sessionToken: string
      }

      const replicaCWsBase = replicaCBase.replace(/^http:/, 'ws:')
      const readyFromReplicaC = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Replica C WS connect timeout')), 10_000)
        const ws = new WebSocket(`${replicaCWsBase}${mintedB.wsPath}?token=${mintedB.sessionToken}`)
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          if (m.type === 'ready') {
            clearTimeout(timer)
            ws.send(JSON.stringify({ type: 'close' }))
            resolve(m)
          }
        })
      })
      expect(readyFromReplicaC).toMatchObject({ type: 'ready', sessionId: mintedB.sessionId })
    },
  )

  it(
    'injects compact (<2048B) project context (README, files, preferences, last 6 text events) and persists coalesced transcripts only when >= 1 user turn occurred',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-vl-context-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockGemini = await createMockGeminiLiveServer()
      cleanups.push(() => mockGemini.close())

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_vl_ctx_secret',
        AUTH_MODE: 'dev_header',
        VOICE_LIVE_ENABLED: 'true',
        VOICE_LIVE_PROVIDER: 'gemini',
        VOICE_LIVE_BASE_URL: mockGemini.wsUrl,
        VOICE_LIVE_MODEL: 'gemini-3.8-live',
        GEMINI_API_KEY: 'AQ.TestContextKey004',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const wsBase = base.replace(/^http:/, 'ws:')

      const subject = 'vl_ctx_alice'
      const proj = (
        (await (
          await fetch(`${base}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({ title: 'Q4 投标项目空间' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      // 1. Seed large README.md (>4KB to verify strict <2048B truncation), extra file, USER_MEMORY preferences, and 8 messages + 1 internal whisper
      await runtime.store.uploadFile({
        projectId: proj.id,
        area: 'deliverables',
        relativePath: 'README.md',
        filename: 'README.md',
        mimeType: 'text/markdown',
        data: Buffer.from(
          `# Q4 智慧园区投标方案\n核心目标：在周五前完成第三章技术架构与报价核算。\n${'补充背景说明。'.repeat(500)}`,
          'utf8',
        ),
        uploadedBy: 'agent',
      })
      await runtime.store.uploadFile({
        projectId: proj.id,
        area: 'inputs',
        relativePath: 'budget-2027.xlsx',
        filename: 'budget-2027.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        data: Buffer.from('mock-xlsx', 'utf8'),
        uploadedBy: 'customer',
      })
      const prefRes = await fetch(`${base}/api/container/v1/personal-space/preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ content: '称呼我陈总，回答务必精简并先说结论。' }),
      })
      expect(prefRes.status).toBe(200)

      // Post 8 alternating customer/agent messages (last 6 should be injected; #1-#2 should be omitted)
      for (let i = 1; i <= 8; i += 1) {
        if (i % 2 === 1) {
          await runtime.store.postCustomerMessage(proj.id, subject, '陈总', {
            body: `HIST_MSG_${i}_客户提问内容`,
            format: 'plain',
          })
        } else {
          await runtime.store.postAgentEvent(proj.id, 'frontdesk', {
            payload: {
              kind: 'text',
              body: `HIST_MSG_${i}_助理回复内容`,
              format: 'plain',
              attachments: [],
            },
          })
        }
      }
      // Internal whisper MUST NOT leak into Voice Live systemInstruction
      await runtime.store.postAgentEvent(proj.id, 'frontdesk', {
        payload: {
          kind: 'text',
          body: 'SECRET_INTERNAL_WHISPER_DO_NOT_LEAK',
          format: 'plain',
          attachments: [],
          meta: { internal: true },
        },
      })

      // 2. Run Call #1 with streaming user & assistant transcript chunks
      mockGemini.setMessageHandler((ws, msg) => {
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }))
          return
        }
        if (msg.clientContent) {
          ws.send(
            JSON.stringify({
              serverContent: { inputTranscription: { text: '请帮我核对', finished: false } },
            }),
          )
          ws.send(
            JSON.stringify({
              serverContent: { inputTranscription: { text: '预算表数字', finished: true } },
            }),
          )
          ws.send(
            JSON.stringify({
              serverContent: { outputTranscription: { text: '好的陈总，', finished: false } },
            }),
          )
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: '好的陈总，我来核对预算表数字。', finished: true },
                turnComplete: true,
              },
            }),
          )
        }
      })

      const mint1 = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/voice/live/session`, {
          method: 'POST',
          headers: { 'X-Subject': subject },
        })
      ).json()) as { sessionId: string; wsPath: string; sessionToken: string }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Call 1 timeout')), 10_000)
        const ws = new WebSocket(`${wsBase}${mint1.wsPath}?token=${mint1.sessionToken}`)
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as { type: string }
          if (m.type === 'ready') {
            ws.send(JSON.stringify({ type: 'text', text: 'trigger' }))
          } else if (m.type === 'turn_complete') {
            ws.send(JSON.stringify({ type: 'close' }))
          }
        })
        ws.on('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })

      // Verify compact (<2048 bytes) injected systemInstruction on setup
      expect(mockGemini.capturedSetups.length).toBeGreaterThanOrEqual(1)
      const setup1 = mockGemini.capturedSetups[0] as {
        systemInstruction?: { parts?: Array<{ text?: string }> }
      }
      const sysText = setup1.systemInstruction?.parts?.[0]?.text ?? ''
      expect(Buffer.byteLength(sysText, 'utf8')).toBeLessThan(2048)
      expect(sysText).toContain('Q4 智慧园区投标方案')
      expect(sysText).toContain('budget-2027.xlsx')
      expect(sysText).toContain('称呼我陈总')
      expect(sysText).toContain('HIST_MSG_3')
      expect(sysText).toContain('HIST_MSG_8')
      expect(sysText).not.toContain('HIST_MSG_1')
      expect(sysText).not.toContain('HIST_MSG_2')
      expect(sysText).not.toContain('SECRET_INTERNAL_WHISPER_DO_NOT_LEAK')

      // Verify persisted transcript event in GET /events?format=v2
      const eventsRes1 = await fetch(
        `${base}/api/container/v1/projects/${proj.id}/events?format=v2`,
        { headers: { 'X-Subject': subject } },
      )
      expect(eventsRes1.status).toBe(200)
      const eventsBody1 = (await eventsRes1.json()) as {
        events: Array<{
          payload: { kind: string; body?: string; meta?: Record<string, unknown> }
        }>
      }
      const voiceEvents1 = eventsBody1.events.filter(
        (e) => e.payload.kind === 'text' && e.payload.meta?.channel === 'voice_live',
      )
      expect(voiceEvents1).toHaveLength(1)
      expect(voiceEvents1[0]!.payload.body).toContain('请帮我核对预算表数字')
      expect(voiceEvents1[0]!.payload.body).toContain('好的陈总，我来核对预算表数字。')
      expect(voiceEvents1[0]!.payload.body).not.toContain('好的陈总，好的陈总，')
      expect(voiceEvents1[0]!.payload.meta).toMatchObject({
        channel: 'voice_live',
        sessionId: mint1.sessionId,
        turnCount: 1,
        model: 'gemini-3.8-live',
      })
      expect(typeof voiceEvents1[0]!.payload.meta?.durationSeconds).toBe('number')

      // 3. Call #2 with 0 user turns (only an unprompted assistant greeting) MUST NOT pollute project_events
      mockGemini.setMessageHandler((ws, msg) => {
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }))
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: '你好，我在听。', finished: true },
              },
            }),
          )
        }
      })

      const mint2 = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/voice/live/session`, {
          method: 'POST',
          headers: { 'X-Subject': subject },
        })
      ).json()) as { sessionId: string; wsPath: string; sessionToken: string }

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Call 2 timeout')), 10_000)
        const ws = new WebSocket(`${wsBase}${mint2.wsPath}?token=${mint2.sessionToken}`)
        ws.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf8')) as { type: string }
          if (m.type === 'transcript') {
            ws.send(JSON.stringify({ type: 'close' }))
          }
        })
        ws.on('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })

      const eventsBody2 = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/events?format=v2`, {
          headers: { 'X-Subject': subject },
        })
      ).json()) as {
        events: Array<{ payload: { kind: string; meta?: Record<string, unknown> } }>
      }
      const voiceEvents2 = eventsBody2.events.filter(
        (e) => e.payload.kind === 'text' && e.payload.meta?.channel === 'voice_live',
      )
      // Still ONLY Call #1's transcript; Call #2 (0 user turns) added nothing!
      expect(voiceEvents2).toHaveLength(1)
      expect(voiceEvents2[0]!.payload.meta?.sessionId).toBe(mint1.sessionId)
    },
  )
})
