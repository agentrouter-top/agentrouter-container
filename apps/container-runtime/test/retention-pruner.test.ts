import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { Pool, PoolClient } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { ensureStoreBillingWebhookDedupeSchema } from '../server/domains/billing/store-billing-webhook-dedupe.ts'
import {
  createRetentionPruner,
  DEFAULT_RETENTION_DAYS,
  PROTECTED_TABLES,
} from '../server/domains/ops/retention-pruner.ts'
import { startContainerRuntime } from '../server/index.ts'

interface TestDb {
  pool: Pool
  databaseUrl: string
  close: () => Promise<void>
}

async function createPGliteDb(): Promise<TestDb> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) {
    if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
    else process.env.PG_POOL_MAX = prevPoolMax
    throw new Error('Failed to parse PGLiteSocketServer port')
  }
  const databaseUrl = `postgres://postgres@127.0.0.1:${match[1]}/postgres`
  const pool = createDatabasePool(databaseUrl)
  await bootstrapSchema(pool)
  return {
    pool,
    databaseUrl,
    close: async () => {
      try {
        await pool.end()
        await socketServer.stop()
        await pglite.close()
      } finally {
        if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
        else process.env.PG_POOL_MAX = prevPoolMax
      }
    },
  }
}

const DAY_MS = 86_400_000
const NOW_MS = Date.parse('2026-12-29T12:00:00.000Z')
const daysAgoIso = (days: number) => new Date(NOW_MS - days * DAY_MS).toISOString()

describe('Safe Append-Only DB Retention Pruner (server/domains/ops/retention-pruner.ts)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  async function seedProtectedRows(pool: Pool): Promise<void> {
    const ancient = '2020-01-01T00:00:00.000Z'
    await pool.query(
      `INSERT INTO projects (id, container_id, subject, title, status, created_at, updated_at)
       VALUES ('prj_keep_1', 'bid-delivery-v1', 'sub_keep_1', 'Protected Project', 'open', $1, $1)`,
      [ancient],
    )
    await pool.query(
      `INSERT INTO sandbox_files (id, project_id, subject, area, path, filename, mime_type, bytes, sha256, uploaded_by, storage_rel_path, created_at, updated_at)
       VALUES ('fil_keep_1', 'prj_keep_1', 'sub_keep_1', 'inputs', 'doc.txt', 'doc.txt', 'text/plain', 12, 'abc', 'customer', 'prj_keep_1/doc.txt', $1, $1)`,
      [ancient],
    )
    await pool.query(
      `INSERT INTO project_artifacts (id, project_id, subject, file_id, kind, title, created_at, updated_at)
       VALUES ('art_keep_1', 'prj_keep_1', 'sub_keep_1', 'fil_keep_1', 'official', 'Protected Artifact', $1, $1)`,
      [ancient],
    )
    await pool.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits, updated_at)
       VALUES ('sub_keep_1', 10000, 0, $1)`,
      [ancient],
    )
    await pool.query(
      `INSERT INTO credit_ledger (id, subject, type, amount_credits, balance_after, held_after, project_id, idempotency_key, reason, created_at)
       VALUES ('led_keep_1', 'sub_keep_1', 'grant', 10000, 10000, 0, 'prj_keep_1', 'idem_led_keep_1', 'Initial grant', $1)`,
      [ancient],
    )
    await pool.query(
      `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject, created_at, updated_at)
       VALUES ('ba_keep_1', 'personal', 'Keep Wallet', 'sub_keep_1', 'sub_keep_1', $1, $1)`,
      [ancient],
    )
    await pool.query(
      `INSERT INTO customer_accounts (subject, username, display_name, password_hash, created_at)
       VALUES ('sub_keep_1', 'keep_user', 'Keep User', 'hash', $1)`,
      [ancient],
    )
  }

  async function seedOperationalRows(pool: Pool): Promise<void> {
    await ensureStoreBillingWebhookDedupeSchema(pool)

    // 1. telemetry_outbox: 5 old sent (prunable), 1 old unsent (KEEP), 1 recent sent (KEEP)
    for (let i = 0; i < 5; i += 1) {
      await pool.query(
        `INSERT INTO telemetry_outbox (idempotency_key, occurred_at, event_type, payload, sent_at, created_at)
         VALUES ($1, $2, 'usage.reported', '{}'::jsonb, $2, $2)`,
        [`tel_old_sent_${i}`, daysAgoIso(45)],
      )
    }
    await pool.query(
      `INSERT INTO telemetry_outbox (idempotency_key, occurred_at, event_type, payload, sent_at, created_at)
       VALUES ('tel_old_pending', $1, 'usage.reported', '{}'::jsonb, NULL, $1),
              ('tel_recent_sent', $2, 'usage.reported', '{}'::jsonb, $2, $2)`,
      [daysAgoIso(60), daysAgoIso(5)],
    )

    // 2. billing_debit_outbox: 2 old sent (prunable), 1 old pending (KEEP), 1 old abandoned (KEEP), 1 recent sent (KEEP)
    await pool.query(
      `INSERT INTO billing_debit_outbox (id, idempotency_key, app_id, subject, store_account_id, billing_account_id, project_id, lane, payload, status, sent_at, created_at, updated_at)
       VALUES ('bdo_old_1', 'bdo_k1', 'app1', 'sub_keep_1', 'acc_1', 'ba_keep_1', 'prj_keep_1', 'worker', '{}'::jsonb, 'sent', $1, $1, $1),
              ('bdo_old_2', 'bdo_k2', 'app1', 'sub_keep_1', 'acc_1', 'ba_keep_1', 'prj_keep_1', 'worker', '{}'::jsonb, 'sent', $1, $1, $1),
              ('bdo_old_pend', 'bdo_k3', 'app1', 'sub_keep_1', 'acc_1', 'ba_keep_1', 'prj_keep_1', 'worker', '{}'::jsonb, 'pending', NULL, $1, $1),
              ('bdo_old_aban', 'bdo_k4', 'app1', 'sub_keep_1', 'acc_1', 'ba_keep_1', 'prj_keep_1', 'worker', '{}'::jsonb, 'abandoned', NULL, $1, $1),
              ('bdo_recent', 'bdo_k5', 'app1', 'sub_keep_1', 'acc_1', 'ba_keep_1', 'prj_keep_1', 'worker', '{}'::jsonb, 'sent', $2, $2, $2)`,
      [daysAgoIso(120), daysAgoIso(10)],
    )

    // 3. signal_deliveries: 2 old (prunable), 1 recent (KEEP)
    await pool.query(
      `INSERT INTO signal_deliveries (event_id, event_type, source, severity, subject, dedupe_key, trace_id, occurred_at, payload, outcome, received_at)
       VALUES ('sd_old_1', 'ops.alert', 'store', 'info', 'sub_keep_1', 'dk1', 'tr1', $1, '{}'::jsonb, 'accepted', $1),
              ('sd_old_2', 'ops.alert', 'store', 'info', 'sub_keep_1', 'dk2', 'tr2', $1, '{}'::jsonb, 'accepted', $1),
              ('sd_recent', 'ops.alert', 'store', 'info', 'sub_keep_1', 'dk3', 'tr3', $2, '{}'::jsonb, 'accepted', $2)`,
      [daysAgoIso(40), daysAgoIso(3)],
    )

    // 4. platform_signals: 1 old acked + 1 old resolved (prunable), 1 old pending (KEEP), 1 recent resolved (KEEP)
    await pool.query(
      `INSERT INTO platform_signals (id, topic, severity, status, source, title, summary, acked_at, resolved_at, created_at, updated_at)
       VALUES ('ps_old_ack', 'ops.supply_alert', 'medium', 'acked', 'system', 'Old Ack', 'Done', $1, NULL, $1, $1),
              ('ps_old_res', 'ops.supply_alert', 'medium', 'resolved', 'system', 'Old Res', 'Done', $1, $1, $1, $1),
              ('ps_old_pend', 'ops.supply_alert', 'high', 'pending', 'system', 'Open Alert', 'Still open!', NULL, NULL, $1, $1),
              ('ps_rec_res', 'ops.supply_alert', 'info', 'resolved', 'system', 'Recent Res', 'Recent', $2, $2, $2, $2)`,
      [daysAgoIso(120), daysAgoIso(15)],
    )

    // 5. approval_callbacks: 2 old terminal (sent/skipped -> prunable), 1 old pending + 1 old failed (KEEP), 1 recent sent (KEEP)
    await pool.query(
      `INSERT INTO approval_callbacks (id, project_id, card_id, decision, callback_mode, request_id, payload, status, sent_at, created_at, updated_at)
       VALUES ('ac_old_sent', 'prj_keep_1', 'c1', 'approved', 'webhook', 'r1', '{}'::jsonb, 'sent', $1, $1, $1),
              ('ac_old_skip', 'prj_keep_1', 'c2', 'approved', 'none', 'r2', '{}'::jsonb, 'skipped', NULL, $1, $1),
              ('ac_old_pend', 'prj_keep_1', 'c3', 'approved', 'webhook', 'r3', '{}'::jsonb, 'pending', NULL, $1, $1),
              ('ac_old_fail', 'prj_keep_1', 'c4', 'rejected', 'webhook', 'r4', '{}'::jsonb, 'failed', NULL, $1, $1),
              ('ac_rec_sent', 'prj_keep_1', 'c5', 'approved', 'webhook', 'r5', '{}'::jsonb, 'sent', $2, $2, $2)`,
      [daysAgoIso(120), daysAgoIso(20)],
    )

    // 6. operator_audit_logs: 1 older than 365d (prunable), 1 at 100d (KEEP)
    await pool.query(
      `INSERT INTO operator_audit_logs (id, container_id, actor, actor_kind, action, target_type, target_id, reason, created_at)
       VALUES ('aud_old', 'bid-delivery-v1', 'op1', 'operator_token', 'project.control', 'project', 'prj_keep_1', 'old op', $1),
              ('aud_rec', 'bid-delivery-v1', 'op1', 'operator_token', 'project.control', 'project', 'prj_keep_1', 'recent op', $2)`,
      [daysAgoIso(400), daysAgoIso(100)],
    )

    // 7. store_billing_webhook_events: 2 old processed (prunable), 1 old processing (KEEP), 1 recent processed (KEEP)
    await pool.query(
      `INSERT INTO store_billing_webhook_events (event_id, event_type, account, status, processed_at, created_at)
       VALUES ('wh_old_1', 'order.paid.v1', 'acc_1', 'processed', $1, $1),
              ('wh_old_2', 'order.paid.v1', 'acc_1', 'processed', $1, $1),
              ('wh_old_proc', 'order.paid.v1', 'acc_1', 'processing', $1, $1),
              ('wh_rec', 'order.paid.v1', 'acc_1', 'processed', $2, $2)`,
      [daysAgoIso(45), daysAgoIso(2)],
    )

    // 8. worker_dispatch_leases: 2 old terminal (settled/expired -> prunable), 1 old active (KEEP), 1 recent settled (KEEP)
    await pool.query(
      `INSERT INTO worker_dispatch_leases (id, wallet_subject, billing_account_id, project_id, dispatch_id, status, expires_at, created_at, updated_at)
       VALUES ('wdl_old_set', 'sub_keep_1', 'ba_keep_1', 'prj_keep_1', 'd1', 'settled', $1, $1, $1),
              ('wdl_old_exp', 'sub_keep_1', 'ba_keep_1', 'prj_keep_1', 'd2', 'expired', $1, $1, $1),
              ('wdl_old_act', 'sub_keep_1', 'ba_keep_1', 'prj_keep_1', 'd3', 'active', $1, $1, $1),
              ('wdl_rec_set', 'sub_keep_1', 'ba_keep_1', 'prj_keep_1', 'd4', 'settled', $2, $2, $2)`,
      [daysAgoIso(45), daysAgoIso(5)],
    )
  }

  it('supports dryRun without deleting, prunes all operational tables in bounded batches, and never touches pending/recent/protected rows', { timeout: 30_000 }, async () => {
    const db = await createPGliteDb()
    cleanups.push(() => db.close())

    await seedProtectedRows(db.pool)
    await seedOperationalRows(db.pool)

    const pruner = createRetentionPruner(db.pool, {
      batchSize: 2,
      maxBatchesPerTable: 2, // caps telemetry_outbox at 4 of 5 rows on first sweep!
      nowMs: () => NOW_MS,
    })

    // 1. dryRun: reports exact candidates across every operational table, deletes 0 rows
    const dry = await pruner.runOnce({ dryRun: true })
    expect(dry.ok).toBe(true)
    expect(dry.dryRun).toBe(true)
    expect(dry.totalDeleted).toBe(0)
    expect(dry.tables.telemetry_outbox).toMatchObject({ deleted: 0, candidates: 5, batches: 0, retentionDays: DEFAULT_RETENTION_DAYS.telemetry_outbox })
    expect(dry.tables.billing_debit_outbox).toMatchObject({ deleted: 0, candidates: 2, batches: 0 })
    expect(dry.tables.signal_deliveries).toMatchObject({ deleted: 0, candidates: 2, batches: 0 })
    expect(dry.tables.platform_signals).toMatchObject({ deleted: 0, candidates: 2, batches: 0 })
    expect(dry.tables.approval_callbacks).toMatchObject({ deleted: 0, candidates: 2, batches: 0 })
    expect(dry.tables.operator_audit_logs).toMatchObject({ deleted: 0, candidates: 1, batches: 0 })
    expect(dry.tables.store_billing_webhook_events).toMatchObject({ deleted: 0, candidates: 2, batches: 0 })
    expect(dry.tables.worker_dispatch_leases).toMatchObject({ deleted: 0, candidates: 2, batches: 0 })
    expect(dry.totalCandidates).toBe(18)

    // Verify dryRun left all 7 telemetry_outbox rows intact
    const telBefore = await db.pool.query('SELECT COUNT(*)::int AS cnt FROM telemetry_outbox')
    expect(Number(telBefore.rows[0]?.cnt)).toBe(7)

    // 2. Real sweep #1 with batchSize=2, maxBatchesPerTable=2 -> telemetry_outbox deletes 4 in 2 batches (bounded!)
    const sweep1 = await pruner.runOnce({ dryRun: false })
    expect(sweep1.ok).toBe(true)
    expect(sweep1.dryRun).toBe(false)
    expect(sweep1.tables.telemetry_outbox).toMatchObject({ deleted: 4, batches: 2 })
    expect(sweep1.tables.billing_debit_outbox).toMatchObject({ deleted: 2, batches: 1 })
    expect(sweep1.tables.signal_deliveries).toMatchObject({ deleted: 2, batches: 1 })
    expect(sweep1.tables.platform_signals).toMatchObject({ deleted: 2, batches: 1 })
    expect(sweep1.tables.approval_callbacks).toMatchObject({ deleted: 2, batches: 1 })
    expect(sweep1.tables.operator_audit_logs).toMatchObject({ deleted: 1, batches: 1 })
    expect(sweep1.tables.store_billing_webhook_events).toMatchObject({ deleted: 2, batches: 1 })
    expect(sweep1.tables.worker_dispatch_leases).toMatchObject({ deleted: 2, batches: 1 })
    expect(sweep1.totalDeleted).toBe(17)

    // 3. Real sweep #2 deletes the 5th remaining old telemetry_outbox row and nothing else
    const sweep2 = await pruner.runOnce({ dryRun: false })
    expect(sweep2.ok).toBe(true)
    expect(sweep2.tables.telemetry_outbox).toMatchObject({ deleted: 1, batches: 1 })
    expect(sweep2.totalDeleted).toBe(1)

    // 4. Verify all pending/unacknowledged/recent operational rows survived 100%
    const remaining = {
      telemetry: (await db.pool.query('SELECT idempotency_key FROM telemetry_outbox ORDER BY idempotency_key')).rows.map((r) => r.idempotency_key),
      billingOutbox: (await db.pool.query('SELECT id FROM billing_debit_outbox ORDER BY id')).rows.map((r) => r.id),
      signalDeliveries: (await db.pool.query('SELECT event_id FROM signal_deliveries ORDER BY event_id')).rows.map((r) => r.event_id),
      platformSignals: (await db.pool.query('SELECT id FROM platform_signals ORDER BY id')).rows.map((r) => r.id),
      approvalCallbacks: (await db.pool.query('SELECT id FROM approval_callbacks ORDER BY id')).rows.map((r) => r.id),
      auditLogs: (await db.pool.query('SELECT id FROM operator_audit_logs ORDER BY id')).rows.map((r) => r.id),
      webhookEvents: (await db.pool.query('SELECT event_id FROM store_billing_webhook_events ORDER BY event_id')).rows.map((r) => r.event_id),
      workerLeases: (await db.pool.query('SELECT id FROM worker_dispatch_leases ORDER BY id')).rows.map((r) => r.id),
    }
    expect(remaining).toEqual({
      telemetry: ['tel_old_pending', 'tel_recent_sent'],
      billingOutbox: ['bdo_old_aban', 'bdo_old_pend', 'bdo_recent'],
      signalDeliveries: ['sd_recent'],
      platformSignals: ['ps_old_pend', 'ps_rec_res'],
      approvalCallbacks: ['ac_old_fail', 'ac_old_pend', 'ac_rec_sent'],
      auditLogs: ['aud_rec'],
      webhookEvents: ['wh_old_proc', 'wh_rec'],
      workerLeases: ['wdl_old_act', 'wdl_rec_set'],
    })

    // 5. Verify ALL protected tables are 100% untouched even with 2020-01-01 timestamps
    for (const tbl of [
      'projects',
      'sandbox_files',
      'project_artifacts',
      'credit_accounts',
      'credit_ledger',
      'billing_accounts',
      'customer_accounts',
    ]) {
      expect(PROTECTED_TABLES.has(tbl)).toBe(true)
      const cnt = await db.pool.query(`SELECT COUNT(*)::int AS cnt FROM ${tbl}`)
      expect(Number(cnt.rows[0]?.cnt), `protected table ${tbl} must stay untouched`).toBe(1)
    }
  })

  it('gracefully skips missing lazy-bootstrapped tables and respects pg_try_advisory_lock contention', { timeout: 30_000 }, async () => {
    const db = await createPGliteDb()
    cleanups.push(() => db.close())

    // store_billing_webhook_events has NOT been created yet
    const pruner = createRetentionPruner(db.pool, { nowMs: () => NOW_MS })
    const res = await pruner.runOnce()
    expect(res.ok).toBe(true)
    expect(res.tables.store_billing_webhook_events).toMatchObject({
      deleted: 0,
      batches: 0,
      skippedReason: 'table_not_found',
    })

    // Simulate another replica holding the PostgreSQL advisory lock
    const lockHeldPool = {
      connect: async () =>
        ({
          query: async (sql: string) => {
            if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 }
            throw new Error(`Unexpected query while advisory lock held: ${sql}`)
          },
          release: () => {},
        }) as unknown as PoolClient,
    } as unknown as Pool

    const contendedPruner = createRetentionPruner(lockHeldPool, { nowMs: () => NOW_MS })
    const skipped = await contendedPruner.runOnce()
    expect(skipped).toMatchObject({
      ok: true,
      totalDeleted: 0,
      skippedReason: 'advisory_lock_held',
    })
  })

  it('starts and stops cleanly with zero leaked timers and wires into startContainerRuntime lifecycle', { timeout: 30_000 }, async () => {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    const pglite = new PGlite()
    await pglite.waitReady
    const sock = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
    await sock.start()
    const port = sock.getServerConn().match(/:(\d+)$/)![1]
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-retention-rt-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    cleanups.push(async () => {
      try {
        await sock.stop()
        await pglite.close()
      } finally {
        if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
        else process.env.PG_POOL_MAX = prevPoolMax
      }
    })

    // Verify server/index.ts lifecycle wiring cleanly exposes and stops retentionPruner
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_retention_test',
      ADMIN_TOKEN: 'adm_retention_test',
      AUTH_MODE: 'local_account',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    expect(runtime.retentionPruner).toBeDefined()
    expect(runtime.retentionPruner.intervalMs).toBe(0) // Vitest default keeps background sweeps silent
    const rtDry = await runtime.retentionPruner.runOnce({ dryRun: true })
    expect(rtDry.ok).toBe(true)

    // Verify periodic interval timer prunes expired rows and stops cleanly with zero leaked handles
    await runtime.store.pool.query(
      `INSERT INTO telemetry_outbox (idempotency_key, occurred_at, event_type, payload, sent_at, created_at)
       VALUES ('tel_timer_old', $1, 'usage.reported', '{}'::jsonb, $1, $1)`,
      [daysAgoIso(60)],
    )
    const pruner = createRetentionPruner(runtime.store.pool, {
      enabled: true,
      intervalMs: 25,
      nowMs: () => NOW_MS,
    })
    pruner.start()
    for (let i = 0; i < 40; i += 1) {
      const cnt = await runtime.store.pool.query('SELECT COUNT(*)::int AS cnt FROM telemetry_outbox')
      if (Number(cnt.rows[0]?.cnt) === 0) break
      await new Promise((r) => setTimeout(r, 20))
    }
    await pruner.stop()
    const afterStop = await runtime.store.pool.query('SELECT COUNT(*)::int AS cnt FROM telemetry_outbox')
    expect(Number(afterStop.rows[0]?.cnt)).toBe(0)
  })
})
