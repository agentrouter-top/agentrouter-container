// Full HTTP + PGlite + Mock MOSS Integration & PR #94 Dual-Pool Security Tests
// for PR #103 Meeting Capture & Long-Audio Ingest Substrate (`PR-A` — Zero ffmpeg!).
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRiffWavHeader, parseWavHeader } from '../server/domains/meetings/audio-magic.ts'
import { startContainerRuntime } from '../server/index.ts'

function makePcmWav(options: {
  durationSec: number
  sampleRate?: number
  amplitude?: number
  freqHz?: number
}): Uint8Array<ArrayBuffer> {
  const sampleRate = options.sampleRate ?? 16_000
  const totalSamples = Math.max(1, Math.round(sampleRate * options.durationSec))
  const dataBytes = totalSamples * 2
  const header = buildRiffWavHeader({
    dataBytes,
    sampleRate,
    channels: 1,
    bitsPerSample: 16,
    audioFormat: 1,
  })
  const out = new Uint8Array(44 + dataBytes)
  out.set(header, 0)
  const view = new DataView(out.buffer)
  const amp = Math.max(0, Math.min(1, options.amplitude ?? 0.25))
  const freq = options.freqHz ?? 440
  for (let i = 0; i < totalSamples; i += 1) {
    const val = amp === 0 ? 0 : Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp * 32767)
    view.setInt16(44 + i * 2, val, true)
  }
  return out
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function createTestDatabase() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

interface MockMossCapture {
  model: string
  responseFormat: string
  filename: string
  fileBytes: number
  wavDurationMs: number | null
}

async function createMockMossDiarizeServer() {
  const captures: MockMossCapture[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const bufs: Buffer[] = []
      for await (const c of req) bufs.push(typeof c === 'string' ? Buffer.from(c) : c)
      const ct = String(req.headers['content-type'] ?? '')
      const form = await new Response(Buffer.concat(bufs), { headers: { 'content-type': ct } }).formData()
      const fileEntry = form.get('file')
      let filename = ''
      let fileBytes = 0
      let wavDurationMs: number | null = null
      if (fileEntry && typeof fileEntry !== 'string') {
        filename = (fileEntry as File).name ?? ''
        const arr = new Uint8Array(await fileEntry.arrayBuffer())
        fileBytes = arr.byteLength
        wavDurationMs = parseWavHeader(arr)?.durationMs ?? null
      }
      const idx = captures.length
      const cap: MockMossCapture = {
        model: String(form.get('model') ?? ''),
        responseFormat: String(form.get('response_format') ?? ''),
        filename,
        fileBytes,
        wavDurationMs,
      }
      captures.push(cap)
      const durSec = wavDurationMs ? wavDurationMs / 1000 : 10
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (idx === 0) {
        res.end(
          JSON.stringify({
            usage: {
              type: 'duration',
              seconds: Math.round(durSec),
              input_audio_seconds: durSec,
              prompt_tokens: 210,
              completion_tokens: 60,
              total_tokens: 270,
            },
            duration: durSec,
            text: '大家好，今天我们核对需求收资表。另外旧系统数据迁移本次明确排除。',
            segments: [
              { id: 'seg_1', start: 0.2, end: 4.5, text: '大家好，今天我们核对需求收资表。', speaker: 'S01' },
              { id: 'seg_2', start: 5.2, end: 9.6, text: '另外旧系统数据迁移本次明确排除。', speaker: 'S02' },
            ],
          }),
        )
      } else {
        res.end(
          JSON.stringify({
            usage: {
              type: 'duration',
              seconds: Math.round(durSec),
              input_audio_seconds: durSec,
              prompt_tokens: 220,
              completion_tokens: 65,
              total_tokens: 285,
            },
            duration: durSec,
            text: '另外旧系统数据迁移本次明确排除。第一，新增接口鉴权要求。',
            segments: [
              { id: 'seg_1', start: 0.2, end: 4.6, text: '另外旧系统数据迁移本次明确排除。', speaker: 'S01' },
              { id: 'seg_2', start: 5.5, end: 11.2, text: '第一，新增接口鉴权要求。', speaker: 'S02' },
            ],
          }),
        )
      }
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    captures,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('PR #103 · Meeting Capture HTTP E2E, Archival, SSE & Dual-Pool Frontdesk Reserve', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it(
    'full HTTP E2E: V5 alias, estimate, authZ/guest 403, magic-byte block, chunk idempotency 201/200/409, silence ¥0 skip, 5s overlap finalize -> SSE + dir-index + hidden Range audio (excluded from ZIP) + speaker rename PR #96 (0 ASR cost) + handoff + PR #101 mesh',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr103-mtg-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const moss = await createMockMossDiarizeServer()
      cleanups.push(() => moss.close())

      const secretKey = 'sk-pr103-moss-never-leak'
      const adminToken = 'adm_pr103_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_pr103_secret',
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
        BILLING_MODE: 'payg',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '10',
        ASR_BASE_URL: moss.baseUrl,
        ASR_API_KEY: secretKey,
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const alice = 'mtg_alice'
      const bob = 'mtg_bob'
      const guest = 'gst_anonymous01'

      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject: alice, amountCredits: 3000, reason: 'Meeting test' }),
      })

      const projRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ title: '需求收资对齐项目', initReadme: true }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      // Capture SSE bus frames emitted during recording/transcription/finalize
      const sseEvents: string[] = []
      runtime.store.eventsBus.on(`meeting_session_updated:${project.id}`, () =>
        sseEvents.push('meeting_session_updated'),
      )
      runtime.store.eventsBus.on(`meeting_chunk_transcribed:${project.id}`, () =>
        sseEvents.push('meeting_chunk_transcribed'),
      )
      runtime.store.eventsBus.on(`meeting_session_finalized:${project.id}`, () =>
        sseEvents.push('meeting_session_finalized'),
      )

      // Guest -> 403 guest_forbidden; Cross-tenant Bob -> 403 forbidden
      expect(
        (await fetch(`${baseUrl}/api/projects/${project.id}/meetings/estimate`, { headers: { 'X-Subject': guest } }))
          .status,
      ).toBe(403)
      expect(
        (await fetch(`${baseUrl}/api/projects/${project.id}/meetings/estimate`, { headers: { 'X-Subject': bob } }))
          .status,
      ).toBe(403)

      const est = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/meetings/estimate?durationSec=3600`, {
          headers: { 'X-Subject': alice },
        })
      ).json()) as { enabled: boolean; estimatedCreditsPerMin: number; workerQuotaState: string }
      expect(est).toMatchObject({
        enabled: true,
        estimatedCreditsPerMin: 12,
        workerQuotaState: 'available',
      })

      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

      const createRes = await fetch(`${baseUrl}/api/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ sourceKind: 'live_recording', title: '需求收资对齐会' }),
      })
      expect(createRes.status).toBe(201)
      const { session } = (await createRes.json()) as { session: { id: string } }

      // Second active live recording -> 409 active_live_meeting_exists
      const dupLiveRes = await fetch(`${baseUrl}/api/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ sourceKind: 'live_recording' }),
      })
      expect(dupLiveRes.status).toBe(409)
      expect(((await dupLiveRes.json()) as { error: { details: { existingSessionId: string } } }).error.details.existingSessionId).toBe(session.id)

      // Spoofed HTML disguised as audio/wav -> 400 invalid_audio_magic_bytes
      const spoofRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/0`,
        {
          method: 'PUT',
          headers: {
            'X-Subject': alice,
            'Content-Type': 'audio/wav',
            'X-Idempotency-Key': 'chunk-spoof-0',
          },
          body: Buffer.from('<!doctype html><html><body>not audio</body></html>'),
        },
      )
      expect(spoofRes.status).toBe(400)
      expect(moss.captures.length).toBe(0)

      // Chunk 0 (10s spoken WAV): 201 -> 200 deduplicated -> 409 conflict
      const wav0 = makePcmWav({ durationSec: 10, amplitude: 0.25, freqHz: 330 })
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/0`, {
            method: 'PUT',
            headers: {
              'X-Subject': alice,
              'Content-Type': 'audio/wav',
              'X-Idempotency-Key': 'idem-c0',
              'X-Chunk-Sha256': sha256Hex(wav0),
              'X-Chunk-Offset-Ms': '0',
            },
            body: wav0,
          })
        ).status,
      ).toBe(201)

      const c0Retry = await fetch(
        `${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/0`,
        {
          method: 'PUT',
          headers: {
            'X-Subject': alice,
            'Content-Type': 'audio/wav',
            'X-Idempotency-Key': 'idem-c0',
            'X-Chunk-Sha256': sha256Hex(wav0),
          },
          body: wav0,
        },
      )
      expect(c0Retry.status).toBe(200)
      expect(((await c0Retry.json()) as { deduplicated: boolean }).deduplicated).toBe(true)

      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/0`, {
            method: 'PUT',
            headers: {
              'X-Subject': alice,
              'Content-Type': 'audio/wav',
              'X-Idempotency-Key': 'idem-c0',
            },
            body: makePcmWav({ durationSec: 10, amplitude: 0.4, freqHz: 500 }),
          })
        ).status,
      ).toBe(409)

      // Chunk 1: pure silence WAV -> transcribed immediately at ¥0 / 0 MOSS calls!
      const c1Res = await fetch(
        `${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/1`,
        {
          method: 'PUT',
          headers: {
            'X-Subject': alice,
            'Content-Type': 'audio/wav',
            'X-Idempotency-Key': 'idem-c1',
            'X-Chunk-Offset-Ms': '10000',
          },
          body: makePcmWav({ durationSec: 5, amplitude: 0 }),
        },
      )
      expect(c1Res.status).toBe(201)
      expect(await c1Res.json()).toMatchObject({ chunk: { status: 'transcribed', isSilent: true } })

      // Chunk 2: spoken WAV -> server prepends 5s PCM overlap from chunk 0
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/2`, {
            method: 'PUT',
            headers: {
              'X-Subject': alice,
              'Content-Type': 'audio/wav',
              'X-Idempotency-Key': 'idem-c2',
              'X-Chunk-Offset-Ms': '15000',
            },
            body: makePcmWav({ durationSec: 8, amplitude: 0.25, freqHz: 440 }),
          })
        ).status,
      ).toBe(201)

      // Live starred bookmark + missing-chunks 409 check + finalize
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/bookmarks`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
            body: JSON.stringify({ offsetMs: 6000, tag: 'excluded', note: '旧系统不迁', idempotencyKey: 'bk-1' }),
          })
        ).status,
      ).toBe(201)

      const badFinRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/meetings/${session.id}/finalize`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ expectedChunkCount: 4 }),
        },
      )
      expect(badFinRes.status).toBe(409)
      expect(((await badFinRes.json()) as { error: { details: { missingSeqs: number[] } } }).error.details.missingSeqs).toEqual([3])

      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/finalize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
            body: JSON.stringify({ expectedChunkCount: 3 }),
          })
        ).status,
      ).toBe(202)

      for (let i = 0; i < 6; i += 1) {
        await runtime.meetingWorker.runOnce()
        const cur = await runtime.store.meetings.getSessionDetail(project.id, session.id, alice)
        if (cur.status === 'completed') break
      }

      const detail = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}`, {
          headers: { 'X-Subject': alice },
        })
      ).json()) as {
        session: { status: string; transcriptFileId: string; transcriptPath: string; audioFileId: string }
        segments: Array<{ speaker: string; text: string }>
      }
      expect(detail.session.status).toBe('completed')
      expect(detail.session.transcriptPath).toMatch(/^01-原始资料\/会议记录\/\d{4}-\d{2}-\d{2}_.*会议纪要\.md$/)
      expect(detail.segments.length).toBe(3)
      expect(moss.captures.length).toBe(2)
      expect(moss.captures[1]?.wavDurationMs).toBe(13_000)
      expect(sseEvents).toContain('meeting_session_updated')
      expect(sseEvents).toContain('meeting_chunk_transcribed')
      expect(sseEvents).toContain('meeting_session_finalized')

      // Hidden Range-seekable audio (206) excluded from official ZIP pack + 0-token README dir-index refresh
      const rangeRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/files/${detail.session.audioFileId}/download?inline=1`,
        { headers: { 'X-Subject': alice, Range: 'bytes=0-43' } },
      )
      expect(rangeRes.status).toBe(206)
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/artifacts/pack.zip?kind=official`, {
            headers: { 'X-Subject': alice },
          })
        ).status,
      ).not.toBe(200)

      const readmeJson = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/readme`, { headers: { 'X-Subject': alice } })
      ).json()) as { markdown: string }
      expect(readmeJson.markdown).toContain('01-原始资料')

      // Speaker rename re-renders archived .md in place (PR #96 v1 -> v2) with 0 ASR calls!
      const renameRes = await fetch(
        `${baseUrl}/api/projects/${project.id}/meetings/${session.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ speakerMap: { S01: '张总（甲方）' } }),
        },
      )
      expect(renameRes.status).toBe(200)
      expect(((await renameRes.json()) as { reRenderedTranscript: boolean }).reRenderedTranscript).toBe(true)
      expect(moss.captures.length).toBe(2)

      const mdText = await (
        await fetch(`${baseUrl}/api/projects/${project.id}/files/${detail.session.transcriptFileId}/download`, {
          headers: { 'X-Subject': alice },
        })
      ).text()
      expect(mdText).toContain('张总（甲方）')
      expect(mdText).toContain('旧系统不迁')
      expect(mdText).not.toContain('mtg_')

      const versJson = (await (
        await fetch(`${baseUrl}/api/projects/${project.id}/files/${detail.session.transcriptFileId}/versions`, {
          headers: { 'X-Subject': alice },
        })
      ).json()) as { versions: Array<{ versionNum: number }> }
      expect(versJson.versions.length).toBeGreaterThanOrEqual(2)

      // Idempotent handoff -> customer text event + PR #101 meeting.handoff passive_index mesh signal
      const h1 = await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({}),
      })
      expect(h1.status).toBe(201)
      const h1Json = (await h1.json()) as { deduplicated: boolean; event: { payload: { meta?: Record<string, unknown> } } }
      expect(h1Json.deduplicated).toBe(false)
      expect(h1Json.event.payload.meta?.kind).toBe('meeting_handoff')

      const h2 = await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({}),
      })
      expect(h2.status).toBe(200)
      expect(((await h2.json()) as { deduplicated: boolean }).deduplicated).toBe(true)

      const sigRes = await runtime.store.pool.query(
        `SELECT topic, from_uri, wakeup_policy FROM platform_signals WHERE topic = 'meeting.handoff'`,
      )
      expect(sigRes.rows.length).toBe(1)
      expect(sigRes.rows[0]?.from_uri).toBe(`source://${alice}/meeting_asr/${session.id}`)
      expect(sigRes.rows[0]?.wakeup_policy).toBe('passive_index')

      // Non-PII telemetry verification
      const logs = infoSpy.mock.calls.map((args) => args.map(String).join(' ')).join('\n')
      expect(logs).toContain('meeting_chunk_asr_ok')
      expect(logs).toContain('meeting_session_finalized')
      expect(logs).not.toContain('核对需求收资表')
      expect(logs).not.toContain('旧系统不迁')
      expect(logs).not.toContain(secretKey)
    },
  )

  it(
    'PR #94 Dual-Pool Frontdesk Reserve inviolability: budget ceiling pauses ASR while keeping chunk uploads zero-loss & Frontdesk chat open + 7-day chunk reaper',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr103-reserve-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const moss = await createMockMossDiarizeServer()
      cleanups.push(() => moss.close())

      const adminToken = 'adm_pr103_res'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_pr103_res',
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
        BILLING_MODE: 'payg',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '100',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '50',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '50',
        ASR_BASE_URL: moss.baseUrl,
        ASR_API_KEY: 'sk-reserve-test',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const alice = 'mtg_reserve_alice'

      // ¥11.00 = ¥10.00 (1000) Frontdesk Reserve + ¥1.00 (100) worker spendable
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject: alice, amountCredits: 1100, reason: 'Reserve boundary' }),
      })

      const { project } = (await (
        await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ title: '保底保护线测试项目' }),
        })
      ).json()) as { project: { id: string } }

      const sRes = await fetch(`${baseUrl}/api/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ sourceKind: 'live_recording', title: '保底测试', budgetCeilingCredits: 100 }),
      })
      expect(sRes.status).toBe(201)
      const { session } = (await sRes.json()) as { session: { id: string } }

      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/0`, {
            method: 'PUT',
            headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'res-c0' },
            body: makePcmWav({ durationSec: 5, amplitude: 0.25 }),
          })
        ).status,
      ).toBe(201)
      await runtime.meetingWorker.runOnce()

      // Wallet MUST NEVER breach ¥10.00 (1000) Frontdesk Reserve!
      const credJson = (await (
        await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { 'X-Subject': alice } })
      ).json()) as { account: { balanceCredits: number } }
      expect(credJson.account.balanceCredits).toBe(1000)

      // Chunk 1 still uploads zero-loss (201) as 'uploaded' while ASR pauses cleanly (0 extra MOSS calls)
      const callsAfterC0 = moss.captures.length
      const up1 = await fetch(
        `${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/1`,
        {
          method: 'PUT',
          headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'res-c1' },
          body: makePcmWav({ durationSec: 5, amplitude: 0.25 }),
        },
      )
      expect(up1.status).toBe(201)
      expect(await up1.json()).toMatchObject({
        chunk: { status: 'uploaded' },
        session: { asrPausedReason: 'budget_ceiling' },
      })

      await runtime.meetingWorker.runOnce()
      expect(moss.captures.length).toBe(callsAfterC0)

      // Frontdesk chat remains 100% open & funded on protected reserve
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
            body: JSON.stringify({ body: '主顾问请帮我看下当前项目进度' }),
          })
        ).status,
      ).toBe(201)

      // 7-day raw-chunk retention reaper purges expired finalized sessions
      await runtime.store.pool.query(
        `UPDATE meeting_sessions
         SET status = 'completed', finalized_at = NOW() - INTERVAL '9 days', raw_chunks_purged_at = NULL
         WHERE id = $1`,
        [session.id],
      )
      expect(await runtime.meetingWorker.reapOnce()).toBe(1)
      const checkReap = await runtime.store.pool.query(
        `SELECT raw_chunks_purged_at FROM meeting_sessions WHERE id = $1`,
        [session.id],
      )
      expect(checkReap.rows[0]?.raw_chunks_purged_at).not.toBeNull()
    },
  )
})
