// Safe, bounded, multi-replica-coordinated DB retention pruner for append-only operational tables.
// NEVER touches financial, billing authority, project, file, artifact, persona, or user tables.
import type { Pool, PoolClient } from 'pg'

export const DEFAULT_RETENTION_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6 hours
export const DEFAULT_RETENTION_BATCH_SIZE = 500
export const DEFAULT_RETENTION_MAX_BATCHES_PER_TABLE = 10

export const DEFAULT_RETENTION_DAYS = Object.freeze({
  telemetry_outbox: 30,
  billing_debit_outbox: 90,
  signal_deliveries: 30,
  platform_signals: 90,
  approval_callbacks: 90,
  operator_audit_logs: 365,
  store_billing_webhook_events: 30,
  worker_dispatch_leases: 30,
})

export type PrunableTableName = keyof typeof DEFAULT_RETENTION_DAYS

/** Hard-coded safety denylist: pruner refuses at runtime to ever DELETE from these tables. */
export const PROTECTED_TABLES: ReadonlySet<string> = new Set([
  'credit_ledger', 'credit_accounts', 'credit_holds', 'topup_orders',
  'billing_accounts', 'billing_account_members', 'billing_subscriptions',
  'billing_member_period_usage', 'user_billing_context', 'entitlement_grants',
  'store_entitlement_deliveries', 'trial_grant_claims',
  'projects', 'project_events', 'project_usage_reports', 'project_usage_conversations',
  'project_traffic_daily', 'project_annotations', 'project_folders',
  'project_external_refs', 'project_repo_versions', 'project_share_links',
  'sandbox_files', 'sandbox_file_versions', 'space_files', 'vault_profiles', 'vault_items',
  'project_artifacts', 'project_deliverables', 'artifact_share_links',
  'personas', 'persona_profiles', 'persona_versions', 'persona_proposals', 'persona_bindings',
  'users', 'customer_accounts', 'sessions', 'container_config',
  'ai_invite_codes', 'ai_invite_redemptions',
])

// Stable 2x int32 Postgres advisory lock keys ('arct', 'retn') for multi-replica coordination.
const RETENTION_ADVISORY_LOCK_KEY_1 = 0x61726374
const RETENTION_ADVISORY_LOCK_KEY_2 = 0x7265746e

interface TableRetentionRule {
  readonly table: PrunableTableName
  readonly pkColumn: string
  readonly whereClause: string
  readonly defaultDays: number
  readonly envDaysKey: string
}

const TABLE_RETENTION_RULES: readonly TableRetentionRule[] = [
  {
    table: 'telemetry_outbox',
    pkColumn: 'id',
    whereClause: 'sent_at IS NOT NULL AND sent_at < $1::timestamptz',
    defaultDays: DEFAULT_RETENTION_DAYS.telemetry_outbox,
    envDaysKey: 'RETENTION_TELEMETRY_OUTBOX_DAYS',
  },
  {
    table: 'billing_debit_outbox',
    pkColumn: 'id',
    whereClause: "status = 'sent' AND COALESCE(sent_at, updated_at, created_at) < $1::timestamptz",
    defaultDays: DEFAULT_RETENTION_DAYS.billing_debit_outbox,
    envDaysKey: 'RETENTION_BILLING_OUTBOX_DAYS',
  },
  {
    table: 'signal_deliveries',
    pkColumn: 'event_id',
    whereClause: 'received_at < $1::timestamptz',
    defaultDays: DEFAULT_RETENTION_DAYS.signal_deliveries,
    envDaysKey: 'RETENTION_SIGNAL_DELIVERIES_DAYS',
  },
  {
    table: 'platform_signals',
    pkColumn: 'seq',
    whereClause:
      "status IN ('acked', 'resolved') AND COALESCE(resolved_at, acked_at, updated_at, created_at) < $1::timestamptz",
    defaultDays: DEFAULT_RETENTION_DAYS.platform_signals,
    envDaysKey: 'RETENTION_PLATFORM_SIGNALS_DAYS',
  },
  {
    table: 'approval_callbacks',
    pkColumn: 'id',
    whereClause:
      "status IN ('sent', 'skipped', 'abandoned') AND COALESCE(sent_at, updated_at, created_at) < $1::timestamptz",
    defaultDays: DEFAULT_RETENTION_DAYS.approval_callbacks,
    envDaysKey: 'RETENTION_APPROVAL_CALLBACKS_DAYS',
  },
  {
    table: 'operator_audit_logs',
    pkColumn: 'seq',
    whereClause: 'created_at < $1::timestamptz',
    defaultDays: DEFAULT_RETENTION_DAYS.operator_audit_logs,
    envDaysKey: 'RETENTION_AUDIT_LOGS_DAYS',
  },
  {
    table: 'store_billing_webhook_events',
    pkColumn: 'event_id',
    whereClause: "status = 'processed' AND processed_at < $1::timestamptz",
    defaultDays: DEFAULT_RETENTION_DAYS.store_billing_webhook_events,
    envDaysKey: 'RETENTION_STORE_WEBHOOK_EVENTS_DAYS',
  },
  {
    table: 'worker_dispatch_leases',
    pkColumn: 'id',
    whereClause:
      "status IN ('settled', 'released', 'expired') AND COALESCE(updated_at, expires_at, created_at) < $1::timestamptz",
    defaultDays: DEFAULT_RETENTION_DAYS.worker_dispatch_leases,
    envDaysKey: 'RETENTION_WORKER_LEASES_DAYS',
  },
]

export interface RetentionPrunerOptions {
  enabled?: boolean
  intervalMs?: number
  batchSize?: number
  maxBatchesPerTable?: number
  dryRun?: boolean
  retentionDays?: Partial<Record<PrunableTableName, number>>
  nowMs?: () => number
  env?: Record<string, string | undefined>
}

export interface RetentionRunOptions {
  dryRun?: boolean
  nowMs?: number
  batchSize?: number
  maxBatchesPerTable?: number
  tables?: readonly PrunableTableName[]
}

export interface TablePruneSummary {
  deleted: number
  candidates: number
  batches: number
  retentionDays: number
  skippedReason?: string
}

export interface RetentionPruneResult {
  ok: boolean
  dryRun: boolean
  totalDeleted: number
  totalCandidates: number
  tables: Record<string, TablePruneSummary>
  durationMs: number
  skippedReason?: string
}

export interface RetentionPruner {
  readonly enabled: boolean
  readonly intervalMs: number
  readonly batchSize: number
  readonly maxBatchesPerTable: number
  readonly dryRun: boolean
  runOnce: (opts?: RetentionRunOptions) => Promise<RetentionPruneResult>
  start: () => void
  stop: () => Promise<void>
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (!raw?.trim()) return fallback
  const norm = raw.trim().toLowerCase()
  if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true
  if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false
  return fallback
}

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback
  return Math.max(min, Math.min(max, Math.floor(val)))
}

function parseIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback
  return clampInt(Number(raw.trim()), fallback, min, max)
}

async function tryAcquireAdvisoryLock(
  client: PoolClient,
): Promise<{ acquired: boolean; supported: boolean }> {
  try {
    const res = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [RETENTION_ADVISORY_LOCK_KEY_1, RETENTION_ADVISORY_LOCK_KEY_2],
    )
    return { acquired: Boolean(res.rows[0]?.locked), supported: true }
  } catch (err) {
    const pgCode = (err as { code?: string } | null)?.code
    const msg = err instanceof Error ? err.message : String(err)
    if (pgCode === '42883' || /pg_try_advisory_lock/i.test(msg)) {
      return { acquired: true, supported: false }
    }
    throw err
  }
}

async function releaseAdvisoryLock(client: PoolClient): Promise<void> {
  await client
    .query('SELECT pg_advisory_unlock($1, $2)', [
      RETENTION_ADVISORY_LOCK_KEY_1,
      RETENTION_ADVISORY_LOCK_KEY_2,
    ])
    .catch(() => {})
}

async function tableExistsInCurrentSchema(client: PoolClient, tableName: string): Promise<boolean> {
  const res = await client.query<{ found: number }>(
    `SELECT 1 AS found
     FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name = $1
     LIMIT 1`,
    [tableName],
  )
  return res.rows.length > 0
}

const OPTION_KEYS = new Set([
  'enabled', 'intervalMs', 'batchSize', 'maxBatchesPerTable',
  'dryRun', 'retentionDays', 'nowMs', 'env',
])

export function createRetentionPruner(
  pool: Pool,
  optionsOrEnv: RetentionPrunerOptions | Record<string, string | undefined> = {},
): RetentionPruner {
  const isOptionsObj = Object.keys(optionsOrEnv).some((k) => OPTION_KEYS.has(k))
  const opts: RetentionPrunerOptions = isOptionsObj
    ? (optionsOrEnv as RetentionPrunerOptions)
    : { env: optionsOrEnv as Record<string, string | undefined> }
  const env = opts.env ?? process.env

  const enabled = opts.enabled ?? parseBoolEnv(env.RETENTION_PRUNER_ENABLED, true)
  const intervalMs =
    opts.intervalMs !== undefined
      ? clampInt(opts.intervalMs, DEFAULT_RETENTION_PRUNE_INTERVAL_MS, 0, 7 * 86_400_000)
      : parseIntEnv(env.RETENTION_PRUNE_INTERVAL_MS, DEFAULT_RETENTION_PRUNE_INTERVAL_MS, 0, 7 * 86_400_000)
  const batchSize =
    opts.batchSize !== undefined
      ? clampInt(opts.batchSize, DEFAULT_RETENTION_BATCH_SIZE, 1, 10_000)
      : parseIntEnv(env.RETENTION_BATCH_SIZE, DEFAULT_RETENTION_BATCH_SIZE, 1, 10_000)
  const maxBatchesPerTable =
    opts.maxBatchesPerTable !== undefined
      ? clampInt(opts.maxBatchesPerTable, DEFAULT_RETENTION_MAX_BATCHES_PER_TABLE, 1, 1_000)
      : parseIntEnv(env.RETENTION_MAX_BATCHES_PER_TABLE, DEFAULT_RETENTION_MAX_BATCHES_PER_TABLE, 1, 1_000)
  const defaultDryRun = opts.dryRun ?? parseBoolEnv(env.RETENTION_DRY_RUN, false)
  const clockNowMs = opts.nowMs ?? (() => Date.now())

  const resolvedDays = new Map<PrunableTableName, number>()
  for (const rule of TABLE_RETENTION_RULES) {
    if (PROTECTED_TABLES.has(rule.table)) {
      throw new Error(`Refusing to register protected table for retention pruning: ${rule.table}`)
    }
    const override = opts.retentionDays?.[rule.table]
    const days =
      override !== undefined
        ? clampInt(override, rule.defaultDays, 1, 3650)
        : parseIntEnv(env[rule.envDaysKey], rule.defaultDays, 1, 3650)
    resolvedDays.set(rule.table, days)
  }

  let stopped = false
  let timer: ReturnType<typeof setInterval> | null = null
  let activeSweep: Promise<RetentionPruneResult> | null = null

  async function executeSweep(runOpts: RetentionRunOptions = {}): Promise<RetentionPruneResult> {
    const startedAt = Date.now()
    const dryRun = runOpts.dryRun ?? defaultDryRun
    const nowMs = runOpts.nowMs ?? clockNowMs()
    const effectiveBatchSize = clampInt(runOpts.batchSize, batchSize, 1, 10_000)
    const effectiveMaxBatches = clampInt(runOpts.maxBatchesPerTable, maxBatchesPerTable, 1, 1_000)
    const tableFilter = runOpts.tables ? new Set(runOpts.tables) : null

    const tables: Record<string, TablePruneSummary> = {}
    let totalDeleted = 0
    let totalCandidates = 0

    const client = await pool.connect()
    let lockSupported = false
    let lockAcquired = false
    try {
      const lock = await tryAcquireAdvisoryLock(client)
      lockSupported = lock.supported
      lockAcquired = lock.acquired
      if (!lock.acquired) {
        return {
          ok: true, dryRun, totalDeleted: 0, totalCandidates: 0, tables,
          durationMs: Date.now() - startedAt, skippedReason: 'advisory_lock_held',
        }
      }

      for (const rule of TABLE_RETENTION_RULES) {
        if (tableFilter && !tableFilter.has(rule.table)) continue
        const retentionDays = resolvedDays.get(rule.table) ?? rule.defaultDays
        if (PROTECTED_TABLES.has(rule.table)) {
          tables[rule.table] = { deleted: 0, candidates: 0, batches: 0, retentionDays, skippedReason: 'protected_table' }
          continue
        }

        const cutoffIso = new Date(nowMs - retentionDays * 86_400_000).toISOString()
        if (!(await tableExistsInCurrentSchema(client, rule.table))) {
          tables[rule.table] = { deleted: 0, candidates: 0, batches: 0, retentionDays, skippedReason: 'table_not_found' }
          continue
        }

        if (dryRun) {
          const cntRes = await client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM ${rule.table} WHERE ${rule.whereClause}`,
            [cutoffIso],
          )
          const candidates = Number(cntRes.rows[0]?.cnt ?? 0)
          totalCandidates += candidates
          tables[rule.table] = { deleted: 0, candidates, batches: 0, retentionDays }
          continue
        }

        let deletedForTable = 0
        let batchesForTable = 0
        for (let b = 0; b < effectiveMaxBatches; b += 1) {
          if (stopped) break
          const delRes = await client.query(
            `DELETE FROM ${rule.table}
             WHERE ${rule.pkColumn} IN (
               SELECT ${rule.pkColumn} FROM ${rule.table}
               WHERE ${rule.whereClause}
               ORDER BY ${rule.pkColumn} ASC
               LIMIT $2
             )`,
            [cutoffIso, effectiveBatchSize],
          )
          const deletedCount = delRes.rowCount ?? 0
          if (deletedCount === 0) break
          deletedForTable += deletedCount
          batchesForTable += 1
          if (deletedCount < effectiveBatchSize) break
        }

        totalDeleted += deletedForTable
        totalCandidates += deletedForTable
        tables[rule.table] = {
          deleted: deletedForTable,
          candidates: deletedForTable,
          batches: batchesForTable,
          retentionDays,
        }
      }

      return { ok: true, dryRun, totalDeleted, totalCandidates, tables, durationMs: Date.now() - startedAt }
    } finally {
      if (lockAcquired && lockSupported) await releaseAdvisoryLock(client)
      client.release()
    }
  }

  async function runOnce(runOpts: RetentionRunOptions = {}): Promise<RetentionPruneResult> {
    if (activeSweep) {
      return {
        ok: true, dryRun: runOpts.dryRun ?? defaultDryRun,
        totalDeleted: 0, totalCandidates: 0, tables: {}, durationMs: 0,
        skippedReason: 'sweep_in_progress',
      }
    }
    const promise = executeSweep(runOpts).finally(() => {
      if (activeSweep === promise) activeSweep = null
    })
    activeSweep = promise
    return promise
  }

  function start(): void {
    if (!enabled || intervalMs <= 0 || timer) return
    stopped = false
    timer = setInterval(() => {
      if (stopped) return
      void runOnce().catch((err) => {
        process.stderr.write(
          `[container-runtime] retention pruner tick error: ${err instanceof Error ? err.message : String(err)}\n`,
        )
      })
    }, intervalMs)
    timer.unref?.()
  }

  async function stop(): Promise<void> {
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (activeSweep) await activeSweep.catch(() => {})
  }

  return { enabled, intervalMs, batchSize, maxBatchesPerTable, dryRun: defaultDryRun, runOnce, start, stop }
}
