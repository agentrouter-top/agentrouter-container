import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import {
  AgentBridgeClient,
  AgentWatchDaemon,
  BridgeHttpError,
} from '@agentrouter-top/agent-bridge'
import { startContainerRuntime } from '../server/index.ts'

async function startTempPg() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGlite socket conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('Bucket 4 PR 1: watch_workers, project_watch_leases, X-Lease-Epoch fencing & quota-aware routing', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it(
    'enforces monotonic lease_epoch across pc-1 -> pc-2 takeover and concurrent claim races',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-leases-epoch-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_lease_epoch_test',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
        AR_EXECUTOR_AFFINITY_GRACE_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_epoch_1' },
        body: JSON.stringify({ title: 'Epoch Takeover Project', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const pc1 = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_lease_epoch_test',
        agentId: 'watch-agent',
        workerId: 'pc-1',
      })
      const pc2 = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_lease_epoch_test',
        agentId: 'watch-agent',
        workerId: 'pc-2',
      })

      // 1. Concurrent claim race: exactly one worker wins with leaseEpoch = 1
      const raceResults = await Promise.allSettled([
        pc1.claimProject(project.id, 90),
        pc2.claimProject(project.id, 90),
      ])
      const winners = raceResults.filter((r) => r.status === 'fulfilled')
      const losers = raceResults.filter((r) => r.status === 'rejected')
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      expect((losers[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'already_claimed',
      })

      const firstClaim = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof pc1.claimProject>>>).value
      expect(firstClaim.leaseEpoch).toBe(1)
      const firstWinner = firstClaim.workerId === 'pc-1' ? pc1 : pc2
      const secondTaker = firstClaim.workerId === 'pc-1' ? pc2 : pc1

      // 2. Self-renewal preserves the same leaseEpoch (no spurious bump)
      const selfRenew = await firstWinner.claimProject(project.id, 90)
      expect(selfRenew.leaseEpoch).toBe(1)
      const hb = await firstWinner.heartbeat(project.id, 90)
      expect(hb.leaseEpoch).toBe(1)

      // 3. Release & takeover by peer bumps leaseEpoch monotonically to 2
      const rel = await firstWinner.releaseProject(project.id, 'handover', {
        clearAffinity: true,
        silent: true,
        handoverTargetWorkerId: secondTaker.getWorkerId(),
      })
      expect(rel.leaseEpoch).toBe(1)

      const secondClaim = await secondTaker.claimProject(project.id, 90)
      expect(secondClaim.leaseEpoch).toBe(2)
      expect(secondClaim.workerId).toBe(secondTaker.getWorkerId())

      // 4. Lease expiration + takeover back to firstWinner bumps leaseEpoch to 3
      await runtime.store.pool.query(
        `UPDATE projects SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE id = $1`,
        [project.id],
      )
      await runtime.store.pool.query(
        `UPDATE project_watch_leases SET expires_at = NOW() - INTERVAL '10 seconds', lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE project_id = $1`,
        [project.id],
      )

      const thirdClaim = await firstWinner.claimProject(project.id, 90)
      expect(thirdClaim.leaseEpoch).toBe(3)
      expect(thirdClaim.workerId).toBe(firstWinner.getWorkerId())

      const dbLease = await runtime.store.getProjectWatchLease(project.id)
      expect(dbLease?.leaseEpoch).toBe(3)
      expect(dbLease?.holderWorkerId).toBe(firstWinner.getWorkerId())
      expect(dbLease?.status).toBe('active')
    },
  )

  it(
    'enforces 409 stale_lease_epoch fencing against zombie pc-1 writes while staying backwards-compatible for non-leased callers',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-fencing-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_fencing_test',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
        AR_EXECUTOR_AFFINITY_GRACE_MS: '0',
        AR_STRICT_LEASE_FENCING: 'false',
      })
      cleanups.push(() => runtime.close())

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_fence_1' },
        body: JSON.stringify({ title: 'Fencing Project', workflowMode: 'direct' }),
      })
      const { project } = (await createRes.json()) as { project: { id: string } }

      const pc1 = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_fencing_test',
        agentId: 'watch-agent',
        workerId: 'pc-1',
      })
      const pc2 = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_fencing_test',
        agentId: 'watch-agent',
        workerId: 'pc-2',
      })

      // pc-1 claims epoch 1
      const c1 = await pc1.claimProject(project.id, 90)
      expect(c1.leaseEpoch).toBe(1)
      expect(pc1.getProjectLeaseEpoch(project.id)).toBe(1)

      // pc-1 writes a file while holding epoch 1 -> succeeds
      const writeOk = await pc1.writeSpaceFileText(project.id, {
        area: 'working',
        path: 'draft.md',
        content: '# Draft v1 from pc-1\n',
      })
      expect(writeOk.file.filename).toBe('draft.md')

      // Simulate lease expiry on pc-1 and takeover by pc-2 (epoch 2)
      await runtime.store.pool.query(
        `UPDATE projects SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE id = $1`,
        [project.id],
      )
      await runtime.store.pool.query(
        `UPDATE project_watch_leases SET expires_at = NOW() - INTERVAL '10 seconds', lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE project_id = $1`,
        [project.id],
      )
      const c2 = await pc2.claimProject(project.id, 90)
      expect(c2.leaseEpoch).toBe(2)

      // Track onStaleLeaseEpoch callback firing on pc-1
      const staleHits: string[] = []
      pc1.setOnStaleLeaseEpoch((pid) => staleHits.push(pid))

      // Zombie pc-1 still holds stale epoch 1 -> rejected with 409 stale_lease_epoch across all mutating endpoints!
      pc1.setProjectLeaseEpoch(project.id, 1)
      await expect(
        pc1.postEvent(project.id, {
          payload: { kind: 'text', body: 'zombie message', format: 'plain', attachments: [] },
        }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })
      expect(staleHits).toContain(project.id)

      pc1.setProjectLeaseEpoch(project.id, 1)
      await expect(
        pc1.writeSpaceFileText(project.id, {
          area: 'working',
          path: 'draft.md',
          content: '# Zombie overwrite\n',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

      pc1.setProjectLeaseEpoch(project.id, 1)
      await expect(
        pc1.patchSpaceFileText(project.id, writeOk.file.id, {
          edits: [{ target: 'Draft v1', replacement: 'Zombie Patch' }],
        }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

      pc1.setProjectLeaseEpoch(project.id, 1)
      await expect(
        pc1.uploadFile(project.id, {
          area: 'deliverables',
          path: 'v1/zombie.txt',
          filename: 'zombie.txt',
          data: Buffer.from('zombie bytes', 'utf8'),
        }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

      pc1.setProjectLeaseEpoch(project.id, 1)
      await expect(
        pc1.heartbeat(project.id, 90, { leaseEpoch: 1 }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

      pc1.setProjectLeaseEpoch(project.id, 1)
      await expect(
        pc1.releaseProject(project.id, 'zombie release', { leaseEpoch: 1 }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

      // pc-2 with fresh epoch 2 mutates cleanly!
      const pc2Evt = await pc2.postEvent(project.id, {
        payload: { kind: 'text', body: 'authoritative pc-2 reply', format: 'plain', attachments: [] },
      })
      expect(pc2Evt.event.seq).toBeGreaterThan(0)

      // Backwards compatibility: legacy client WITHOUT X-Lease-Epoch succeeds when AR_STRICT_LEASE_FENCING=false
      const legacyRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ar_brg_fencing_test',
          'Content-Type': 'application/json',
          'X-Agent-Id': 'legacy-single-pc',
        },
        body: JSON.stringify({
          payload: { kind: 'text', body: 'legacy un-epoched write', format: 'plain', attachments: [] },
        }),
      })
      expect(legacyRes.status).toBe(201)

      // Strict mode verification: AR_STRICT_LEASE_FENCING=true rejects missing X-Lease-Epoch on active leased project
      await expect(
        runtime.store.assertLeaseEpochForMutation(project.id, undefined, { strictOverride: true }),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })
    },
  )

  it(
    'routes claims using quota_headroom_pct, yields immediately on drain/cooldown, enforces anti-starvation, and enriches operator fleet live',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-quota-routing-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_quota_routing_test',
        OPERATOR_TOKEN: 'ar_op_quota_routing_test',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
        AR_EXECUTOR_AFFINITY_GRACE_MS: '5000',
        AR_MIN_CLAIM_HEADROOM_PCT: '10',
        AR_QUOTA_YIELD_DELTA_PCT: '15',
        AR_AFFINITY_MIN_HEADROOM_PCT: '15',
      })
      cleanups.push(() => runtime.close())

      const createProject = async (title: string) => {
        const r = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_quota_1' },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        return ((await r.json()) as { project: { id: string } }).project
      }
      const p1 = await createProject('Quota Routed Project 1')
      const p2 = await createProject('Soft Affinity Yield Project 2')

      const pc1 = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_quota_routing_test',
        agentId: 'watch-agent',
        workerId: 'pc-1',
      })
      const pc2 = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_quota_routing_test',
        agentId: 'watch-agent',
        workerId: 'pc-2',
      })

      // 1. Register pc-1 (low headroom 5%) and pc-2 (healthy headroom 85%)
      const hb1 = await pc1.sendWorkerHeartbeat({
        workerId: 'pc-1',
        hostOs: 'windows',
        authMode: 'keyring',
        status: 'online',
        activeRuns: 0,
        maxConcurrent: 3,
        quotaHeadroomPct: 5,
        quota5hUsedPct: 95,
        quotaSource: 'agy_usage',
      })
      expect(hb1?.quotaHeadroomPct).toBe(5)
      const hb2 = await pc2.sendWorkerHeartbeat({
        workerId: 'pc-2',
        hostOs: 'linux',
        authMode: 'adc_payg',
        status: 'online',
        activeRuns: 0,
        maxConcurrent: 4,
        quotaHeadroomPct: 85,
        quota5hUsedPct: 15,
        quotaSource: 'agy_usage',
      })
      expect(hb2?.authMode).toBe('adc_payg')

      // GET /api/bridge/v1/workers ranks pc-2 first as preferredWorker
      const workersRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/workers`, {
        headers: { Authorization: 'Bearer ar_brg_quota_routing_test' },
      })
      expect(workersRes.status).toBe(200)
      const workersJson = (await workersRes.json()) as {
        workers: Array<{ workerId: string; quotaHeadroomPct: number }>
        preferredWorker: { workerId: string } | null
      }
      expect(workersJson.preferredWorker?.workerId).toBe('pc-2')
      expect(workersJson.workers[0]?.workerId).toBe('pc-2')

      // 2. pc-1 (5%) attempts to claim p1 -> yields 409 worker_low_headroom to pc-2 (85%)
      let lowErr: BridgeHttpError | null = null
      try {
        await pc1.claimProject(p1.id, 90)
      } catch (err) {
        lowErr = err as BridgeHttpError
      }
      expect(lowErr).toBeInstanceOf(BridgeHttpError)
      expect(lowErr!.status).toBe(409)
      expect(lowErr!.code).toBe('worker_low_headroom')
      expect(lowErr!.details?.preferredWorkerId).toBe('pc-2')

      // pc-2 claims p1 immediately!
      const c2 = await pc2.claimProject(p1.id, 90)
      expect(c2.workerId).toBe('pc-2')
      expect(c2.leaseEpoch).toBe(1)

      // 3. Draining worker yields immediately (409 worker_draining)
      await pc2.sendWorkerHeartbeat({
        workerId: 'pc-2',
        status: 'draining',
        draining: true,
        activeRuns: 1,
        maxConcurrent: 4,
        quotaHeadroomPct: 85,
      })
      await expect(pc2.claimProject(p2.id, 90)).rejects.toMatchObject({
        status: 409,
        code: 'worker_draining',
      })

      // 4. Anti-starvation: pc-2 is draining, so pc-1 (even at 5% headroom!) is admitted immediately!
      const antiStarveClaim = await pc1.claimProject(p2.id, 90)
      expect(antiStarveClaim.workerId).toBe('pc-1')
      expect(antiStarveClaim.leaseEpoch).toBe(1)

      // 5. Soft-affinity 0ms yield when preferred worker enters cooldown or drops below 15% headroom
      await pc1.releaseProject(p2.id, 'idle', { clearAffinity: false, silent: true })
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${p2.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_quota_1' },
        body: JSON.stringify({ body: 'Follow-up turn when pc-1 in cooldown' }),
      })
      // Bring pc-2 back online & put pc-1 into 429 cooldown
      await pc2.sendWorkerHeartbeat({
        workerId: 'pc-2',
        status: 'online',
        draining: false,
        activeRuns: 0,
        maxConcurrent: 4,
        quotaHeadroomPct: 90,
      })
      await pc1.sendWorkerHeartbeat({
        workerId: 'pc-1',
        status: 'cooldown',
        activeRuns: 0,
        maxConcurrent: 3,
        quotaHeadroomPct: 0,
        quotaSource: 'rate_limit_429',
        cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
      })

      // Even though AR_EXECUTOR_AFFINITY_GRACE_MS=5000, pc-2 claims p2 in 0ms because pc-1 is in cooldown!
      const takeoverP2 = await pc2.claimProject(p2.id, 90)
      expect(takeoverP2.workerId).toBe('pc-2')
      expect(takeoverP2.leaseEpoch).toBe(2)

      // 6. Operator fleet live exposes watch_workers & project_watch_leases metadata
      const fleetRes = await fetch(`${runtime.baseUrl}/api/operator/v1/fleet/live`, {
        headers: { Authorization: 'Bearer ar_op_quota_routing_test' },
      })
      expect(fleetRes.status).toBe(200)
      const fleet = (await fleetRes.json()) as {
        executors: {
          items: Array<{
            executorId: string
            status: string
            quotaHeadroomPct?: number
            authMode?: string
          }>
        }
        activeNow: {
          activeProjects: Array<{
            projectId: string
            holderWorkerId?: string | null
            leaseEpoch?: number | null
          }>
        }
      }
      const fleetPc1 = fleet.executors.items.find((i) => i.executorId === 'pc-1')
      const fleetPc2 = fleet.executors.items.find((i) => i.executorId === 'pc-2')
      expect(fleetPc1?.status).toBe('cooldown')
      expect(fleetPc1?.quotaHeadroomPct).toBe(0)
      expect(fleetPc2?.status).toBe('online')
      expect(fleetPc2?.quotaHeadroomPct).toBe(90)
      expect(fleetPc2?.authMode).toBe('adc_payg')
      const fleetP2 = fleet.activeNow.activeProjects.find((p) => p.projectId === p2.id)
      expect(fleetP2?.holderWorkerId).toBe('pc-2')
      expect(fleetP2?.leaseEpoch).toBe(2)
    },
  )

  it(
    'aborts zombie pc-1 runner immediately on 409 stale_lease_epoch and completes clean drain handover in <1s',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const rootDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-zombie-drain-'))
      cleanups.push(() => rm(rootDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: path.join(rootDir, 'storage'),
        BRIDGE_TOKEN: 'ar_brg_zombie_drain_test',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
        AR_EXECUTOR_AFFINITY_GRACE_MS: '5000',
      })
      cleanups.push(() => runtime.close())

      const subject = 'cust_zombie_1'
      const createProj = async (title: string) => {
        const r = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        return ((await r.json()) as { project: { id: string } }).project
      }
      const pZombie = await createProj('Zombie Abort Project')
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${pZombie.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Run long task on pc-1' }),
      })

      let pc1Started!: () => void
      const pc1Running = new Promise<void>((r) => {
        pc1Started = r
      })
      let pc1Aborted = false
      let pc1AbortAt = 0

      const pc1Client = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_zombie_drain_test',
        agentId: 'watch-agent',
        workerId: 'pc-1',
      })
      const pc2Client = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_zombie_drain_test',
        agentId: 'watch-agent',
        workerId: 'pc-2',
      })

      const daemonPc1 = new AgentWatchDaemon({
        config: {
          url: runtime.baseUrl,
          token: 'ar_brg_zombie_drain_test',
          agentId: 'watch-agent',
          workerId: 'pc-1',
          workDir: path.join(rootDir, 'work-pc1'),
          runner: 'codex',
          mode: 'dual',
          workspaceMode: 'cloud_mcp',
          pollIntervalMs: 500,
          leaseTtlSeconds: 60,
          once: false,
          maxConcurrentRuns: 2,
          maxConcurrentFrontdesk: 2,
          runTimeoutMs: 20_000,
          agySkipPermissions: true,
          agyNoServer: false,
          useSse: false,
          smartStartupSeed: true,
        },
        client: pc1Client,
        logToStdout: false,
        runnerExecutor: async (req) => {
          pc1Started()
          await new Promise<void>((resolve) => {
            if (req.signal.aborted) {
              pc1Aborted = true
              pc1AbortAt = Date.now()
              resolve()
              return
            }
            req.signal.addEventListener(
              'abort',
              () => {
                pc1Aborted = true
                pc1AbortAt = Date.now()
                resolve()
              },
              { once: true },
            )
          })
          return {
            exitCode: 124,
            conversationId: 'conv-pc1',
            durationMs: 50,
            timedOut: true,
            errorMessage: 'aborted_by_stale_lease_epoch',
          }
        },
      })
      cleanups.push(() => daemonPc1.stop())

      const pollPromise = daemonPc1.pollOnce({ waitForRuns: false })
      await pc1Running
      await pollPromise

      // Simulate pc-1 network partition / heartbeat stall + lease expiry so pc-2 takes over (lease_epoch 1 -> 2)
      await runtime.store.pool.query(
        `UPDATE projects SET lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE id = $1`,
        [pZombie.id],
      )
      await runtime.store.pool.query(
        `UPDATE project_watch_leases SET expires_at = NOW() - INTERVAL '10 seconds', lease_expires_at = NOW() - INTERVAL '10 seconds' WHERE project_id = $1`,
        [pZombie.id],
      )
      await runtime.store.pool.query(
        `UPDATE watch_workers SET last_heartbeat_at = NOW() - INTERVAL '5 minutes' WHERE worker_id = 'pc-1'`,
      )
      await runtime.store.pool.query(
        `UPDATE bridge_executors SET last_seen_at = NOW() - INTERVAL '5 minutes' WHERE executor_id = 'pc-1'`,
      )
      const pc2Claim = await pc2Client.claimProject(pZombie.id, 90)
      expect(pc2Claim.leaseEpoch).toBe(2)

      // Now pc-1 tries a heartbeat/write with stale epoch 1 -> triggers 409 stale_lease_epoch -> aborts pc-1 runner!
      const tBefore = Date.now()
      await expect(pc1Client.heartbeat(pZombie.id, 60)).rejects.toMatchObject({
        status: 409,
        code: 'stale_lease_epoch',
      })
      await daemonPc1.waitForIdle()
      expect(pc1Aborted).toBe(true)
      expect(pc1AbortAt - tBefore).toBeLessThan(1_000)

      // Part 2: Clean drain handover (<1s lease release on drain signal)
      const pDrain = await createProj('Fast Drain Handover Project')
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${pDrain.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Turn 1 before drain' }),
      })

      let drainTurnStarted!: () => void
      const drainTurnRunning = new Promise<void>((r) => {
        drainTurnStarted = r
      })
      let releaseDrainTurn!: () => void
      const drainTurnGate = new Promise<void>((r) => {
        releaseDrainTurn = r
      })

      const daemonDrain = new AgentWatchDaemon({
        config: {
          url: runtime.baseUrl,
          token: 'ar_brg_zombie_drain_test',
          agentId: 'watch-agent',
          workerId: 'pc-drain-src',
          workDir: path.join(rootDir, 'work-drain-src'),
          runner: 'codex',
          mode: 'dual',
          workspaceMode: 'cloud_mcp',
          pollIntervalMs: 500,
          leaseTtlSeconds: 90,
          once: false,
          maxConcurrentRuns: 2,
          maxConcurrentFrontdesk: 2,
          runTimeoutMs: 20_000,
          agySkipPermissions: true,
          agyNoServer: false,
          useSse: false,
          smartStartupSeed: true,
        },
        logToStdout: false,
        runnerExecutor: async (req) => {
          if (req.project.id === pDrain.id) {
            drainTurnStarted()
            await drainTurnGate
          }
          return { exitCode: 0, conversationId: 'conv-drain', durationMs: 10 }
        },
      })
      cleanups.push(async () => {
        releaseDrainTurn()
        await daemonDrain.stop()
      })

      const drainPoll = daemonDrain.pollOnce({ waitForRuns: false })
      await drainTurnRunning
      await drainPoll

      // Trigger drain while turn is in-flight, then finish turn -> measure handover latency!
      const drainPromise = daemonDrain.drain({ reason: 'planned_maintenance', maxWaitMs: 5_000 })
      const handoverStart = Date.now()
      releaseDrainTurn()
      await drainPromise

      // Standby pc-2 acquires lease_epoch + 1 in <1s!
      const standbyClaim = await pc2Client.claimProject(pDrain.id, 90)
      const handoverMs = Date.now() - handoverStart
      expect(standbyClaim.workerId).toBe('pc-2')
      expect(standbyClaim.leaseEpoch).toBe(2)
      expect(handoverMs).toBeLessThan(1_000)
    },
  )

  it(
    'preserves 100% single-PC backwards compatibility when AR_WATCH_WORKER_ID and X-Lease-Epoch are omitted',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const rootDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-single-pc-'))
      cleanups.push(() => rm(rootDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: path.join(rootDir, 'storage'),
        BRIDGE_TOKEN: 'ar_brg_single_pc_test',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
      })
      cleanups.push(() => runtime.close())

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_single_pc' },
        body: JSON.stringify({ title: 'Single PC Legacy Project', workflowMode: 'direct' }),
      })
      const { project } = (await createRes.json()) as { project: { id: string } }
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_single_pc' },
        body: JSON.stringify({ body: 'Hello single PC watch!' }),
      })

      // No workerId / no executorNodeId configured — falls back cleanly to agentId
      const singleDaemon = new AgentWatchDaemon({
        config: {
          url: runtime.baseUrl,
          token: 'ar_brg_single_pc_test',
          agentId: 'local-single-host',
          workDir: path.join(rootDir, 'work-single'),
          runner: 'codex',
          mode: 'dual',
          workspaceMode: 'cloud_mcp',
          pollIntervalMs: 500,
          leaseTtlSeconds: 300,
          once: false,
          maxConcurrentRuns: 2,
          runTimeoutMs: 15_000,
          agySkipPermissions: true,
          agyNoServer: false,
          useSse: false,
          smartStartupSeed: true,
        },
        logToStdout: false,
        runnerExecutor: async () => ({
          exitCode: 0,
          conversationId: 'conv-single-1',
          durationMs: 15,
          responseText: 'Single PC handled smoothly.',
        }),
      })
      cleanups.push(() => singleDaemon.stop())

      expect(singleDaemon.getWorkerId()).toBe('local-single-host')
      const summary = await singleDaemon.pollOnce({ waitForRuns: true })
      await singleDaemon.waitForIdle()
      expect(summary.triggered).toContain(project.id)

      const leaseRow = await runtime.store.getProjectWatchLease(project.id)
      expect(leaseRow?.leaseEpoch).toBe(1)
      expect(leaseRow?.status).toBe('released')
    },
  )
})
