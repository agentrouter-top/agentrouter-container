// PR #103 Round-1 Red-Team Regression Suite (P0 #1 + P1 #4, #5, #6, #7).
// Verifies Dual-Pool Frontdesk Reserve enforcement on already_leased sessions + lease release,
// chunk concurrency blob safety & closed-session guard, presign state/sha/duration/storage quotas,
// cross-tenant archiver HoL isolation & multi-replica claim guard, and cross-tenant targetDeliverableFileId authZ.
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'
import { buildRiffWavHeader } from '../server/domains/meetings/audio-magic.ts'
import { archiveSingleMeetingSession } from '../server/domains/meetings/meeting-archiver.ts'
import { signMeetingImportToken } from '../server/domains/meetings/meetings-helpers.ts'

function makePcmWav(durationSec: number, freqHz = 440): Uint8Array<ArrayBuffer> {
  const sampleRate = 16_000
  const totalSamples = Math.max(1, Math.round(sampleRate * durationSec))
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
  for (let i = 0; i < totalSamples; i += 1) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.25 * 32767), true)
  }
  return out
}

function makeFakeM4a(): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(32)
  buf.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00], 0)
  buf.set([0x69, 0x73, 0x6f, 0x6d, 0x4d, 0x34, 0x41, 0x20], 16)
  return buf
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

async function createMockMossServer() {
  let calls = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      calls += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          text: `第${calls}段测试转写内容。`,
          duration: 10,
          usage: { type: 'tokens', input_tokens: 1800, output_tokens: 800, total_tokens: 2600 },
          segments: [{ id: `s_${calls}`, start: 0.2, end: 8.5, text: `第${calls}段测试转写内容。`, speaker: 'S01' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getCalls: () => calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn().catch(() => {})
  }
})

async function bootRuntime(options: {
  maxProjectStorageBytes?: number
  overageUnitTokens?: number
  overageCreditsPerUnit?: number
} = {}) {
  const db = await createTestDatabase()
  cleanups.push(() => db.close())
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mtg-r1-'))
  cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
  const moss = await createMockMossServer()
  cleanups.push(() => moss.close())

  const adminToken = 'adm_r1_secret'
  const sessionSecret = 'session-r1-secret'
  const runtime = await startContainerRuntime({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: db.databaseUrl,
    STORAGE_DIR: tmpDir,
    AUTH_MODE: 'dev_header',
    CONTAINER_RECIPE: 'generic',
    BILLING_MODE: 'payg',
    BRIDGE_TOKEN: 'bridge-r1-secret',
    ADMIN_TOKEN: adminToken,
    SESSION_SECRET: sessionSecret,
    ASR_BASE_URL: moss.baseUrl,
    ASR_API_KEY: 'sk-moss-r1-secret',
    ASR_MODEL: 'moss-transcribe-diarize-flash-2026-09-02',
    MEETING_WORKER_POLL_MS: '0',
    MEETING_WORKER_CONCURRENCY: '1',
    USAGE_QUOTA_ENABLED: 'true',
    USAGE_QUOTA_INCLUDED_TOKENS: '0',
    USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
    USAGE_QUOTA_OVERAGE_UNIT_TOKENS: String(options.overageUnitTokens ?? 100),
    USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: String(options.overageCreditsPerUnit ?? 50),
    USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '50',
    ...(options.maxProjectStorageBytes
      ? { MAX_PROJECT_STORAGE_BYTES: String(options.maxProjectStorageBytes) }
      : {}),
  })
  cleanups.push(() => runtime.close())
  return { runtime, moss, baseUrl: runtime.baseUrl, adminToken, sessionSecret }
}

describe('PR #103 Round-1 Red-Team Regressions (P0 #1, P1 #4, #5, #6, #7)', () => {
  it(
    'P0 #1: already_leased session pauses as reserve_only at ¥10 reserve (default ¥15 ceiling) with 0 extra MOSS calls & releases soft-lease',
    { timeout: 30_000 },
    async () => {
      const { runtime, moss, baseUrl, adminToken } = await bootRuntime()
      const alice = 'usr_r1_reserve'

      // Grant ¥11.00 (1100 credits = only ¥1.00 above the ¥10.00 Frontdesk Reserve)
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject: alice, amountCredits: 1100, reason: 'r1-p0-1' }),
      })
      const { project } = (await (
        await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ title: 'P0 Reserve Test' }),
        })
      ).json()) as { project: { id: string } }

      // Use DEFAULT budgetCeilingCredits (1500 = ¥15.00), NOT 100!
      const sRes = await fetch(`${baseUrl}/api/projects/${project.id}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ sourceKind: 'live_recording', title: '默认上限保底验证' }),
      })
      expect(sRes.status).toBe(201)
      const { session } = (await sRes.json()) as { session: { id: string; budgetCeilingCredits: number } }
      expect(session.budgetCeilingCredits).toBe(1500)

      // Chunk 0 runs MOSS, drains balance from 1100 -> 1000 (reserve intact!), charged_credits = 100 (< 1500!)
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/0`, {
            method: 'PUT',
            headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'p0-c0' },
            body: makePcmWav(5, 440),
          })
        ).status,
      ).toBe(201)
      await runtime.meetingWorker.runOnce()
      await runtime.meetingWorker.runOnce()
      expect(moss.getCalls()).toBe(1)

      // Upload Chunk 1 -> queued -> worker runs -> MUST pause as reserve_only with 0 extra MOSS calls!
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}/chunks/1`, {
            method: 'PUT',
            headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'p0-c1' },
            body: makePcmWav(5, 520),
          })
        ).status,
      ).toBe(201)
      await runtime.meetingWorker.runOnce()
      await runtime.meetingWorker.runOnce()
      expect(moss.getCalls()).toBe(1)

      const detailRes = await fetch(`${baseUrl}/api/projects/${project.id}/meetings/${session.id}`, {
        headers: { 'X-Subject': alice },
      })
      const detail = (await detailRes.json()) as {
        session: { asrPausedReason: string | null }
        chunks: Array<{ seq: number; status: string }>
      }
      expect(detail.session.asrPausedReason).toBe('reserve_only')
      expect(detail.chunks.find((c) => c.seq === 1)?.status).toBe('uploaded')

      // Verify worker_dispatch_leases.status === 'released' and lane_lease_dispatch_id IS NULL
      const leaseCheck = await runtime.store.pool.query(
        `SELECT status FROM worker_dispatch_leases WHERE dispatch_id = $1`,
        [`mtg:${session.id}`],
      )
      expect(leaseCheck.rows[0]?.status).toBe('released')
      const sessLeaseCheck = await runtime.store.pool.query(
        `SELECT lane_lease_dispatch_id FROM meeting_sessions WHERE id = $1`,
        [session.id],
      )
      expect(sessLeaseCheck.rows[0]?.lane_lease_dispatch_id).toBeNull()

      // Wallet balance strictly intact at ¥10.00 reserve (1000 credits)
      const credJson = (await (
        await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { 'X-Subject': alice } })
      ).json()) as { account: { balanceCredits: number } }
      expect(credJson.account.balanceCredits).toBe(1000)
    },
  )

  it(
    'P1 #4, #5, #6, #7: chunk blob safety, presign/storage quota guards, archiver HoL isolation & multi-replica claim, targetDeliverableFileId authZ',
    { timeout: 30_000 },
    async () => {
      const { runtime, baseUrl, adminToken, sessionSecret } = await bootRuntime({
        maxProjectStorageBytes: 500_000,
        overageUnitTokens: 10_000,
        overageCreditsPerUnit: 100,
      })
      const alice = 'usr_r1_alice'
      const bob = 'usr_r1_bob'

      for (const subj of [alice, bob]) {
        await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ subject: subj, amountCredits: 5000, reason: 'r1' }),
        })
      }

      const aliceProj = (
        (await (
          await fetch(`${baseUrl}/api/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
            body: JSON.stringify({ title: 'Alice Proj' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const bobProj = (
        (await (
          await fetch(`${baseUrl}/api/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': bob },
            body: JSON.stringify({ title: 'Bob Proj' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      // Create a real file in Bob's project to test cross-tenant targetDeliverableFileId oracle
      const bobFile = await runtime.store.uploadFile({
        projectId: bobProj.id,
        area: 'deliverables',
        relativePath: 'secret-bob.md',
        filename: 'secret-bob.md',
        mimeType: 'text/markdown',
        uploadedBy: 'customer',
        data: Buffer.from('# Bob Secret', 'utf8'),
      })

      // P1 #7: Create, Patch, Finalize, Handoff all return identical 404 file_not_found for nonexistent & Bob's fileId
      for (const badId of ['fil_does_not_exist', bobFile.id]) {
        const cr = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ sourceKind: 'live_recording', title: 'Bad Target', targetDeliverableFileId: badId }),
        })
        expect(cr.status).toBe(404)
        expect(((await cr.json()) as { error: { code: string } }).error.code).toBe('file_not_found')
      }

      const { session: sAlice } = (await (
        await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ sourceKind: 'live_recording', title: 'Alice Session' }),
        })
      ).json()) as { session: { id: string } }

      for (const badId of ['fil_does_not_exist', bobFile.id]) {
        const pr = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ targetDeliverableFileId: badId }),
        })
        expect(pr.status).toBe(404)
        const fr = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}/finalize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ targetDeliverableFileId: badId }),
        })
        expect(fr.status).toBe(404)
      }

      // P1 #4: Conflicting PUT /chunks/0 MUST NOT clobber or delete committed Chunk 0 blob on disk!
      const wav0 = makePcmWav(4, 330) // ~128 KB
      const wavConflict = makePcmWav(4, 660)
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}/chunks/0`, {
            method: 'PUT',
            headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'k-c0' },
            body: wav0,
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}/chunks/0`, {
            method: 'PUT',
            headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'k-c0-conflict' },
            body: wavConflict,
          })
        ).status,
      ).toBe(409)

      const c0Row = await runtime.store.pool.query(
        `SELECT storage_rel_path, sha256 FROM meeting_audio_chunks WHERE session_id = $1 AND seq = 0`,
        [sAlice.id],
      )
      const persistedBytes = await runtime.store.storage.readStoredFile(String(c0Row.rows[0]!.storage_rel_path))
      expect(sha256Hex(persistedBytes)).toBe(sha256Hex(wav0))

      // P1 #5: maxProjectStorageBytes counts unpurged meeting_audio_chunks (~128KB used of 500KB; 13s WAV = 416KB > remaining 372KB -> 413!)
      const bigWav = makePcmWav(13, 440)
      const quotaRes = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}/chunks/1`, {
        method: 'PUT',
        headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'k-c1-big' },
        body: bigWav,
      })
      expect(quotaRes.status).toBe(413)
      expect(((await quotaRes.json()) as { error: { code: string } }).error.code).toBe('project_storage_quota_exceeded')

      // Cancel session & confirm PUT /chunks/2 returns 409 meeting_closed
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}`, {
            method: 'DELETE',
            headers: { 'X-Subject': alice },
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sAlice.id}/chunks/2`, {
            method: 'PUT',
            headers: { 'X-Subject': alice, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': 'k-c2-closed' },
            body: makePcmWav(1),
          })
        ).status,
      ).toBe(409)

      // P1 #5: Presigned import state resurrection, signed expectedSha256 override & non-WAV duration guard
      const { session: sImp } = (await (
        await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ sourceKind: 'file_import', title: 'Presign Guard Test', sourceFilename: 'memo.m4a' }),
        })
      ).json()) as { session: { id: string } }
      const m4aBytes = makeFakeM4a()
      const storedKey = runtime.store.storage.buildMeetingChunkKey({
        subject: alice,
        projectId: aliceProj.id,
        sessionId: sImp.id,
        seq: 0,
        ext: '.m4a',
        chunkId: 'imp_test1',
      })
      await runtime.store.storage.writeMeetingChunk({
        subject: alice,
        projectId: aliceProj.id,
        sessionId: sImp.id,
        seq: 0,
        ext: '.m4a',
        chunkId: 'imp_test1',
        data: m4aBytes,
      })

      // 5a: Signed claims.expectedSha256 mismatch cannot be overridden by matching body.sha256!
      const badShaTok = signMeetingImportToken(
        {
          v: 1,
          projectId: aliceProj.id,
          subject: alice,
          sessionId: sImp.id,
          key: storedKey,
          filename: 'memo.m4a',
          mimeType: 'audio/mp4',
          ext: '.m4a',
          expectedBytes: m4aBytes.byteLength,
          expectedSha256: '0'.repeat(64),
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        sessionSecret,
      )
      const shaFail = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sImp.id}/import-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ uploadToken: badShaTok, sha256: sha256Hex(m4aBytes) }),
      })
      expect(shaFail.status).toBe(400)
      expect(((await shaFail.json()) as { error: { code: string } }).error.code).toBe('sha256_mismatch')

      // Re-write object after cleanup and test non-WAV >60m duration guard
      await runtime.store.storage.writeMeetingChunk({
        subject: alice,
        projectId: aliceProj.id,
        sessionId: sImp.id,
        seq: 0,
        ext: '.m4a',
        chunkId: 'imp_test1',
        data: m4aBytes,
      })
      const validTok = signMeetingImportToken(
        {
          v: 1,
          projectId: aliceProj.id,
          subject: alice,
          sessionId: sImp.id,
          key: storedKey,
          filename: 'memo.m4a',
          mimeType: 'audio/mp4',
          ext: '.m4a',
          expectedBytes: m4aBytes.byteLength,
          expectedSha256: sha256Hex(m4aBytes),
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        sessionSecret,
      )
      const durFail = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sImp.id}/import-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ uploadToken: validTok, durationMs: 4_000_000 }),
      })
      expect(durFail.status).toBe(400)
      expect(((await durFail.json()) as { error: { code: string } }).error.code).toBe('audio_duration_exceeded')

      // Cancel import session -> replaying validTok MUST return 409 invalid_meeting_state (no resurrection!)
      await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sImp.id}`, {
        method: 'DELETE',
        headers: { 'X-Subject': alice },
      })
      const resurr = await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings/${sImp.id}/import-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
        body: JSON.stringify({ uploadToken: validTok, durationMs: 30_000 }),
      })
      expect(resurr.status).toBe(409)
      expect(((await resurr.json()) as { error: { code: string } }).error.code).toBe('invalid_meeting_state')

      // P1 #6: Global archiver HoL DoS isolation + multi-replica claim guard!
      const { session: sA } = (await (
        await fetch(`${baseUrl}/api/projects/${aliceProj.id}/meetings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': alice },
          body: JSON.stringify({ sourceKind: 'live_recording', title: 'Poisoned Closed Project Session' }),
        })
      ).json()) as { session: { id: string } }
      const { session: sB } = (await (
        await fetch(`${baseUrl}/api/projects/${bobProj.id}/meetings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': bob },
          body: JSON.stringify({ sourceKind: 'live_recording', title: 'Healthy Bob Session' }),
        })
      ).json()) as { session: { id: string } }

      // Upload tiny WAV to both, transcribe, finalize both
      for (const [pid, subj, sid] of [
        [aliceProj.id, alice, sA.id],
        [bobProj.id, bob, sB.id],
      ] as const) {
        expect(
          (
            await fetch(`${baseUrl}/api/projects/${pid}/meetings/${sid}/chunks/0`, {
              method: 'PUT',
              headers: { 'X-Subject': subj, 'Content-Type': 'audio/wav', 'X-Idempotency-Key': `hol-${sid}` },
              body: makePcmWav(2, 440),
            })
          ).status,
        ).toBe(201)
      }
      await runtime.meetingWorker.runOnce()
      await runtime.meetingWorker.runOnce()

      for (const [pid, subj, sid] of [
        [aliceProj.id, alice, sA.id],
        [bobProj.id, bob, sB.id],
      ] as const) {
        expect(
          (
            await fetch(`${baseUrl}/api/projects/${pid}/meetings/${sid}/finalize`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Subject': subj },
              body: JSON.stringify({ expectedChunkCount: 1 }),
            })
          ).status,
        ).toBe(202)
      }

      // Cancel Alice's project so archival fails permanently with project_closed; make Alice older in queue!
      await runtime.store.pool.query(`UPDATE projects SET status = 'cancelled' WHERE id = $1`, [aliceProj.id])
      await runtime.store.pool.query(
        `UPDATE meeting_sessions SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1`,
        [sA.id],
      )

      // Test multi-replica claim guard on Bob first: stamp an active claim -> archiveSingle returns false!
      await runtime.store.pool.query(
        `UPDATE meeting_sessions
         SET metadata_json = jsonb_build_object('archiveClaimToken', 'arch_other', 'archiveClaimedAt', $2::text)
         WHERE id = $1`,
        [sB.id, new Date().toISOString()],
      )
      const blockedByOtherReplica = await archiveSingleMeetingSession(
        { pool: runtime.store.pool, storage: runtime.store.storage, store: runtime.store, config: runtime.config },
        sB.id,
      )
      expect(blockedByOtherReplica).toBe(false)

      // Clear claim on Bob, then run worker tick -> Alice fails cleanly (status='failed', lease released)
      // AND Bob STILL archives cleanly to 'completed' in the exact same tick (zero HoL DoS)!
      await runtime.store.pool.query(`UPDATE meeting_sessions SET metadata_json = '{}'::jsonb WHERE id = $1`, [sB.id])
      const tick = await runtime.meetingWorker.runOnce()
      expect(tick.finalizedSessions).toBe(1)

      const aAfter = await runtime.store.pool.query(
        `SELECT status, error_code, lane_lease_dispatch_id FROM meeting_sessions WHERE id = $1`,
        [sA.id],
      )
      expect(aAfter.rows[0]?.status).toBe('failed')
      expect(aAfter.rows[0]?.error_code).toBe('project_closed')
      expect(aAfter.rows[0]?.lane_lease_dispatch_id).toBeNull()

      const bAfter = await runtime.store.pool.query(
        `SELECT status, transcript_file_id FROM meeting_sessions WHERE id = $1`,
        [sB.id],
      )
      expect(bAfter.rows[0]?.status).toBe('completed')
      expect(bAfter.rows[0]?.transcript_file_id).toBeTruthy()

      // P1 #7 (handoff): nonexistent or foreign-tenant targetDeliverableFileId -> identical 404 file_not_found
      const aliceFile = await runtime.store.pool.query(
        `SELECT id FROM sandbox_files WHERE project_id = $1 LIMIT 1`,
        [aliceProj.id],
      )
      const foreignOrFake = aliceFile.rows[0]?.id ? String(aliceFile.rows[0].id) : 'fil_foreign_x'
      for (const badId of ['fil_does_not_exist', foreignOrFake]) {
        const hr = await fetch(`${baseUrl}/api/projects/${bobProj.id}/meetings/${sB.id}/handoff`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': bob },
          body: JSON.stringify({ targetDeliverableFileId: badId }),
        })
        expect(hr.status).toBe(404)
        expect(((await hr.json()) as { error: { code: string } }).error.code).toBe('file_not_found')
      }
    },
  )
})
