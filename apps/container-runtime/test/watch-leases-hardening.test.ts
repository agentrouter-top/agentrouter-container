import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool, withTransaction } from '../server/db.ts'
import { WatchLeasesDomain } from '../server/domains/handoff/watch-leases-repo.ts'
import type { StoreDomainContext } from '../server/domains/shared/types.ts'

interface LeaseTestEnv {
  pool: Pool
  domain: WatchLeasesDomain
  projectId: string
  close: () => Promise<void>
}

async function createLeaseTestEnv(): Promise<LeaseTestEnv> {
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

  const projectId = 'prj_lease_hardening_1'
  await pool.query(
    `INSERT INTO projects (id, container_id, subject, title, status, workflow_mode)
     VALUES ($1, 'bid-delivery-v1', 'sub_test', 'Lease Hardening Project', 'in_progress', 'direct')`,
    [projectId],
  )

  const ctx = {
    pool,
    executorOnlineTtlMs: 30_000,
    strictLeaseFencing: false,
  } as unknown as StoreDomainContext

  return {
    pool,
    domain: new WatchLeasesDomain(ctx),
    projectId,
    close: async () => {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

describe('WatchLeasesDomain fencing & affinity hardening', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  it('blocks split-brain heartbeat takeover on expired, released, and draining leases', async () => {
    const env = await createLeaseTestEnv()
    cleanups.push(() => env.close())

    await withTransaction(env.pool, async (client) => {
      await env.domain.upsertWorkerPresenceTx(client, { workerId: 'worker-a', agentId: 'agent-a' })
      await env.domain.upsertWorkerPresenceTx(client, { workerId: 'worker-b', agentId: 'agent-b' })
    })

    // 1. Worker A acquires lease (epoch 1) and lease expires in DB.
    const expiredIso = new Date(Date.now() - 10_000).toISOString()
    const acquired = await withTransaction(env.pool, (client) =>
      env.domain.acquireOrRenewLeaseTx(client, {
        projectId: env.projectId,
        workerId: 'worker-a',
        agentId: 'agent-a',
        leaseTtlSeconds: 90,
        leaseExpiresAt: expiredIso,
        isSelfRenewal: false,
        existingLease: null,
      }),
    )
    expect(acquired.leaseEpoch).toBe(1)

    // Worker B attempts heartbeat takeover on expired lease (without epoch AND with epoch 1) -> 409!
    const futureIso = new Date(Date.now() + 60_000).toISOString()
    await expect(
      withTransaction(env.pool, (client) =>
        env.domain.renewLeaseHeartbeatTx(client, {
          projectId: env.projectId,
          workerId: 'worker-b',
          agentId: 'agent-b',
          leaseTtlSeconds: 90,
          leaseExpiresAt: futureIso,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

    await expect(
      withTransaction(env.pool, (client) =>
        env.domain.renewLeaseHeartbeatTx(client, {
          projectId: env.projectId,
          workerId: 'worker-b',
          agentId: 'agent-b',
          leaseTtlSeconds: 90,
          leaseExpiresAt: futureIso,
          providedLeaseEpoch: 1,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

    // Holder must remain worker-a at epoch 1 until Worker B properly re-claims via acquireOrRenewLeaseTx.
    const beforeReclaim = await env.domain.getProjectLease(env.projectId)
    expect(beforeReclaim?.holderWorkerId).toBe('worker-a')
    expect(beforeReclaim?.leaseEpoch).toBe(1)

    // Proper claim bumps epoch monotonically to 2 and fences zombie Worker A (epoch 1).
    const reclaimed = await withTransaction(env.pool, (client) =>
      env.domain.acquireOrRenewLeaseTx(client, {
        projectId: env.projectId,
        workerId: 'worker-b',
        agentId: 'agent-b',
        leaseTtlSeconds: 90,
        leaseExpiresAt: futureIso,
        isSelfRenewal: false,
        existingLease: beforeReclaim,
      }),
    )
    expect(reclaimed.leaseEpoch).toBe(2)
    await expect(env.domain.assertLeaseEpochForMutation(env.projectId, 1)).rejects.toMatchObject({
      status: 409,
      code: 'stale_lease_epoch',
    })

    // 2. Draining lease: holder (worker-b) can self-renew, peer (worker-a) is rejected 409!
    await env.pool.query(
      `UPDATE project_watch_leases SET status = 'draining' WHERE project_id = $1`,
      [env.projectId],
    )
    const selfRenewDraining = await withTransaction(env.pool, (client) =>
      env.domain.renewLeaseHeartbeatTx(client, {
        projectId: env.projectId,
        workerId: 'worker-b',
        agentId: 'agent-b',
        leaseTtlSeconds: 90,
        leaseExpiresAt: futureIso,
        providedLeaseEpoch: 2,
      }),
    )
    expect(selfRenewDraining.status).toBe('draining')
    await expect(
      withTransaction(env.pool, (client) =>
        env.domain.renewLeaseHeartbeatTx(client, {
          projectId: env.projectId,
          workerId: 'worker-a',
          agentId: 'agent-a',
          leaseTtlSeconds: 90,
          leaseExpiresAt: futureIso,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })

    // 3. Released lease: BOTH original holder and peer are blocked from heartbeat renewal until re-claimed.
    await withTransaction(env.pool, (client) =>
      env.domain.releaseLeaseTx(client, {
        projectId: env.projectId,
        providedLeaseEpoch: 2,
      }),
    )
    for (const workerId of ['worker-b', 'worker-a']) {
      await expect(
        withTransaction(env.pool, (client) =>
          env.domain.renewLeaseHeartbeatTx(client, {
            projectId: env.projectId,
            workerId,
            agentId: workerId,
            leaseTtlSeconds: 90,
            leaseExpiresAt: futureIso,
          }),
        ),
      ).rejects.toMatchObject({ status: 409, code: 'stale_lease_epoch' })
    }
  })

  it('does not treat expired cooldown_until as sticky in isPreferredWorkerHealthyForAffinityTx', async () => {
    const env = await createLeaseTestEnv()
    cleanups.push(() => env.close())

    await env.pool.query(
      `INSERT INTO watch_workers (
         worker_id, agent_id, status, draining, active_runs, max_concurrent,
         quota_headroom_pct, cooldown_until, last_heartbeat_at
       ) VALUES
         ('w-expired-cd', 'a1', 'cooldown', FALSE, 0, 3, 80, NOW() - INTERVAL '10 seconds', NOW()),
         ('w-active-cd',  'a2', 'cooldown', FALSE, 0, 3, 80, NOW() + INTERVAL '60 seconds', NOW()),
         ('w-null-cd',    'a3', 'cooldown', FALSE, 0, 3, 80, NULL, NOW()),
         ('w-stale-cd',   'a4', 'cooldown', FALSE, 0, 3, 80, NOW() - INTERVAL '10 seconds', NOW() - INTERVAL '120 seconds')`,
    )

    const results = await withTransaction(env.pool, async (client) => ({
      expired: await env.domain.isPreferredWorkerHealthyForAffinityTx(client, 'w-expired-cd'),
      active: await env.domain.isPreferredWorkerHealthyForAffinityTx(client, 'w-active-cd'),
      nullCooldown: await env.domain.isPreferredWorkerHealthyForAffinityTx(client, 'w-null-cd'),
      stale: await env.domain.isPreferredWorkerHealthyForAffinityTx(client, 'w-stale-cd'),
    }))

    expect(results.expired).toEqual({ exists: true, healthy: true })
    expect(results.active).toEqual({ exists: true, healthy: false, reason: 'preferred_in_cooldown' })
    expect(results.nullCooldown).toEqual({
      exists: true,
      healthy: false,
      reason: 'preferred_in_cooldown',
    })
    expect(results.stale).toEqual({
      exists: true,
      healthy: false,
      reason: 'preferred_offline_or_stale',
    })
  })

  it('clamps leaseTtlSeconds to [15, 3600] on lease writes and rejects non-finite/negative/fractional epochs', async () => {
    const env = await createLeaseTestEnv()
    cleanups.push(() => env.close())

    const futureIso = new Date(Date.now() + 60_000).toISOString()

    await withTransaction(env.pool, (client) =>
      env.domain.upsertWorkerPresenceTx(client, { workerId: 'worker-ttl', agentId: 'agent-ttl' }),
    )

    // Too small -> clamped to 15
    const lowTtl = await withTransaction(env.pool, (client) =>
      env.domain.acquireOrRenewLeaseTx(client, {
        projectId: env.projectId,
        workerId: 'worker-ttl',
        agentId: 'agent-ttl',
        leaseTtlSeconds: 2,
        leaseExpiresAt: futureIso,
        isSelfRenewal: false,
        existingLease: null,
      }),
    )
    expect(lowTtl.leaseTtlSeconds).toBe(15)

    // Too large -> clamped to 3600
    const highTtl = await withTransaction(env.pool, (client) =>
      env.domain.renewLeaseHeartbeatTx(client, {
        projectId: env.projectId,
        workerId: 'worker-ttl',
        agentId: 'agent-ttl',
        leaseTtlSeconds: 99_999,
        leaseExpiresAt: futureIso,
        providedLeaseEpoch: 1,
      }),
    )
    expect(highTtl.leaseTtlSeconds).toBe(3600)

    // NaN -> falls back to default 90
    const nanTtl = await withTransaction(env.pool, (client) =>
      env.domain.renewLeaseHeartbeatTx(client, {
        projectId: env.projectId,
        workerId: 'worker-ttl',
        agentId: 'agent-ttl',
        leaseTtlSeconds: Number.NaN,
        leaseExpiresAt: futureIso,
        providedLeaseEpoch: 1,
      }),
    )
    expect(nanTtl.leaseTtlSeconds).toBe(90)

    // Invalid epochs MUST throw 400 invalid_lease_epoch (never silently bypass NaN < epoch!)
    for (const badEpoch of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      await expect(
        env.domain.assertLeaseEpochForMutation(env.projectId, badEpoch),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_lease_epoch' })

      await expect(
        withTransaction(env.pool, (client) =>
          env.domain.renewLeaseHeartbeatTx(client, {
            projectId: env.projectId,
            workerId: 'worker-ttl',
            agentId: 'agent-ttl',
            leaseTtlSeconds: 90,
            leaseExpiresAt: futureIso,
            providedLeaseEpoch: badEpoch,
          }),
        ),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_lease_epoch' })

      await expect(
        withTransaction(env.pool, (client) =>
          env.domain.releaseLeaseTx(client, {
            projectId: env.projectId,
            providedLeaseEpoch: badEpoch,
          }),
        ),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_lease_epoch' })
    }
  })
})
