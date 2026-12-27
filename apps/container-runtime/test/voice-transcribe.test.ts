import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadRuntimeConfig } from '../server/config.ts'
import {
  sanitizeAsrErrorText,
  transcribeAudioWithProvider,
} from '../server/domains/voice/asr-client.ts'
import { startContainerRuntime } from '../server/index.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

interface MockAsrCapture {
  method: string
  url: string
  authorization: string
  contentType: string
  model: string
  responseFormat: string
  filename: string
  fileMime: string
  fileBytes: number
}

interface MockAsrServer {
  baseUrl: string
  captures: MockAsrCapture[]
  setHandler: (
    fn: (req: IncomingMessage, res: ServerResponse, capture: MockAsrCapture) => void | Promise<void>,
  ) => void
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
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

async function createMockAsrServer(): Promise<MockAsrServer> {
  const captures: MockAsrCapture[] = []
  let handler: (
    req: IncomingMessage,
    res: ServerResponse,
    capture: MockAsrCapture,
  ) => void | Promise<void> = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        usage: {
          type: 'duration',
          seconds: 5,
          input_audio_seconds: 5,
          prompt_tokens: 150,
          completion_tokens: 20,
          total_tokens: 170,
        },
        text: '请帮我核对第三章技术方案指标。',
      }),
    )
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      }
      const rawBody = Buffer.concat(chunks)
      const contentType = String(req.headers['content-type'] ?? '')
      let model = ''
      let responseFormat = ''
      let filename = ''
      let fileMime = ''
      let fileBytes = 0
      if (contentType.toLowerCase().startsWith('multipart/form-data')) {
        const form = await new Response(rawBody, {
          headers: { 'content-type': contentType },
        }).formData()
        model = String(form.get('model') ?? '')
        responseFormat = String(form.get('response_format') ?? '')
        const fileEntry = form.get('file')
        if (fileEntry && typeof fileEntry !== 'string') {
          filename = (fileEntry as File).name ?? ''
          fileMime = fileEntry.type ?? ''
          fileBytes = (await fileEntry.arrayBuffer()).byteLength
        }
      }
      const capture: MockAsrCapture = {
        method: req.method ?? 'GET',
        url: req.url ?? '',
        authorization: String(req.headers.authorization ?? ''),
        contentType,
        model,
        responseFormat,
        filename,
        fileMime,
        fileBytes,
      }
      captures.push(capture)
      await handler(req, res, capture)
    })()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    captures,
    setHandler: (fn) => {
      handler = fn
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('PR #95 · MOSS Voice-to-Text ASR Substrate & Metered Input-Compute Billing', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('parses ASR config defaults, enable/disable rules, and validates bounds cleanly', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_asr_cfg_test',
    }

    const defCfg = loadRuntimeConfig(baseEnv)
    expect(defCfg.asrBaseUrl).toBe('')
    expect(defCfg.asrApiKey).toBe('')
    expect(defCfg.asrModel).toBe('moss-transcribe-diarize-flash-2026-09-02')
    expect(defCfg.asrTimeoutMs).toBe(25_000)
    expect(defCfg.asrMaxBytes).toBe(10 * 1024 * 1024)
    expect(defCfg.asrMaxDurationSec).toBe(120)
    expect(defCfg.asrEnabled).toBe(false)

    const enabledCfg = loadRuntimeConfig({
      ...baseEnv,
      ASR_BASE_URL: 'https://mock-asr.example.test/v1/',
      ASR_API_KEY: 'mock_asr_key_alpha',
      ASR_MODEL: 'moss-transcribe-diarize-pro',
      ASR_TIMEOUT_MS: '15000',
      ASR_MAX_BYTES: '4194304',
      ASR_MAX_DURATION_SEC: '90',
    })
    expect(enabledCfg.asrBaseUrl).toBe('https://mock-asr.example.test/v1')
    expect(enabledCfg.asrModel).toBe('moss-transcribe-diarize-pro')
    expect(enabledCfg.asrTimeoutMs).toBe(15_000)
    expect(enabledCfg.asrMaxBytes).toBe(4_194_304)
    expect(enabledCfg.asrMaxDurationSec).toBe(90)
    expect(enabledCfg.asrEnabled).toBe(true)

    const forcedOffCfg = loadRuntimeConfig({
      ...baseEnv,
      ASR_BASE_URL: 'https://mock-asr.example.test/v1',
      ASR_API_KEY: 'mock_asr_key_alpha',
      ASR_ENABLED: 'false',
    })
    expect(forcedOffCfg.asrEnabled).toBe(false)

    expect(() =>
      loadRuntimeConfig({ ...baseEnv, ASR_BASE_URL: 'ftp://invalid.test' }),
    ).toThrow(/ASR_BASE_URL/)
    expect(() => loadRuntimeConfig({ ...baseEnv, ASR_TIMEOUT_MS: '50' })).toThrow(/ASR_TIMEOUT_MS/)
    expect(() => loadRuntimeConfig({ ...baseEnv, ASR_MAX_BYTES: '512' })).toThrow(/ASR_MAX_BYTES/)
    expect(() => loadRuntimeConfig({ ...baseEnv, ASR_MAX_DURATION_SEC: '0' })).toThrow(
      /ASR_MAX_DURATION_SEC/,
    )
  })

  it('transcribeAudioWithProvider enforces response_format=json, fallback usage math, timeout 504, and strict secret scrubbing', async () => {
    const mockAsr = await createMockAsrServer()
    cleanups.push(() => mockAsr.close())
    const secretKey = 'sk-mock-secret-key-9876543210'

    // 1. Standard MOSS usage response
    const res1 = await transcribeAudioWithProvider({
      baseUrl: mockAsr.baseUrl,
      apiKey: secretKey,
      model: 'moss-transcribe-diarize-flash-2026-09-02',
      audioBytes: new Uint8Array(8192).fill(7),
      mimeType: 'audio/webm;codecs=opus',
      filename: 'clip.webm',
      timeoutMs: 5000,
    })
    expect(res1).toEqual({
      text: '请帮我核对第三章技术方案指标。',
      durationSeconds: 5,
      promptTokens: 150,
      completionTokens: 20,
      totalTokens: 170,
      model: 'moss-transcribe-diarize-flash-2026-09-02',
    })
    expect(mockAsr.captures[0]).toMatchObject({
      method: 'POST',
      url: '/v1/audio/transcriptions',
      authorization: `Bearer ${secretKey}`,
      model: 'moss-transcribe-diarize-flash-2026-09-02',
      responseFormat: 'json',
      filename: 'clip.webm',
      fileMime: 'audio/webm',
      fileBytes: 8192,
    })

    // 2. Fallback duration & tokens when provider omits usage
    mockAsr.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ text: '十个汉字语音测试内容' }))
    })
    const res2 = await transcribeAudioWithProvider({
      baseUrl: mockAsr.baseUrl,
      apiKey: secretKey,
      model: 'moss-transcribe-diarize-flash-2026-09-02',
      audioBytes: new Uint8Array(12_000).fill(3),
      mimeType: 'audio/mp4',
      filename: 'clip.m4a',
      timeoutMs: 5000,
    })
    expect(res2.durationSeconds).toBe(3)
    expect(res2.promptTokens).toBe(90)
    expect(res2.completionTokens).toBe(15)
    expect(res2.totalTokens).toBe(105)

    // 3. Key, origin, host & JSON-escaped URL scrubbing in upstream errors & network errors (P1-1)
    const mockOrigin = new URL(mockAsr.baseUrl).origin
    const mockHost = new URL(mockAsr.baseUrl).host
    const jsonEscapedBase = mockAsr.baseUrl.replace(/\//g, '\\/')
    mockAsr.setHandler((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          error: '401 Unauthorized',
          auth: `Authorization: Bearer ${secretKey}`,
          origin: `${mockOrigin}/audio`,
          escaped: jsonEscapedBase,
        }),
      )
    })
    await expect(
      transcribeAudioWithProvider({
        baseUrl: mockAsr.baseUrl,
        apiKey: secretKey,
        model: 'moss-transcribe-diarize-flash-2026-09-02',
        audioBytes: new Uint8Array(512).fill(1),
        mimeType: 'audio/webm',
        filename: 'err.webm',
        timeoutMs: 5000,
      }),
    ).rejects.toSatisfy((err: { status: number; code: string; message: string; details?: unknown }) => {
      const serialized = JSON.stringify({ message: err.message, details: err.details })
      expect(err.status).toBe(502)
      expect(err.code).toBe('asr_upstream_error')
      expect(err.details).toEqual({ upstreamStatus: 401 })
      expect(serialized).not.toContain(secretKey)
      expect(serialized).not.toContain('sk-mock-secret')
      expect(serialized).not.toContain(mockOrigin)
      expect(serialized).not.toContain(mockHost)
      expect(serialized).not.toContain(jsonEscapedBase)
      return true
    })

    // Network error with internal hostname MUST NOT leak hostname/port/key in 502 details
    await expect(
      transcribeAudioWithProvider({
        baseUrl: 'https://secret-asr-internal-999.invalid:8443/v1',
        apiKey: secretKey,
        model: 'moss-transcribe-diarize-flash-2026-09-02',
        audioBytes: new Uint8Array(512).fill(1),
        mimeType: 'audio/webm',
        filename: 'neterr.webm',
        timeoutMs: 5000,
        fetchImpl: async () => {
          throw new Error(
            `connect ECONNREFUSED secret-asr-internal-999.invalid:8443 with Bearer ${secretKey}`,
          )
        },
      }),
    ).rejects.toSatisfy((err: { status: number; code: string; message: string; details?: unknown }) => {
      const serialized = JSON.stringify({ message: err.message, details: err.details })
      expect(err.status).toBe(502)
      expect(err.code).toBe('asr_upstream_unreachable')
      expect(err.details).toEqual({ reason: 'network_error' })
      expect(serialized).not.toContain('secret-asr-internal-999.invalid')
      expect(serialized).not.toContain('8443')
      expect(serialized).not.toContain(secretKey)
      return true
    })

    const scrubbed = sanitizeAsrErrorText(
      `Bearer ${secretKey} failed at ${mockOrigin}/audio and ${jsonEscapedBase}`,
      [secretKey, mockAsr.baseUrl, mockOrigin, mockHost],
    )
    expect(scrubbed).not.toContain(secretKey)
    expect(scrubbed).not.toContain(mockOrigin)
    expect(scrubbed).not.toContain(mockHost)
    expect(scrubbed).not.toContain(jsonEscapedBase)

    // 4. Upstream timeout -> 504 asr_timeout
    mockAsr.setHandler(async (_req, res) => {
      await new Promise((r) => setTimeout(r, 600))
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"text":"late"}')
      }
    })
    await expect(
      transcribeAudioWithProvider({
        baseUrl: mockAsr.baseUrl,
        apiKey: secretKey,
        model: 'moss-transcribe-diarize-flash-2026-09-02',
        audioBytes: new Uint8Array(512).fill(1),
        mimeType: 'audio/webm',
        filename: 'slow.webm',
        timeoutMs: 150,
      }),
    ).rejects.toMatchObject({
      status: 504,
      code: 'asr_timeout',
    })
  })

  it(
    'executes full HTTP lifecycle: /me capability flag without secret leak, webm/mp4 transcribe, usage & credit ledger metering, idempotency, MIME/size/closed/tenant/timeout guards',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr95-voice-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockAsr = await createMockAsrServer()
      cleanups.push(() => mockAsr.close())

      const secretKey = 'sk-pr95-mock-never-leak-key'
      const adminToken = 'adm_pr95_voice_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_pr95_voice_secret',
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
        ASR_BASE_URL: mockAsr.baseUrl,
        ASR_API_KEY: secretKey,
        ASR_MODEL: 'moss-transcribe-diarize-flash-2026-09-02',
        ASR_TIMEOUT_MS: '2000',
        ASR_MAX_BYTES: '4096',
        ASR_MAX_DURATION_SEC: '60',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const alice = 'voice_user_alice'
      const bob = 'voice_user_bob'

      // 1. GET /api/container/v1/me exposes voiceTranscribeEnabled: true and ZERO secrets
      const meRes = await fetch(`${baseUrl}/api/container/v1/me`, {
        headers: { 'X-Subject': alice },
      })
      expect(meRes.status).toBe(200)
      const meText = await meRes.text()
      expect(meText).not.toContain(secretKey)
      expect(meText).not.toContain(mockAsr.baseUrl)
      const meJson = JSON.parse(meText) as { voiceTranscribeEnabled: boolean }
      expect(meJson.voiceTranscribeEnabled).toBe(true)

      // Seed Alice with 200 credits so PAYG metered billing works cleanly
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ subject: alice, amountCredits: 200, reason: 'Voice test balance' }),
      })

      // Create Alice's project
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ title: '语音输入测试项目' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // Spy on console.info to verify non-PII telemetry (NEVER logs transcript or API key)
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

      // 2. Happy path audio/webm;codecs=opus + billing & usage ledger verification
      const webmRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: {
          'X-Subject': alice,
          'Content-Type': 'audio/webm;codecs=opus',
          'X-Sandbox-Filename': 'note.webm',
          'X-Idempotency-Key': 'idem-voice-1',
        },
        body: new Uint8Array(1024).fill(9),
      })
      expect(webmRes.status).toBe(200)
      const webmBody = (await webmRes.json()) as {
        text: string
        durationSeconds: number
        usage: {
          promptTokens: number
          completionTokens: number
          totalTokens: number
          creditsCharged: number
        }
        model: string
      }
      expect(webmBody).toEqual({
        text: '请帮我核对第三章技术方案指标。',
        durationSeconds: 5,
        usage: {
          promptTokens: 150,
          completionTokens: 20,
          totalTokens: 170,
          creditsCharged: 20, // 170 billable tokens -> ceil(170/100) = 2 units * 10 credits = 20 credits
        },
        model: 'moss-transcribe-diarize-flash-2026-09-02',
      })

      // Verify structured telemetry log contains metrics and NEVER transcript text or API key
      const telemetryLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '))
      const voiceLog = telemetryLines.find((line) => line.includes('voice_transcribe_ok'))
      expect(voiceLog).toBeDefined()
      expect(voiceLog).toContain('mimeType=audio/webm')
      expect(voiceLog).toContain('bytes=1024')
      expect(voiceLog).toContain('durationSec=5')
      expect(voiceLog).toContain('textLen=15')
      expect(voiceLog).toContain('promptTokens=150')
      expect(voiceLog).toContain('latencyMs=')
      expect(voiceLog).not.toContain('请帮我核对第三章技术方案指标')
      expect(voiceLog).not.toContain(secretKey)

      // Verify project usage summary + frontdesk lane report + credit ledger
      const usageRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/usage`, {
        headers: { 'X-Subject': alice },
      })
      expect(usageRes.status).toBe(200)
      const usageJson = (await usageRes.json()) as {
        usageSummary: {
          inputTokens: number
          outputTokens: number
          billableTokens: number
          overageCreditsCharged: number
        }
        history: Array<{ lane: string | null; inputTokens: number; outputTokens: number; chargedCredits: number }>
      }
      expect(usageJson.usageSummary.inputTokens).toBe(150)
      expect(usageJson.usageSummary.outputTokens).toBe(20)
      expect(usageJson.usageSummary.billableTokens).toBe(170)
      expect(usageJson.usageSummary.overageCreditsCharged).toBe(20)
      expect(usageJson.history[0]).toMatchObject({
        lane: 'frontdesk',
        inputTokens: 150,
        outputTokens: 20,
        chargedCredits: 20,
      })

      // Duplicate X-Idempotency-Key MUST NOT double-bill wallet credits
      const dupRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: {
          'X-Subject': alice,
          'Content-Type': 'audio/webm',
          'X-Idempotency-Key': 'idem-voice-1',
        },
        body: new Uint8Array(1024).fill(9),
      })
      expect(dupRes.status).toBe(200)
      const creditsAfterDup = (await (
        await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { 'X-Subject': alice } })
      ).json()) as { account: { balanceCredits: number } }
      expect(creditsAfterDup.account.balanceCredits).toBe(180) // 200 - 20 once, zero double-charge

      // 3. Happy path audio/wav (16kHz PCM WAV) + empty ASR emits voice_transcribe_empty telemetry
      runtime.accessGate.markTurnInFlight(project.id)
      mockAsr.setHandler((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            usage: { type: 'duration', seconds: 4, input_audio_seconds: 4, prompt_tokens: 138, completion_tokens: 1, total_tokens: 139 },
            text: '',
          }),
        )
      })
      const wavEmptyRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: {
          'X-Subject': alice,
          'Content-Type': 'audio/wav',
          'X-Sandbox-Filename': 'dictation-test.wav',
        },
        body: new Uint8Array(1024).fill(5),
      })
      expect(wavEmptyRes.status).toBe(200)
      expect(mockAsr.captures[mockAsr.captures.length - 1]?.fileMime).toBe('audio/wav')
      expect(mockAsr.captures[mockAsr.captures.length - 1]?.filename).toBe('dictation-test.wav')
      const emptyLog = infoSpy.mock.calls
        .map((args) => args.map(String).join(' '))
        .find((line) => line.includes('voice_transcribe_empty'))
      expect(emptyLog).toBeDefined()
      expect(emptyLog).toContain('mimeType=audio/wav')
      expect(emptyLog).toContain('bytes=1024')
      expect(emptyLog).toContain('textLen=0')
      expect(emptyLog).toContain('promptTokens=138')
      runtime.accessGate.clearTurnInFlight(project.id)

      const callsBeforeGuards = mockAsr.captures.length

      // 4. Tenant isolation: Bob -> 403, missing project -> 404, unauthenticated -> 401
      const bobRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': bob, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(256).fill(1),
      })
      expect(bobRes.status).toBe(403)

      const missingRes = await fetch(`${baseUrl}/api/container/v1/projects/prj_missing_999/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': alice, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(256).fill(1),
      })
      expect(missingRes.status).toBe(404)

      const unauthRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/webm' },
        body: new Uint8Array(256).fill(1),
      })
      expect(unauthRes.status).toBe(401)

      // 5. Validation: invalid MIME -> 400, empty -> 400, oversized (> 4096) -> 413, duration > 60s -> 400
      const badMimeRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': alice, 'Content-Type': 'image/png' },
        body: new Uint8Array(256).fill(1),
      })
      expect(badMimeRes.status).toBe(400)

      const emptyRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': alice, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(0),
      })
      expect(emptyRes.status).toBe(400)

      const oversizedRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': alice, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(5000).fill(2),
      })
      expect(oversizedRes.status).toBe(413)

      const tooLongRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: {
          'X-Subject': alice,
          'Content-Type': 'audio/webm',
          'X-Voice-Duration-Sec': '95',
        },
        body: new Uint8Array(256).fill(2),
      })
      expect(tooLongRes.status).toBe(400)

      // Verify ZERO upstream MOSS calls occurred on any rejected request above
      expect(mockAsr.captures.length).toBe(callsBeforeGuards)

      // 6. Zero-balance PAYG user (Bob on his own project) -> 402 insufficient_credits_for_overage
      const bobProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': bob },
        body: JSON.stringify({ title: 'Bob 零余额项目' }),
      })
      const { project: bobProj } = (await bobProjRes.json()) as { project: { id: string } }
      const bobZeroRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${bobProj.id}/voice/transcribe`,
        {
          method: 'POST',
          headers: { 'X-Subject': bob, 'Content-Type': 'audio/webm' },
          body: new Uint8Array(512).fill(4),
        },
      )
      expect(bobZeroRes.status).toBe(402)
      expect(mockAsr.captures.length).toBe(callsBeforeGuards)

      // 7. Cancelled project -> 409 project_closed
      await runtime.store.pool.query(`UPDATE projects SET status = 'cancelled' WHERE id = $1`, [
        project.id,
      ])
      const closedRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': alice, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(512).fill(4),
      })
      expect(closedRes.status).toBe(409)
      expect(mockAsr.captures.length).toBe(callsBeforeGuards)

      // 8. Upstream error echoing secret key, origin & JSON-escaped URL -> 502 with scrubbed response
      await runtime.store.pool.query(`UPDATE projects SET status = 'in_progress' WHERE id = $1`, [
        project.id,
      ])
      const httpMockOrigin = new URL(mockAsr.baseUrl).origin
      const httpEscapedBase = mockAsr.baseUrl.replace(/\//g, '\\/')
      mockAsr.setHandler((_req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: '401 Unauthorized',
            auth: `Bearer ${secretKey}`,
            origin: `${httpMockOrigin}/audio`,
            escaped: httpEscapedBase,
          }),
        )
      })
      const errRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': alice, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(512).fill(4),
      })
      expect(errRes.status).toBe(502)
      const errText = await errRes.text()
      expect(errText).not.toContain(secretKey)
      expect(errText).not.toContain(httpMockOrigin)
      expect(errText).not.toContain(httpEscapedBase)
      expect(JSON.parse(errText)).toMatchObject({
        error: { code: 'asr_upstream_error', details: { upstreamStatus: 401 } },
      })
    },
  )

  it(
    'enforces PR #83 daily token cap (429 for unfunded free-trial, allowed for funded balance) and returns 503 asr_not_configured when disabled',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr95-gate-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockAsr = await createMockAsrServer()
      cleanups.push(() => mockAsr.close())

      const adminToken = 'adm_pr95_gate_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_pr95_gate_secret',
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
        DAILY_ACCOUNT_TOKEN_CAP: '100',
        ASR_BASE_URL: mockAsr.baseUrl,
        ASR_API_KEY: 'sk-gate-mock-key',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      // Unfunded trial user: first transcription consumes 170 tokens (>= 100 cap), second gets 429
      const trialSubj = 'trial_voice_user'
      const p1 = (
        (await (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': trialSubj },
            body: JSON.stringify({ title: 'Trial Voice' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      const firstRes = await fetch(`${baseUrl}/api/container/v1/projects/${p1.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': trialSubj, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(512).fill(1),
      })
      expect(firstRes.status).toBe(200)

      const blockedRes = await fetch(`${baseUrl}/api/container/v1/projects/${p1.id}/voice/transcribe`, {
        method: 'POST',
        headers: { 'X-Subject': trialSubj, 'Content-Type': 'audio/webm' },
        body: new Uint8Array(512).fill(1),
      })
      expect(blockedRes.status).toBe(429)
      const blockedJson = (await blockedRes.json()) as { error: { code: string } }
      expect(blockedJson.error.code).toBe('DAILY_QUOTA_EXCEEDED')

      // Funded balance exempts user from free-trial DAILY_ACCOUNT_TOKEN_CAP per PR #83!
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ subject: trialSubj, amountCredits: 100, reason: 'Funded topup' }),
      })
      const unblockedRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${p1.id}/voice/transcribe`,
        {
          method: 'POST',
          headers: { 'X-Subject': trialSubj, 'Content-Type': 'audio/webm' },
          body: new Uint8Array(512).fill(1),
        },
      )
      expect(unblockedRes.status).toBe(200)

      // Separate runtime with ASR disabled -> /me voiceTranscribeEnabled=false & route 503 asr_not_configured
      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const storageDir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-pr95-disabled-'))
      cleanups.push(() => rm(storageDir2, { recursive: true, force: true }))
      const disabledRuntime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db2.databaseUrl,
        STORAGE_DIR: storageDir2,
        BRIDGE_TOKEN: 'brg_pr95_off_secret',
        AUTH_MODE: 'dev_header',
      })
      cleanups.push(() => disabledRuntime.close())

      const meOff = (await (
        await fetch(`${disabledRuntime.baseUrl}/api/container/v1/me`, {
          headers: { 'X-Subject': trialSubj },
        })
      ).json()) as { voiceTranscribeEnabled: boolean }
      expect(meOff.voiceTranscribeEnabled).toBe(false)

      const p2 = (
        (await (
          await fetch(`${disabledRuntime.baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': trialSubj },
            body: JSON.stringify({ title: 'Disabled ASR' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      const offRes = await fetch(
        `${disabledRuntime.baseUrl}/api/container/v1/projects/${p2.id}/voice/transcribe`,
        {
          method: 'POST',
          headers: { 'X-Subject': trialSubj, 'Content-Type': 'audio/webm' },
          body: new Uint8Array(512).fill(1),
        },
      )
      expect(offRes.status).toBe(503)
      const offErr = (await offRes.json()) as { error: { code: string } }
      expect(offErr.error.code).toBe('asr_not_configured')
    },
  )
})
