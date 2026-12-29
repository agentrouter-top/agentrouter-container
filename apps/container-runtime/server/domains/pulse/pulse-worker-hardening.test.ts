import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startContainerRuntime, type RunningContainerRuntime } from '../../index.ts'
import { loadAgentPulseConfig } from './pulse-config.ts'
import { emitAgentPulseMeshSignal } from './pulse-repo.ts'
import {
  STALE_LOCK_RECLAIM_LIMIT,
  reclaimStalePulseLocks,
  sanitizePulseWorkerError,
  startAgentPulseWorker,
} from './pulse-worker.ts'
import { ensureAgentPulseSchema } from './pulse-schema.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

async function bootPulseRuntime(): Promise<{ runtime: RunningContainerRuntime; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pulse-hard-'))
  const runtime = await startContainerRuntime({
    DATABASE_URL: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: 'bid-delivery-v1',
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    DELIVERY_RELEASE_MODE: 'auto',
    BRIDGE_TOKEN: 'ar_brg_pulse_hard_token_1234',
    OPERATOR_TOKEN: 'ar_op_pulse_hard_token_5678',
    OPERATOR_SUBJECTS: 'ops-alice',
    SESSION_SECRET: 'pulse-hard-session-secret-0123456789',
    PORT: '0',
    HOST: '127.0.0.1',
    AGENT_PULSE_WORKER_POLL_MS: '0',
  })
  return {
    runtime,
    close: async () => {
      await runtime.close({ preStopDelayMs: 0, maxDrainMs: 1000 })
      await socketServer.stop()
      await pglite.close()
      await rm(storageDir, { recursive: true, force: true })
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

describe('AgentPulseWorker Hardening & Modular Decomposition', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it(
    '1. Isolates per-pulse emit errors, unlocks immediately, rolls back last_fired_at reservation, and lets remaining batch pulses succeed',
    { timeout: 30_000 },
    async () => {
      const booted = await bootPulseRuntime()
      cleanups.push(booted.close)
      const { runtime } = booted
      const pool = runtime.store.pool
      await ensureAgentPulseSchema(pool)

      const { project: pFail } = await runtime.store.createProject('cust-fail', { title: 'FailProj', workflowMode: 'direct' })
      const { project: pOk } = await runtime.store.createProject('cust-ok', { title: 'OkProj', workflowMode: 'direct' })
      const daytime = new Date('2026-12-27T02:00:00.000Z') // 10:00 Asia/Shanghai (non-quiet)

      await pool.query(
        `INSERT INTO agent_pulses (
           id, owner_subject, project_id, target_role, source, trigger_kind, cue_kind,
           schedule_kind, timezone, next_fire_at, wakeup_policy, note, facts_json, status, max_fires, created_by
         ) VALUES
         ('pls_fail_01', 'cust-fail', $1, 'frontdesk', 'agent_self', 'time_schedule', 'custom', 'once', 'Asia/Shanghai', $3::timestamptz, 'when_idle', 'fail test', '{}'::jsonb, 'active', 1, 'agent'),
         ('pls_ok_02',   'cust-ok',   $2, 'frontdesk', 'agent_self', 'time_schedule', 'custom', 'once', 'Asia/Shanghai', $4::timestamptz, 'when_idle', 'ok test',   '{}'::jsonb, 'active', 1, 'agent')`,
        [pFail.id, pOk.id, '2026-12-27T01:58:00.000Z', '2026-12-27T01:59:00.000Z'],
      )

      let failFirst = true
      const worker = startAgentPulseWorker({
        pool,
        store: runtime.store,
        config: runtime.config,
        pulseConfig: { ...loadAgentPulseConfig({}), enabled: true, pollIntervalMs: 0, batchLimit: 10 },
        now: () => daytime,
        emitSignalImpl: async (params) => {
          if (failFirst && params.pulseId === 'pls_fail_01') {
            throw new Error(
              'mesh down: Authorization: Bearer super_secret_999 https://admin:pw123@pg.internal/db?api_key=leak_me\r\nFAKE_LOG',
            )
          }
          return emitAgentPulseMeshSignal({
            ...params,
            pool,
            eventsBus: runtime.store.eventsBus,
            sameTenantPolicy: runtime.config.meshSameTenantPolicy,
            pairRateLimitPerMin: runtime.config.meshRateLimitPairPerMin,
          })
        },
      })
      cleanups.push(() => worker.stop())

      const stderrChunks: string[] = []
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrChunks.push(String(chunk))
        return true
      })

      try {
        const tick1 = await worker.runOnce(daytime)
        expect(tick1.claimedPulses).toBe(2)
        expect(tick1.emittedPulses).toBe(1)

        // Failed pulse MUST be immediately unlocked AND its last_fired_at reservation rolled back!
        const failRow = (await pool.query(`SELECT status, fire_count, locked_by, locked_at, last_fired_at, last_effective_wakeup, last_signal_id FROM agent_pulses WHERE id = 'pls_fail_01'`)).rows[0]
        expect(failRow.status).toBe('active')
        expect(Number(failRow.fire_count)).toBe(0)
        expect(failRow.locked_by).toBeNull()
        expect(failRow.locked_at).toBeNull()
        expect(failRow.last_fired_at).toBeNull()
        expect(failRow.last_effective_wakeup).toBeNull()
        expect(failRow.last_signal_id).toBeNull()

        // Second pulse in the SAME batch MUST have succeeded without being stranded locked!
        const okRow = (await pool.query(`SELECT status, fire_count, locked_by, last_signal_id FROM agent_pulses WHERE id = 'pls_ok_02'`)).rows[0]
        expect(okRow.status).toBe('fired')
        expect(Number(okRow.fire_count)).toBe(1)
        expect(okRow.locked_by).toBeNull()
        expect(okRow.last_signal_id).toBeTruthy()

        // Stderr log MUST be sanitized (no Bearer secret, no URL creds, no query api_key, no CRLF log injection)
        const logged = stderrChunks.join('')
        expect(logged).toContain('pls_fail_01')
        expect(logged).toContain('[REDACTED]')
        expect(logged).not.toContain('super_secret_999')
        expect(logged).not.toContain('admin:pw123')
        expect(logged).not.toContain('leak_me')
        expect(logged.trimEnd()).not.toContain('\r')

        // Recovery tick: once transient failure clears, pls_fail_01 immediately claims & fires cleanly!
        failFirst = false
        const tick2 = await worker.runOnce(daytime)
        expect(tick2.claimedPulses).toBe(1)
        expect(tick2.emittedPulses).toBe(1)
        const recovered = (await pool.query(`SELECT status, fire_count, last_signal_id FROM agent_pulses WHERE id = 'pls_fail_01'`)).rows[0]
        expect(recovered.status).toBe('fired')
        expect(Number(recovered.fire_count)).toBe(1)
        expect(recovered.last_signal_id).toBeTruthy()
      } finally {
        stderrSpy.mockRestore()
      }
    },
  )

  it(
    '2. Reclaims stale locks atomically with bounded LIMIT (FOR UPDATE SKIP LOCKED) while leaving fresh locks untouched',
    { timeout: 25_000 },
    async () => {
      const booted = await bootPulseRuntime()
      cleanups.push(booted.close)
      const pool = booted.runtime.store.pool
      await ensureAgentPulseSchema(pool)

      const now = new Date('2026-12-27T04:00:00.000Z')
      const staleAt = new Date(now.getTime() - 300_000).toISOString()
      const freshAt = new Date(now.getTime() - 10_000).toISOString()

      for (let i = 1; i <= 5; i += 1) {
        await pool.query(
          `INSERT INTO agent_pulses (
             id, owner_subject, target_role, source, trigger_kind, cue_kind, schedule_kind,
             timezone, next_fire_at, wakeup_policy, note, status, locked_by, locked_at, created_by
           ) VALUES ($1, 'cust-stale', 'frontdesk', 'agent_self', 'time_schedule', 'custom', 'once',
             'Asia/Shanghai', $2::timestamptz, 'when_idle', 'stale', 'active', 'dead_worker', $3::timestamptz, 'agent')`,
          [`pls_stale_${i}`, now.toISOString(), staleAt],
        )
      }
      await pool.query(
        `INSERT INTO agent_pulses (
           id, owner_subject, target_role, source, trigger_kind, cue_kind, schedule_kind,
           timezone, next_fire_at, wakeup_policy, note, status, locked_by, locked_at, created_by
         ) VALUES ('pls_fresh_1', 'cust-stale', 'frontdesk', 'agent_self', 'time_schedule', 'custom', 'once',
           'Asia/Shanghai', $1::timestamptz, 'when_idle', 'fresh', 'active', 'live_worker', $2::timestamptz, 'agent')`,
        [now.toISOString(), freshAt],
      )

      expect(STALE_LOCK_RECLAIM_LIMIT).toBe(100)
      expect(await reclaimStalePulseLocks(pool, now, 3)).toBe(3)
      expect(await reclaimStalePulseLocks(pool, now)).toBe(2)
      expect(await reclaimStalePulseLocks(pool, now)).toBe(0)

      const freshRow = (await pool.query(`SELECT locked_by FROM agent_pulses WHERE id = 'pls_fresh_1'`)).rows[0]
      expect(freshRow.locked_by).toBe('live_worker')
    },
  )

  it('3. Sanitizes tokens, credentials, control chars, and long error messages cleanly', () => {
    const dirty = new Error(
      `Upstream failed Bearer tok_ABC123456 Basic dXNlcjpwYXNz art_secret_987654 sk-live1234567890 https://alice:s3cr3t@api.example.com/v1?token=xyz&secret=abc password=qwerty\r\n\x00${'x'.repeat(400)}`,
    )
    const clean = sanitizePulseWorkerError(dirty, 180)
    expect(clean.length).toBeLessThanOrEqual(180)
    expect(clean).toContain('[REDACTED]')
    expect(clean).not.toContain('tok_ABC123456')
    expect(clean).not.toContain('dXNlcjpwYXNz')
    expect(clean).not.toContain('art_secret_987654')
    expect(clean).not.toContain('sk-live1234567890')
    expect(clean).not.toContain('alice:s3cr3t')
    expect(clean).not.toContain('token=xyz')
    expect(clean).not.toContain('secret=abc')
    expect(clean).not.toContain('qwerty')
    expect(clean).not.toMatch(/[\x00-\x1f\x7f]/)
  })

  it('4. Preserves export parity, <220L orchestrator, <260L submodules, and 0 circular imports', async () => {
    expect(typeof startAgentPulseWorker).toBe('function')
    expect(typeof reclaimStalePulseLocks).toBe('function')
    expect(typeof sanitizePulseWorkerError).toBe('function')

    const subFiles = [
      'worker/pulse-claim-and-reclaim.ts',
      'worker/pulse-executor.ts',
      'worker/cue-handler.ts',
    ]
    const allFiles = ['pulse-worker.ts', ...subFiles]
    const graph = new Map<string, string[]>()

    for (const rel of allFiles) {
      const src = await readFile(path.join(__dirname, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      if (rel === 'pulse-worker.ts') {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(220)
      } else {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(260)
      }
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!))
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(rel, deps)
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (node: string) => {
      if (visiting.has(node)) throw new Error(`Circular import detected at ${node}`)
      if (visited.has(node)) return
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) visit(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const f of allFiles) visit(f)
  })
})
