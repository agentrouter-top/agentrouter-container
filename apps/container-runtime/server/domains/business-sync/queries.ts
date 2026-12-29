// Single-PoolClient business-sync database queries (PG_POOL_MAX=1 / PGlite safe) and sync state persistence.
import type { Pool } from 'pg'
import { SYNC_STATE_ROW_ID, type BusinessSyncQueryData, type DbRow } from './types.ts'

export async function fetchBusinessSyncQueryData(
  pool: Pool,
  includeTrafficFields: boolean,
): Promise<BusinessSyncQueryData> {
  const client = await pool.connect()
  try {
    const stateRes = await client.query(
      `SELECT source_seq, source_epoch FROM business_sync_state WHERE id = $1`,
      [SYNC_STATE_ROW_ID],
    )
    const outboxRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE sent_at IS NULL`,
    )
    const billingAccountsRes = await client.query(
      `SELECT * FROM billing_accounts ORDER BY created_at ASC`,
    )
    const creditAccountsRes = await client.query(`SELECT * FROM credit_accounts`)
    const customerAccountsRes = await client.query(
      `SELECT subject, username, display_name, created_at FROM customer_accounts`,
    )
    const projectsRes = await client.query(
      `SELECT id, subject, billing_account_id, status, quota_status,
              usage_input_tokens, usage_cache_read_tokens, usage_output_tokens,
              usage_billable_tokens, usage_turn_count, purged_at, created_at, updated_at
       FROM projects`,
    )
    const usageReportsRes = await client.query(
      `SELECT id, project_id, subject, billing_account_id, model,
              input_tokens, cache_read_tokens, output_tokens, billable_tokens,
              monthly_pass_tokens_delta, turn_count, created_at
       FROM project_usage_reports
       ORDER BY created_at ASC`,
    )
    const ledgerRes = await client.query(
      `SELECT id, subject, type, amount_credits, project_id, hold_id,
              idempotency_key, reason, metadata, created_at
       FROM credit_ledger
       ORDER BY created_at ASC`,
    )
    const subsRes = await client.query(
      `SELECT * FROM billing_subscriptions ORDER BY created_at ASC`,
    )
    const membersRes = await client.query(
      `SELECT * FROM billing_account_members ORDER BY created_at ASC`,
    )
    const memberUsageRes = await client.query(`SELECT * FROM billing_member_period_usage`)
    const topupsRes = await client.query(
      `SELECT * FROM topup_orders WHERE status = 'paid' ORDER BY created_at ASC`,
    )
    const trafficDailyRes = includeTrafficFields
      ? await client.query(
          `SELECT project_id, day_utc, subject, billing_account_id,
                  traffic_bytes_in, traffic_bytes_out, subagent_runs_count
           FROM project_traffic_daily`,
        )
      : { rows: [] as DbRow[] }

    return {
      stateRows: stateRes.rows as DbRow[],
      outboxRows: outboxRes.rows as DbRow[],
      billingAccountsRows: billingAccountsRes.rows as DbRow[],
      creditAccountsRows: creditAccountsRes.rows as DbRow[],
      customerAccountsRows: customerAccountsRes.rows as DbRow[],
      projectsRows: projectsRes.rows as DbRow[],
      usageReportsRows: usageReportsRes.rows as DbRow[],
      ledgerRows: ledgerRes.rows as DbRow[],
      subsRows: subsRes.rows as DbRow[],
      membersRows: membersRes.rows as DbRow[],
      memberUsageRows: memberUsageRes.rows as DbRow[],
      topupsRows: topupsRes.rows as DbRow[],
      trafficDailyRows: trafficDailyRes.rows as DbRow[],
    }
  } finally {
    client.release()
  }
}

export async function recordBusinessSyncState(
  pool: Pool,
  input: {
    sourceSeq: number
    sourceEpoch: string
    checksum: string
    status: number
    error: string | null
  },
): Promise<void> {
  await pool
    .query(
      `INSERT INTO business_sync_state (
         id, source_seq, source_epoch, last_checksum, last_synced_at, last_status, last_error, updated_at
       ) VALUES ($1, $2, $3, $4, CASE WHEN $6::text IS NULL THEN NOW() ELSE NULL END, $5, $6, NOW())
       ON CONFLICT (id) DO UPDATE
         SET source_seq = GREATEST(business_sync_state.source_seq, EXCLUDED.source_seq),
             last_checksum = EXCLUDED.last_checksum,
             last_synced_at = COALESCE(EXCLUDED.last_synced_at, business_sync_state.last_synced_at),
             last_status = EXCLUDED.last_status,
             last_error = EXCLUDED.last_error,
             updated_at = NOW()`,
      [
        SYNC_STATE_ROW_ID,
        Math.max(0, input.sourceSeq),
        input.sourceEpoch,
        input.checksum,
        input.status,
        input.error,
      ],
    )
    .catch(() => {})
}
