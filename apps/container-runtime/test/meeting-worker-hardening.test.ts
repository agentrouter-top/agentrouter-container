import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeetingSessionSummary } from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../server/config.ts'
import { buildRiffWavHeader } from '../server/domains/meetings/audio-magic.ts'
import { startMeetingWorker } from '../server/domains/meetings/meeting-worker.ts'
import { ensureMeetingsSchema } from '../server/domains/meetings/meetings-schema.ts'
import { processSingleChunk } from '../server/domains/meetings/worker/chunk-processor.ts'
import { reclaimStaleLocks } from '../server/domains/meetings/worker/stale-and-lease.ts'
import type { SandboxStorage } from '../server/storage.ts'
import type { ContainerStore } from '../server/store.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MTG_DIR = path.resolve(__dirname, '..', 'server', 'domains', 'meetings')

function makeAudibleWav(durationSec = 1): Uint8Array {
  const sampleRate = 16_000
  const samples = Math.round(sampleRate * durationSec)
  const dataBytes = samples * 2
  const out = new Uint8Array(44 + dataBytes)
  out.set(buildRiffWavHeader({ dataBytes, sampleRate, channels: 1, bitsPerSample: 16, audioFormat: 1 }), 0)
  const view = new DataView(out.buffer)
  for (let i = 0; i < samples; i += 1) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000), true)
  }
  return out
}

async function createIsolatedMeetingsDb() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const pool = new Pool({ connectionString: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`, max: 1 })
  await pool.query(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY)`)
  await pool.query(`CREATE TABLE IF NOT EXISTS sandbox_files (id TEXT PRIMARY KEY)`)
  await pool.query(`CREATE TABLE IF NOT EXISTS project_artifacts (id TEXT PRIMARY KEY)`)
  await pool.query(`INSERT INTO projects (id) VALUES ('prj_1') ON CONFLICT DO NOTHING`)
  await ensureMeetingsSchema(pool)
  return {
    pool,
    async close() {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
    },
  }
}

function createMockStore() {
  const emittedSessions: MeetingSessionSummary[] = []
  const releasedLeases: Array<{ projectId: string; dispatchId: string }> = []
  let workerNudge: (() => void) | null = null
  const store = {
    meetings: {
      getConfig: () => ({
        billing: { lane: 'standard' },
        liveCapture: { overlapSec: 0 },
        fileImport: { maxDurationSecWithoutFfmpeg: 3600 },
      }),
      emitSessionUpdated: (summary: MeetingSessionSummary) => { emittedSessions.push(summary) },
      emitChunkTranscribed: () => {},
      setWorkerNudge: (fn: (() => void) | null) => { workerNudge = fn },
    },
    resolveLaneQuotaPolicy: () => ({ policy: { mode: 'open', gatedLanes: ['meeting_asr'], protectedLanes: ['frontdesk'] } }),
    acquireWorkerDispatchLease: async () => ({ admitted: true, reason: 'ok' }),
    releaseWorkerDispatchLease: async (projectId: string, dispatchId: string) => {
      releasedLeases.push({ projectId, dispatchId })
    },
  } as unknown as ContainerStore
  return { store, emittedSessions, releasedLeases, getWorkerNudge: () => workerNudge }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('meeting-worker hardening (atomic stale reclaim, cancel unlock, SIGTERM abort, secret scrub)', () => {
  it('atomically reclaims stale locks with SKIP LOCKED, releases lease, and emits session_updated on timeout exhaustion', async () => {
    const db = await createIsolatedMeetingsDb()
    cleanups.push(() => db.close())
    const { store, emittedSessions, releasedLeases } = createMockStore()

    await db.pool.query(
      `INSERT INTO meeting_sessions (id, project_id, subject, source_kind, title, status, chunk_count, lane_lease_dispatch_id)
       VALUES ('sess_stale', 'prj_1', 'sub_1', 'live_recording', '复盘会', 'recording', 1, 'mtg:sess_stale')`,
    )
    await db.pool.query(
      `INSERT INTO meeting_audio_chunks
         (id, session_id, project_id, seq, idempotency_key, storage_rel_path, mime_type, bytes, sha256, duration_ms, status, attempts, locked_by, locked_at)
       VALUES ('chk_stale', 'sess_stale', 'prj_1', 0, 'idem_0', 'raw/0.wav', 'audio/wav', 1000, 'abc', 1000,
               'transcribing', 5, 'mwk_dead', NOW() - INTERVAL '10 minutes')`,
    )

    const [r1, r2] = await Promise.all([
      reclaimStaleLocks(db.pool, store),
      reclaimStaleLocks(db.pool, store),
    ])
    expect(r1 + r2).toBe(1)

    const chk = await db.pool.query(`SELECT status, locked_by, error_code FROM meeting_audio_chunks WHERE id = 'chk_stale'`)
    expect(chk.rows[0]).toEqual({ status: 'failed', locked_by: null, error_code: 'asr_worker_timeout' })

    const sess = await db.pool.query(`SELECT failed_chunk_count, lane_lease_dispatch_id, error_code FROM meeting_sessions WHERE id = 'sess_stale'`)
    expect(sess.rows[0]).toEqual({ failed_chunk_count: 1, lane_lease_dispatch_id: null, error_code: 'asr_worker_timeout' })
    expect(releasedLeases).toEqual([{ projectId: 'prj_1', dispatchId: 'mtg:sess_stale' }])
    expect(emittedSessions).toHaveLength(1)
    expect(emittedSessions[0]?.failedChunkCount).toBe(1)
  })

  it('unlocks claimed chunk and releases lane lease when session is cancelled before ASR', async () => {
    const db = await createIsolatedMeetingsDb()
    cleanups.push(() => db.close())
    const { store, releasedLeases } = createMockStore()

    await db.pool.query(
      `INSERT INTO meeting_sessions (id, project_id, subject, source_kind, title, status, chunk_count, lane_lease_dispatch_id)
       VALUES ('sess_cancel', 'prj_1', 'sub_1', 'live_recording', '已取消会议', 'cancelled', 1, 'mtg:sess_cancel')`,
    )
    const ins = await db.pool.query(
      `INSERT INTO meeting_audio_chunks
         (id, session_id, project_id, seq, idempotency_key, storage_rel_path, mime_type, bytes, sha256, duration_ms, status, attempts, locked_by, locked_at)
       VALUES ('chk_cancel', 'sess_cancel', 'prj_1', 0, 'idem_c', 'raw/c.wav', 'audio/wav', 1000, 'abc', 1000,
               'transcribing', 1, 'mwk_1', NOW())
       RETURNING *`,
    )

    await processSingleChunk({
      pool: db.pool,
      storage: {} as SandboxStorage,
      store,
      config: { asrModel: 'moss-asr', asrApiKey: 'sk-test', asrBaseUrl: 'https://asr.example' } as RuntimeConfig,
      resolveLane: () => 'standard',
      chunkTimeoutMs: 5_000,
      longTimeoutMs: 10_000,
      chunkRow: ins.rows[0]!,
    })

    const chk = await db.pool.query(`SELECT status, locked_by, locked_at FROM meeting_audio_chunks WHERE id = 'chk_cancel'`)
    expect(chk.rows[0]).toEqual({ status: 'uploaded', locked_by: null, locked_at: null })
    const sess = await db.pool.query(`SELECT lane_lease_dispatch_id FROM meeting_sessions WHERE id = 'sess_cancel'`)
    expect(sess.rows[0]?.lane_lease_dispatch_id).toBeNull()
    expect(releasedLeases).toEqual([{ projectId: 'prj_1', dispatchId: 'mtg:sess_cancel' }])
  })

  it('aborts in-flight ASR immediately on stop() and requeues chunk without burning an attempt', async () => {
    const db = await createIsolatedMeetingsDb()
    cleanups.push(() => db.close())
    const { store } = createMockStore()
    const wavBytes = makeAudibleWav(1)

    await db.pool.query(
      `INSERT INTO meeting_sessions (id, project_id, subject, source_kind, title, status, chunk_count)
       VALUES ('sess_stop', 'prj_1', 'sub_1', 'live_recording', '关停测试', 'recording', 1)`,
    )
    await db.pool.query(
      `INSERT INTO meeting_audio_chunks
         (id, session_id, project_id, seq, idempotency_key, storage_rel_path, mime_type, bytes, sha256, duration_ms, status, attempts)
       VALUES ('chk_stop', 'sess_stop', 'prj_1', 0, 'idem_s', 'raw/s.wav', 'audio/wav', $1, 'abc', 1000, 'queued', 0)`,
      [wavBytes.byteLength],
    )

    let signalRef: AbortSignal | undefined
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>((r) => { markFetchStarted = r })
    const stallingFetch: typeof fetch = (_url, init) => {
      signalRef = init?.signal ?? undefined
      markFetchStarted()
      return new Promise<Response>((_resolve, reject) => {
        const abortNow = () => {
          const e = new Error('aborted')
          e.name = 'AbortError'
          reject(e)
        }
        if (signalRef?.aborted) abortNow()
        else signalRef?.addEventListener('abort', abortNow, { once: true })
      })
    }

    const worker = startMeetingWorker({
      pool: db.pool,
      storage: { readStoredFile: async () => wavBytes } as unknown as SandboxStorage,
      store,
      config: {
        asrEnabled: true,
        asrBaseUrl: 'https://asr.secret-host.example/v1',
        asrApiKey: 'sk-secret-meeting-key-9999',
        asrModel: 'moss-asr',
        meetingAsrChunkTimeoutMs: 60_000,
        meetingAsrLongTimeoutMs: 300_000,
      } as RuntimeConfig,
      pollIntervalMs: 0,
      autoNudge: false,
      fetchImpl: stallingFetch,
    })

    const tickP = worker.runOnce()
    await fetchStarted
    const t0 = Date.now()
    await worker.stop()
    await tickP
    expect(Date.now() - t0).toBeLessThan(1_500)
    expect(signalRef?.aborted).toBe(true)

    const chk = await db.pool.query(`SELECT status, attempts, locked_by FROM meeting_audio_chunks WHERE id = 'chk_stop'`)
    expect(chk.rows[0]).toEqual({ status: 'queued', attempts: 0, locked_by: null })
  })

  it('scrubs ASR secrets from pollTimer stderr error logs and enforces <220L/<260L acyclic split', async () => {
    const { store } = createMockStore()
    let resolveErrLog!: (line: string) => void
    const errLogged = new Promise<string>((r) => { resolveErrLog = r })
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      const s = String(chunk)
      if (s.includes('meeting worker tick error:')) resolveErrLog(s)
      return true
    }) as typeof process.stderr.write)

    const failingPool = {
      query: async () => {
        throw new Error('connect failed https://asr.secret-host.example/v1 Bearer sk-secret-meeting-key-9999')
      },
    } as unknown as Pool

    const worker = startMeetingWorker({
      pool: failingPool,
      storage: {} as SandboxStorage,
      store,
      config: {
        asrEnabled: true,
        asrBaseUrl: 'https://asr.secret-host.example/v1',
        asrApiKey: 'sk-secret-meeting-key-9999',
        asrModel: 'moss-asr',
      } as RuntimeConfig,
      pollIntervalMs: 20,
      autoNudge: false,
    })
    cleanups.push(() => worker.stop())

    const loggedLine = await errLogged
    await worker.stop()
    expect(loggedLine).toContain('meeting worker tick error:')
    expect(loggedLine).not.toContain('sk-secret-meeting-key-9999')
    expect(loggedLine).not.toContain('asr.secret-host.example')

    // Static line-budget, SKIP LOCKED, and 0-cycle audit
    const workerSubFiles = (await readdir(path.join(MTG_DIR, 'worker')))
      .filter((f) => f.endsWith('.ts'))
      .sort()
      .map((f) => `worker/${f}`)
    const allFiles = ['meeting-worker.ts', ...workerSubFiles]
    const graph = new Map<string, string[]>()
    for (const rel of allFiles) {
      const src = await readFile(path.join(MTG_DIR, rel), 'utf8')
      const max = rel === 'meeting-worker.ts' ? 220 : 260
      expect(src.split('\n').length, `${rel} must be <${max}L`).toBeLessThan(max)
      if (rel === 'worker/stale-and-lease.ts') {
        expect(src).toContain('FOR UPDATE SKIP LOCKED')
      }
      const deps: string[] = []
      for (const m of src.matchAll(/(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g)) {
        const spec = m[1]
        if (spec) {
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
          if (allFiles.includes(resolved)) deps.push(resolved)
        }
      }
      graph.set(rel, deps)
    }
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (n: string) => {
      expect(visiting.has(n), `Cycle at ${n}`).toBe(false)
      if (visited.has(n)) return
      visiting.add(n)
      for (const d of graph.get(n) || []) dfs(d)
      visiting.delete(n)
      visited.add(n)
    }
    for (const f of allFiles) dfs(f)
  })
})
