import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { loadRuntimeConfig } from '../server/config.ts'
import {
  sanitizeAsrErrorText,
  transcribeAudioWithProvider,
} from '../server/domains/voice/asr-client.ts'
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

function makePcmWav(amplitude: number, durationMs = 300, sampleRate = 16_000): Buffer {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  if (amplitude > 0) {
    for (let i = 0; i < numSamples; i += 1) {
      const sample = Math.round(Math.sin((i / sampleRate) * 440 * 2 * Math.PI) * amplitude)
      buf.writeInt16LE(sample, 44 + i * 2)
    }
  }
  return buf
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('Decoupled Gemini ASR Provider (`ASR_PROVIDER=gemini | openai_compat`)', () => {
  it('loads decoupled config defaults cleanly without affecting openai_compat', () => {
    const defaultCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_cfg_1',
    })
    expect(defaultCfg.asrProvider).toBe('openai_compat')
    expect(defaultCfg.asrModel).toBe('moss-transcribe-diarize-flash-2026-09-02')
    expect(defaultCfg.asrEnabled).toBe(false)
    expect(defaultCfg.voiceLiveEnabled).toBe(false)

    const geminiCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_cfg_2',
      ASR_PROVIDER: 'gemini',
      GEMINI_API_KEY: 'AQ.fake_test_key_for_unit_test_only',
      VOICE_LIVE_ENABLED: 'true',
      VOICE_LIVE_PROVIDER: 'gemini',
    })
    expect(geminiCfg.asrProvider).toBe('gemini')
    expect(geminiCfg.asrBaseUrl).toBe('https://generativelanguage.googleapis.com/v1beta')
    expect(geminiCfg.asrModel).toBe('gemini-transcribe-1')
    expect(geminiCfg.asrEnabled).toBe(true)
    expect(geminiCfg.voiceLiveEnabled).toBe(true)
    expect(geminiCfg.voiceLiveProvider).toBe('gemini')
    expect(geminiCfg.voiceLiveModel).toBe('gemini-3.8-live')
  })

  it('calls Gemini generateContent with x-goog-api-key header (never in URL), scrubs keys, and guards silence', async () => {
    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    let capturedBody: Record<string, unknown> = {}
    let fetchCalls = 0

    const fakeKey = 'AQ.Ab8RN6FakeSecretToken1234567890'
    const fakeFetch: typeof fetch = async (input, init) => {
      fetchCalls += 1
      capturedUrl = String(input)
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: '你好，这是谷歌语音转写测试。' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 95,
            candidatesTokenCount: 12,
            totalTokenCount: 107,
          },
          modelVersion: 'gemini-transcribe-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    // 1. Non-silent WAV invokes Gemini generateContent with x-goog-api-key header
    const speechRes = await transcribeAudioWithProvider({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: fakeKey,
      model: 'gemini-transcribe-1',
      audioBytes: makePcmWav(10_000, 400),
      mimeType: 'audio/wav',
      filename: 'speech.wav',
      fetchImpl: fakeFetch,
    })
    expect(fetchCalls).toBe(1)
    expect(capturedUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent',
    )
    expect(capturedUrl).not.toContain(fakeKey)
    expect(capturedHeaders['x-goog-api-key']).toBe(fakeKey)
    expect((capturedBody?.generationConfig as Record<string, unknown>)?.temperature).toBe(0)
    expect(speechRes).toMatchObject({
      text: '你好，这是谷歌语音转写测试。',
      promptTokens: 95,
      completionTokens: 12,
      totalTokens: 107,
      model: 'gemini-transcribe-1',
    })

    // 2. All-zero silent PCM16 WAV short-circuits without calling upstream (zero hallucination!)
    const silentRes = await transcribeAudioWithProvider({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: fakeKey,
      model: 'gemini-3.5-flash-lite',
      audioBytes: makePcmWav(0, 400),
      mimeType: 'audio/wav',
      filename: 'silence.wav',
      fetchImpl: fakeFetch,
    })
    expect(fetchCalls).toBe(1)
    expect(silentRes.text).toBe('')
    expect(silentRes.totalTokens).toBe(0)

    // 3. [SILENT] sentinel from multimodal model (e.g. non-WAV silent webm) normalizes to ''
    const sentinelRes = await transcribeAudioWithProvider({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: fakeKey,
      model: 'gemini-3.5-flash-lite',
      audioBytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]),
      mimeType: 'audio/webm',
      filename: 'silence.webm',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '[SILENT]' }] } }],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 2, totalTokenCount: 42 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    expect(sentinelRes.text).toBe('')

    // 4. Secret scrubbing strips AQ.*, AIza*, and x-goog-api-key
    const scrubbed = sanitizeAsrErrorText(
      `Failed x-goog-api-key: ${fakeKey} alt AIzaSyFakeKey12345678901234567890`,
      [fakeKey],
    )
    expect(scrubbed).not.toContain('AQ.Ab8')
    expect(scrubbed).not.toContain('AIzaSy')
    expect(scrubbed).toContain('[REDACTED]')
  })
})

describe('Decoupled Realtime Voice Live (`POST /voice/live/session` + `WS /voice/live/:sessionId`)', () => {
  it(
    'enforces auth/invite/one-time-token/origin and bridges Gemini Live setup, audio, barge-in, transcript & turn_complete',
    { timeout: 30_000 },
    async () => {
      // 1. Start a real local mock Gemini BidiGenerateContent WS server
      const mockGeminiHttp = createServer()
      const mockGeminiWss = new WebSocketServer({ server: mockGeminiHttp })
      let receivedApiKeyHeader: string | undefined
      let receivedUpstreamUrl = ''
      const upstreamReceived: Array<Record<string, unknown>> = []

      mockGeminiWss.on('connection', (ws, req) => {
        receivedApiKeyHeader = String(req.headers['x-goog-api-key'] ?? '')
        receivedUpstreamUrl = req.url ?? ''
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          upstreamReceived.push(msg)
          if (msg.setup) {
            ws.send(JSON.stringify({ setupComplete: {} }))
            return
          }
          if (msg.clientContent) {
            const cc = msg.clientContent as { turns?: unknown[] }
            if (Array.isArray(cc.turns) && cc.turns.length === 0) {
              ws.send(JSON.stringify({ serverContent: { interrupted: true } }))
              return
            }
            ws.send(
              JSON.stringify({
                serverContent: {
                  inputTranscription: { text: '你好', finished: true },
                },
              }),
            )
            ws.send(
              JSON.stringify({
                serverContent: {
                  outputTranscription: { text: '收到，我在。', finished: true },
                  modelTurn: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: 'audio/pcm;rate=24000',
                          data: Buffer.from([1, 2, 3, 4]).toString('base64'),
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
      })

      await new Promise<void>((resolve) => mockGeminiHttp.listen(0, '127.0.0.1', () => resolve()))
      cleanups.push(
        () =>
          new Promise<void>((resolve) => {
            mockGeminiWss.close()
            mockGeminiHttp.close(() => resolve())
          }),
      )
      const mockGeminiPort = (mockGeminiHttp.address() as AddressInfo).port
      const mockGeminiWsUrl = `ws://127.0.0.1:${mockGeminiPort}/ws/bidi`

      // 2. Start real ContainerRuntime pointed at our local mock Gemini Live WS
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-voice-live-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const fakeGeminiKey = 'AQ.TestLiveSecret9988776655'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_voice_live_test',
        AUTH_MODE: 'local_account',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_INVITE_CODES: '131629',
        STARTER_GRANT_CREDITS: '2000',
        CORS_ALLOWED_ORIGINS: 'https://aistudio.google.com',
        VOICE_LIVE_ENABLED: 'true',
        VOICE_LIVE_PROVIDER: 'gemini',
        VOICE_LIVE_BASE_URL: mockGeminiWsUrl,
        VOICE_LIVE_MODEL: 'gemini-3.8-live',
        GEMINI_API_KEY: fakeGeminiKey,
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const wsBase = base.replace(/^http:/, 'ws:')

      // 3. Stranger guest sees voiceLiveEnabled: true on /me, but is blocked (403 requires_invite) on session mint
      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, { method: 'POST' })
      const { accessToken } = (await guestRes.json()) as { accessToken: string }
      const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      }

      const meRes = await fetch(`${base}/api/container/v1/me`, { headers: authHeaders })
      const meBody = (await meRes.json()) as { voiceLiveEnabled: boolean }
      expect(meBody.voiceLiveEnabled).toBe(true)

      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Live Voice Space' }),
      })
      const { project } = (await projRes.json()) as { project: { id: string } }

      const blockedRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/voice/live/session`,
        { method: 'POST', headers: authHeaders },
      )
      expect(blockedRes.status).toBe(403)

      // 4. Redeem invite -> mint one-time session ticket (201)
      const redeemRes = await fetch(`${base}/api/container/v1/auth/redeem-invite`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ code: '131629' }),
      })
      expect(redeemRes.status).toBe(200)

      const mintRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/voice/live/session`,
        { method: 'POST', headers: authHeaders },
      )
      expect(mintRes.status).toBe(201)
      const minted = (await mintRes.json()) as {
        sessionId: string
        wsPath: string
        sessionToken: string
        sampleRateIn: number
        sampleRateOut: number
        model: string
        provider: string
      }
      expect(minted.sampleRateIn).toBe(16000)
      expect(minted.sampleRateOut).toBe(24000)
      expect(minted.model).toBe('gemini-3.8-live')
      expect(minted.provider).toBe('gemini')

      // 5. Disallowed Origin rejected with 403; invalid token rejected with 401
      const badOriginCode = await new Promise<number>((resolve) => {
        const badWs = new WebSocket(`${wsBase}${minted.wsPath}?token=${minted.sessionToken}`, {
          headers: { Origin: 'https://evil.example.com' },
        })
        badWs.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        badWs.on('error', () => {})
      })
      expect(badOriginCode).toBe(403)

      const badTokCode = await new Promise<number>((resolve) => {
        const badWs = new WebSocket(`${wsBase}${minted.wsPath}?token=wrong_token`, {
          headers: { Origin: 'https://aistudio.google.com' },
        })
        badWs.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        badWs.on('error', () => {})
      })
      expect(badTokCode).toBe(401)

      // 6. Connect with valid one-time token + allowed Origin and run full bidirectional flow
      const received: Array<Record<string, unknown>> = []
      const clientWs = new WebSocket(`${wsBase}${minted.wsPath}?token=${minted.sessionToken}`, {
        headers: { Origin: 'https://aistudio.google.com' },
      })

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS bridge timeout')), 10_000)
        clientWs.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        clientWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          received.push(msg)
          if (msg.type === 'ready') {
            clientWs.send(
              JSON.stringify({
                type: 'audio',
                data: Buffer.from([10, 20, 30, 40]).toString('base64'),
              }),
            )
            clientWs.send(Buffer.from([50, 60, 70, 80]))
            clientWs.send(JSON.stringify({ type: 'end_turn' }))
            clientWs.send(JSON.stringify({ type: 'interrupt' }))
            clientWs.send(JSON.stringify({ type: 'text', text: '你好' }))
          }
          if (msg.type === 'turn_complete') {
            clearTimeout(timer)
            clientWs.close()
            resolve()
          }
        })
      })

      // Verify upstream auth used x-goog-api-key header (NEVER query param!)
      expect(receivedApiKeyHeader).toBe(fakeGeminiKey)
      expect(receivedUpstreamUrl).not.toContain(fakeGeminiKey)
      expect(upstreamReceived.some((m) => Boolean(m.setup))).toBe(true)
      expect(upstreamReceived.some((m) => Boolean((m.realtimeInput as Record<string, unknown>)?.audio))).toBe(
        true,
      )
      expect(
        upstreamReceived.some((m) => (m.realtimeInput as Record<string, unknown>)?.audioStreamEnd === true),
      ).toBe(true)

      // Verify normalized downstream frames
      expect(received.some((m) => m.type === 'ready' && m.sessionId === minted.sessionId)).toBe(true)
      expect(received.some((m) => m.type === 'interrupted')).toBe(true)
      expect(received.some((m) => m.type === 'transcript' && m.role === 'user' && m.text === '你好')).toBe(
        true,
      )
      expect(
        received.some((m) => m.type === 'transcript' && m.role === 'assistant' && m.text === '收到，我在。'),
      ).toBe(true)
      expect(
        received.some((m) => m.type === 'audio' && m.mimeType === 'audio/pcm;rate=24000'),
      ).toBe(true)
      expect(received.some((m) => m.type === 'turn_complete')).toBe(true)

      // 7. Reusing the consumed one-time token MUST be rejected with 401
      const reuseCode = await new Promise<number>((resolve) => {
        const reuseWs = new WebSocket(`${wsBase}${minted.wsPath}?token=${minted.sessionToken}`, {
          headers: { Origin: 'https://aistudio.google.com' },
        })
        reuseWs.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
        reuseWs.on('error', () => {})
      })
      expect(reuseCode).toBe(401)
    },
  )
})
