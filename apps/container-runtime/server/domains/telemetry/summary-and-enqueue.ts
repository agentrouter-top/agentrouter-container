import type { Pool } from 'pg'
import type { RuntimeConfig } from '../../config.ts'
import {
  buildTelemetryPayload,
  toOptionalIsoString,
  type Queryable,
  type TelemetryEventInput,
  type TelemetrySummary,
} from './types-and-redaction.ts'

export async function enqueueTelemetryEvent(
  txClient: Queryable,
  event: TelemetryEventInput,
): Promise<{ inserted: boolean }> {
  const payload = buildTelemetryPayload(event)
  const res = await txClient.query(
    `INSERT INTO telemetry_outbox (
       idempotency_key, occurred_at, event_type, external_order_id, payload
     ) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      payload.idempotencyKey,
      payload.occurredAt,
      payload.eventType,
      payload.externalOrderId ?? null,
      JSON.stringify(payload),
    ],
  )
  return { inserted: (res.rowCount ?? res.rows.length) > 0 }
}

export async function getTelemetrySummary(
  pool: Pool,
  config: Pick<RuntimeConfig, 'container' | 'executionMode' | 'containerAppId'>,
): Promise<TelemetrySummary> {
  const client = await pool.connect()
  try {
    const ordersRes = await client.query(
      `SELECT status, COUNT(*)::int AS count FROM projects WHERE purged_at IS NULL GROUP BY status`,
    )
    const deliveriesRes = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM project_events
       WHERE payload->>'kind' = 'card'
         AND payload->'card'->>'type' = 'deliverable_bundle'`,
    )
    const filesRes = await client.query(
      `SELECT COUNT(*)::int AS file_count, COALESCE(SUM(bytes), 0)::bigint AS total_bytes
       FROM sandbox_files
       WHERE purged_at IS NULL AND deleted_at IS NULL`,
    )
    const holdsRes = await client.query(
      `SELECT COALESCE(SUM(amount_credits), 0)::bigint AS held_credits
       FROM credit_holds
       WHERE status = 'held'`,
    )
    const ledgerRes = await client.query(
      `SELECT type, COALESCE(SUM(amount_credits), 0)::bigint AS total_credits
       FROM credit_ledger
       WHERE type IN ('settle', 'charge')
       GROUP BY type`,
    )
    const topupsRes = await client.query(
      `SELECT COUNT(*)::int AS paid_count, COALESCE(SUM(amount_fen), 0)::bigint AS paid_fen
       FROM topup_orders
       WHERE status = 'paid'`,
    )
    const usageRes = await client.query(
      `SELECT COUNT(*)::int AS report_count,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(billable_tokens), 0)::bigint AS billable_tokens,
              COALESCE(SUM(turn_count), 0)::bigint AS turn_count
       FROM project_usage_reports`,
    )
    const outboxRes = await client.query(
      `SELECT COUNT(*) FILTER (WHERE sent_at IS NULL)::int AS pending,
              COUNT(*) FILTER (WHERE sent_at IS NOT NULL)::int AS sent,
              MAX(sent_at) AS last_sent_at
       FROM telemetry_outbox`,
    )

    const byStatus: Record<string, number> = {}
    let totalOrders = 0
    for (const row of ordersRes.rows) {
      const status = String(row.status)
      const count = Number(row.count ?? 0)
      byStatus[status] = count
      totalOrders += count
    }

    let settledCredits = 0
    let chargedCredits = 0
    for (const row of ledgerRes.rows) {
      if (row.type === 'settle') settledCredits = Number(row.total_credits ?? 0)
      if (row.type === 'charge') chargedCredits = Number(row.total_credits ?? 0)
    }

    const fileRow = filesRes.rows[0] ?? {}
    const holdRow = holdsRes.rows[0] ?? {}
    const topupRow = topupsRes.rows[0] ?? {}
    const usageRow = usageRes.rows[0] ?? {}
    const outboxRow = outboxRes.rows[0] ?? {}

    return {
      recipe: config.container.id,
      executionMode: config.executionMode,
      appId: config.containerAppId,
      generatedAt: new Date().toISOString(),
      orders: {
        total: totalOrders,
        byStatus,
      },
      deliveries: {
        publishedCount: Number(deliveriesRes.rows[0]?.count ?? 0),
      },
      projectSpace: {
        fileCount: Number(fileRow.file_count ?? 0),
        totalBytes: Number(fileRow.total_bytes ?? 0),
      },
      outcomes: {
        heldCredits: Number(holdRow.held_credits ?? 0),
        settledCredits,
        chargedCredits,
        topupPaidFen: Number(topupRow.paid_fen ?? 0),
        topupPaidCount: Number(topupRow.paid_count ?? 0),
      },
      usage: {
        inputTokens: Number(usageRow.input_tokens ?? 0),
        cacheReadTokens: Number(usageRow.cache_read_tokens ?? 0),
        outputTokens: Number(usageRow.output_tokens ?? 0),
        billableTokens: Number(usageRow.billable_tokens ?? 0),
        turnCount: Number(usageRow.turn_count ?? 0),
        reportCount: Number(usageRow.report_count ?? 0),
      },
      outbox: {
        pending: Number(outboxRow.pending ?? 0),
        sent: Number(outboxRow.sent ?? 0),
        lastSentAt: toOptionalIsoString(outboxRow.last_sent_at),
      },
    }
  } finally {
    client.release()
  }
}
