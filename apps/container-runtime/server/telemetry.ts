import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { isSimulatedLedgerKey } from './access-gate.ts'
import type { ExecutionMode, RuntimeConfig } from './config.ts'

export type TelemetryEventType =
  | 'order.created'
  | 'order.paid'
  | 'order.delivered'
  | 'order.completed'
  | 'order.cancelled'
  | 'outcome.settled'
  | 'usage.reported'
  | 'topup.paid'
  | 'intake_submitted'
  | 'custom'

export interface TelemetryEventInput {
  idempotencyKey: string
  occurredAt: string | Date
  eventType: TelemetryEventType
  externalOrderId?: string | null
  customerRef?: string | null
  model?: string | null
  revenueFen?: number
  creditsDelta?: number
  inputTokens?: number
  cacheReadTokens?: number
  outputTokens?: number
  billableTokens?: number
  turnCount?: number
  status?: string | null
  dimensions?: Record<string, unknown>
}

export interface TelemetryPayload {
  idempotencyKey: string
  occurredAt: string
  eventType: TelemetryEventType
  externalOrderId?: string
  customerRef?: string
  model?: string
  revenueFen: number
  creditsDelta: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  billableTokens: number
  turnCount: number
  status?: string
  dimensions: Record<string, unknown>
}

export interface TelemetrySummary {
  recipe: string
  executionMode: ExecutionMode
  appId: string
  generatedAt: string
  orders: {
    total: number
    byStatus: Record<string, number>
  }
  deliveries: {
    publishedCount: number
  }
  projectSpace: {
    fileCount: number
    totalBytes: number
  }
  outcomes: {
    heldCredits: number
    settledCredits: number
    chargedCredits: number
    topupPaidFen: number
    topupPaidCount: number
  }
  usage: {
    inputTokens: number
    cacheReadTokens: number
    outputTokens: number
    billableTokens: number
    turnCount: number
    reportCount: number
  }
  outbox: {
    pending: number
    sent: number
    lastSentAt: string | null
  }
}

export interface FlushTelemetryOptions {
  backfill?: boolean
  batchSize?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface FlushTelemetryResult {
  ok: boolean
  configured: boolean
  sent: number
  deduplicated: number
  remaining: number
  status?: number
  error?: string
}

type Queryable = Pick<Pool | PoolClient, 'query'>

export function isTelemetryConfigured(config: Pick<
  RuntimeConfig,
  'storeTelemetryUrl' | 'storeTelemetryToken' | 'storeProjectId'
>): boolean {
  return Boolean(config.storeTelemetryUrl && config.storeTelemetryToken && config.storeProjectId)
}

function toIsoString(val: string | Date): string {
  if (val instanceof Date) return val.toISOString()
  const parsed = Date.parse(val)
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  return new Date().toISOString()
}

function toOptionalIsoString(val: unknown): string | null {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string') {
    const parsed = Date.parse(val)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : val
  }
  return null
}

function toInt(val: unknown, fallback = 0): number {
  const n = Number(val ?? fallback)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

function toNonNegInt(val: unknown, fallback = 0): number {
  return Math.max(0, toInt(val, fallback))
}

function buildTelemetryPayload(event: TelemetryEventInput): TelemetryPayload {
  const payload: TelemetryPayload = {
    idempotencyKey: event.idempotencyKey,
    occurredAt: toIsoString(event.occurredAt),
    eventType: event.eventType,
    revenueFen: toInt(event.revenueFen, 0),
    creditsDelta: toInt(event.creditsDelta, 0),
    inputTokens: toNonNegInt(event.inputTokens, 0),
    cacheReadTokens: toNonNegInt(event.cacheReadTokens, 0),
    outputTokens: toNonNegInt(event.outputTokens, 0),
    billableTokens: toNonNegInt(event.billableTokens, 0),
    turnCount: toNonNegInt(event.turnCount, 0),
    dimensions: event.dimensions ?? {},
  }
  if (event.externalOrderId) payload.externalOrderId = event.externalOrderId
  if (event.customerRef) payload.customerRef = event.customerRef
  if (event.model) payload.model = event.model
  if (event.status) payload.status = event.status
  return payload
}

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

export async function backfillTelemetryOutbox(
  pool: Pool,
  config: Pick<RuntimeConfig, 'container' | 'executionMode'>,
): Promise<{ enqueued: number }> {
  let enqueued = 0
  const baseDimensions = {
    recipe: config.container.id,
    executionMode: config.executionMode,
  }

  const projectsRes = await pool.query(
    `SELECT id, container_id, subject, status, workflow_mode, purged_at, created_at
     FROM projects
     ORDER BY created_at ASC`,
  )
  for (const row of projectsRes.rows) {
    const projectId = String(row.id)
    const created = await enqueueTelemetryEvent(pool, {
      idempotencyKey: `order:created:${projectId}`,
      occurredAt: row.created_at as Date | string,
      eventType: 'order.created',
      externalOrderId: projectId,
      customerRef: String(row.subject),
      revenueFen: 0,
      creditsDelta: 0,
      status: 'open',
      dimensions: {
        recipe: String(row.container_id || config.container.id),
        executionMode: config.executionMode,
        workflowMode: String(row.workflow_mode || 'direct'),
      },
    })
    if (created.inserted) enqueued += 1

    if (row.purged_at) {
      const cancelled = await enqueueTelemetryEvent(pool, {
        idempotencyKey: `order:cancelled:${projectId}`,
        occurredAt: row.purged_at as Date | string,
        eventType: 'order.cancelled',
        externalOrderId: projectId,
        customerRef: String(row.subject),
        revenueFen: 0,
        creditsDelta: 0,
        status: 'cancelled',
        dimensions: baseDimensions,
      })
      if (cancelled.inserted) enqueued += 1
    }
  }

  const deliveriesRes = await pool.query(
    `SELECT pe.id, pe.project_id, pe.created_at, pe.payload, p.subject
     FROM project_events pe
     JOIN projects p ON p.id = pe.project_id
     WHERE pe.payload->>'kind' = 'card'
       AND pe.payload->'card'->>'type' = 'deliverable_bundle'
     ORDER BY pe.seq ASC`,
  )
  for (const row of deliveriesRes.rows) {
    const payload = (row.payload ?? {}) as { card?: { version?: string; revisionNumber?: number; files?: unknown[] } }
    const res = await enqueueTelemetryEvent(pool, {
      idempotencyKey: `deliverable:${String(row.id)}`,
      occurredAt: row.created_at as Date | string,
      eventType: 'order.delivered',
      externalOrderId: String(row.project_id),
      customerRef: String(row.subject),
      revenueFen: 0,
      creditsDelta: 0,
      status: 'delivered',
      dimensions: {
        ...baseDimensions,
        ...(payload.card?.version ? { version: payload.card.version } : {}),
        ...(typeof payload.card?.revisionNumber === 'number'
          ? { revisionNumber: payload.card.revisionNumber }
          : {}),
        ...(Array.isArray(payload.card?.files) ? { fileCount: payload.card.files.length } : {}),
      },
    })
    if (res.inserted) enqueued += 1
  }

  const completedRes = await pool.query(
    `SELECT pe.project_id, pe.card_id, pe.created_at, p.subject
     FROM project_events pe
     JOIN projects p ON p.id = pe.project_id
     WHERE pe.payload->>'kind' = 'card_response'
       AND pe.payload->>'cardType' = 'deliverable_bundle'
       AND pe.payload->>'action' = 'accept'
     ORDER BY pe.seq ASC`,
  )
  for (const row of completedRes.rows) {
    const cardId = String(row.card_id ?? '')
    if (!cardId) continue
    const res = await enqueueTelemetryEvent(pool, {
      idempotencyKey: `order:completed:${String(row.project_id)}:${cardId}`,
      occurredAt: row.created_at as Date | string,
      eventType: 'order.completed',
      externalOrderId: String(row.project_id),
      customerRef: String(row.subject),
      revenueFen: 0,
      creditsDelta: 0,
      status: 'completed',
      dimensions: { ...baseDimensions, cardId },
    })
    if (res.inserted) enqueued += 1
  }

  const topupsRes = await pool.query(
    `SELECT id, subject, out_trade_no, amount_credits, amount_fen, paid_at, created_at
     FROM topup_orders
     WHERE status = 'paid'
     ORDER BY created_at ASC`,
  )
  for (const row of topupsRes.rows) {
    const res = await enqueueTelemetryEvent(pool, {
      idempotencyKey: `topup:${String(row.id)}`,
      occurredAt: (row.paid_at ?? row.created_at) as Date | string,
      eventType: 'topup.paid',
      customerRef: String(row.subject),
      revenueFen: Number(row.amount_fen),
      creditsDelta: Number(row.amount_credits),
      status: 'paid',
      dimensions: {
        ...baseDimensions,
        outTradeNo: String(row.out_trade_no),
        livemode: true,
        isSimulated: false,
      },
    })
    if (res.inserted) enqueued += 1
  }

  const usageRes = await pool.query(
    `SELECT id, project_id, subject, lane, runner, model,
            input_tokens, cache_read_tokens, output_tokens, billable_tokens, turn_count,
            charged_credits, quota_status_after, created_at
     FROM project_usage_reports
     ORDER BY created_at ASC`,
  )
  for (const row of usageRes.rows) {
    const res = await enqueueTelemetryEvent(pool, {
      idempotencyKey: `usage:${String(row.id)}`,
      occurredAt: row.created_at as Date | string,
      eventType: 'usage.reported',
      externalOrderId: String(row.project_id),
      customerRef: String(row.subject),
      model: row.model ? String(row.model) : null,
      revenueFen: 0,
      creditsDelta: Number(row.charged_credits ?? 0),
      inputTokens: Number(row.input_tokens ?? 0),
      cacheReadTokens: Number(row.cache_read_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      billableTokens: Number(row.billable_tokens ?? 0),
      turnCount: Number(row.turn_count ?? 0),
      status: String(row.quota_status_after ?? 'normal'),
      dimensions: {
        ...baseDimensions,
        lane: row.lane ? String(row.lane) : null,
        runner: row.runner ? String(row.runner) : null,
        quotaStatus: String(row.quota_status_after ?? 'normal'),
      },
    })
    if (res.inserted) enqueued += 1
  }

  const ledgerRes = await pool.query(
    `SELECT id, subject, type, amount_credits, project_id, hold_id, idempotency_key, metadata, created_at
     FROM credit_ledger
     WHERE type IN ('settle', 'topup', 'charge', 'subscription', 'grant', 'hold', 'release')
     ORDER BY created_at ASC`,
  )
  for (const row of ledgerRes.rows) {
    const id = String(row.id)
    const ledgerType = String(row.type)
    const ledgerKey = String(row.idempotency_key ?? '')
    const amountCredits = Number(row.amount_credits ?? 0)
    const meta = (row.metadata ?? {}) as Record<string, unknown>
    const simulated = isSimulatedLedgerKey(ledgerKey, meta)
    const livemode = !simulated

    if (ledgerType === 'settle') {
      const res = await enqueueTelemetryEvent(pool, {
        idempotencyKey: `ledger:${id}`,
        occurredAt: row.created_at as Date | string,
        eventType: 'outcome.settled',
        externalOrderId: row.project_id ? String(row.project_id) : null,
        customerRef: String(row.subject),
        revenueFen: 0,
        creditsDelta: amountCredits,
        status: 'settled',
        dimensions: {
          ...baseDimensions,
          holdId: row.hold_id ? String(row.hold_id) : null,
          livemode: true,
          isSimulated: false,
        },
      })
      if (res.inserted) enqueued += 1
    } else if (ledgerType === 'topup') {
      // Epay topups are already emitted via topup_orders (`topup:<orderId>`) — skip to prevent double-counting revenueFen.
      if (ledgerKey.startsWith('epay:')) continue
      if (ledgerKey.startsWith('devsim:')) {
        const res = await enqueueTelemetryEvent(pool, {
          idempotencyKey: `ledger:${id}`,
          occurredAt: row.created_at as Date | string,
          eventType: 'order.paid',
          externalOrderId:
            typeof meta.projectId === 'string'
              ? meta.projectId
              : row.project_id
                ? String(row.project_id)
                : null,
          customerRef: String(row.subject),
          revenueFen: amountCredits,
          creditsDelta: amountCredits,
          status: 'paid',
          dimensions: {
            ...baseDimensions,
            livemode: false,
            isSimulated: true,
            ...(typeof meta.paymentMethod === 'string' ? { paymentMethod: meta.paymentMethod } : {}),
            ...(typeof meta.cardId === 'string' ? { cardId: meta.cardId } : {}),
          },
        })
        if (res.inserted) enqueued += 1
      } else {
        const res = await enqueueTelemetryEvent(pool, {
          idempotencyKey: `ledger:${id}`,
          occurredAt: row.created_at as Date | string,
          eventType: 'topup.paid',
          customerRef: String(row.subject),
          revenueFen: amountCredits,
          creditsDelta: amountCredits,
          status: 'paid',
          dimensions: {
            ...baseDimensions,
            source: simulated ? 'simulated_topup' : 'direct_topup',
            livemode,
            isSimulated: simulated,
          },
        })
        if (res.inserted) enqueued += 1
      }
    } else if (ledgerType === 'charge') {
      // Usage-linked charges are already emitted by `usage:<reportId>` (`usage.reported`).
      if (ledgerKey.startsWith('usage:')) continue
      const res = await enqueueTelemetryEvent(pool, {
        idempotencyKey: `ledger:${id}`,
        occurredAt: row.created_at as Date | string,
        eventType: 'custom',
        externalOrderId: row.project_id ? String(row.project_id) : null,
        customerRef: String(row.subject),
        revenueFen: 0,
        creditsDelta: -amountCredits,
        status: 'charged',
        dimensions: {
          ...baseDimensions,
          ledgerType: 'charge',
          livemode: true,
          isSimulated: false,
        },
      })
      if (res.inserted) enqueued += 1
    } else if (
      ledgerType === 'subscription' ||
      ledgerType === 'grant' ||
      ledgerType === 'hold' ||
      ledgerType === 'release'
    ) {
      const signedDelta =
        ledgerType === 'subscription' || ledgerType === 'hold' ? -amountCredits : amountCredits
      const res = await enqueueTelemetryEvent(pool, {
        idempotencyKey: `ledger:${id}`,
        occurredAt: row.created_at as Date | string,
        eventType: 'custom',
        externalOrderId: row.project_id ? String(row.project_id) : null,
        customerRef: String(row.subject),
        revenueFen: 0,
        creditsDelta: signedDelta,
        status: ledgerType,
        dimensions: {
          ...baseDimensions,
          ledgerType,
          livemode,
          isSimulated: simulated,
          ...(row.hold_id ? { holdId: String(row.hold_id) } : {}),
          ...(typeof meta.planId === 'string' ? { planId: meta.planId } : {}),
        },
      })
      if (res.inserted) enqueued += 1
    }
  }

  return { enqueued }
}

function sanitizeTelemetryError(message: string, secretToken: string | null): string {
  let clean = message
  if (secretToken) {
    clean = clean.split(secretToken).join('[REDACTED]')
  }
  return clean.slice(0, 500)
}

function computeBackoffMs(nextAttemptCount: number): number {
  const exp = Math.min(10, Math.max(0, nextAttemptCount - 1))
  return Math.min(3_600_000, 5_000 * Math.pow(2, exp))
}

export async function flushTelemetryOutbox(
  pool: Pool,
  config: Pick<
    RuntimeConfig,
    | 'storeTelemetryUrl'
    | 'storeTelemetryToken'
    | 'storeProjectId'
    | 'containerAppId'
    | 'container'
    | 'executionMode'
  >,
  options: FlushTelemetryOptions = {},
): Promise<FlushTelemetryResult> {
  if (!isTelemetryConfigured(config)) {
    const remRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE sent_at IS NULL`,
    )
    return {
      ok: false,
      configured: false,
      sent: 0,
      deduplicated: 0,
      remaining: Number(remRes.rows[0]?.cnt ?? 0),
      error: 'telemetry_not_configured',
    }
  }

  if (options.backfill) {
    await backfillTelemetryOutbox(pool, config)
  }

  const batchSize = Math.max(1, Math.min(50, Math.floor(options.batchSize ?? 50)))
  const timeoutMs = Math.max(500, Math.floor(options.timeoutMs ?? 10_000))
  const fetchFn = options.fetchImpl ?? fetch
  const endpoint = `${config.storeTelemetryUrl}/api/agentrouter/v1/projects/${encodeURIComponent(config.storeProjectId!)}/telemetry`

  let totalSent = 0
  let totalDeduplicated = 0

  while (true) {
    const pendingRes = await pool.query(
      `SELECT id, idempotency_key, payload, attempts
       FROM telemetry_outbox
       WHERE sent_at IS NULL
         AND next_attempt_at <= NOW()
       ORDER BY next_attempt_at ASC, id ASC
       LIMIT $1`,
      [batchSize],
    )
    if (pendingRes.rows.length === 0) {
      break
    }

    const rows = pendingRes.rows
    const ids = rows.map((r) => Number(r.id))
    const events = rows.map((r) => r.payload as TelemetryPayload)
    const batchHash = createHash('sha256')
      .update(rows.map((r) => String(r.idempotency_key)).join(','))
      .digest('hex')
      .slice(0, 16)

    let responseStatus: number | undefined
    let errorMessage: string | null = null

    try {
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.storeTelemetryToken}`,
          'AgentRouter-Request-Id': `tel_${batchHash}`,
        },
        body: JSON.stringify({
          appId: config.containerAppId,
          events,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      responseStatus = response.status

      if (response.ok) {
        let parsedBody: { accepted?: unknown; deduplicated?: unknown } | null = null
        try {
          parsedBody = (await response.json()) as { accepted?: unknown; deduplicated?: unknown }
        } catch {
          // 2xx with empty or non-JSON body is still treated as accepted
        }

        await pool.query(
          `UPDATE telemetry_outbox
           SET sent_at = NOW(), last_error = NULL
           WHERE id = ANY($1::bigint[])`,
          [ids],
        )

        const dedupCount =
          parsedBody && typeof parsedBody.deduplicated === 'number'
            ? parsedBody.deduplicated
            : 0
        totalSent += rows.length
        totalDeduplicated += dedupCount
        continue
      }

      let bodySnippet = ''
      try {
        bodySnippet = (await response.text()).trim()
      } catch {
        // ignore body read error
      }
      errorMessage = sanitizeTelemetryError(
        `Store telemetry returned HTTP ${response.status}${bodySnippet ? `: ${bodySnippet}` : ''}`,
        config.storeTelemetryToken,
      )
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err)
      errorMessage = sanitizeTelemetryError(rawMessage, config.storeTelemetryToken)
    }

    // Record failure + exponential backoff per row without crashing runtime
    for (const row of rows) {
      const nextAttempts = Number(row.attempts ?? 0) + 1
      const nextAttemptAt = new Date(Date.now() + computeBackoffMs(nextAttempts)).toISOString()
      await pool.query(
        `UPDATE telemetry_outbox
         SET attempts = $2,
             next_attempt_at = $3::timestamptz,
             last_error = $4
         WHERE id = $1`,
        [Number(row.id), nextAttempts, nextAttemptAt, errorMessage],
      )
    }

    const remAfterFail = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE sent_at IS NULL`,
    )
    return {
      ok: false,
      configured: true,
      sent: totalSent,
      deduplicated: totalDeduplicated,
      remaining: Number(remAfterFail.rows[0]?.cnt ?? 0),
      ...(responseStatus !== undefined ? { status: responseStatus } : {}),
      error: errorMessage ?? 'Telemetry delivery failed',
    }
  }

  const remRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE sent_at IS NULL`,
  )
  return {
    ok: true,
    configured: true,
    sent: totalSent,
    deduplicated: totalDeduplicated,
    remaining: Number(remRes.rows[0]?.cnt ?? 0),
  }
}

export interface IntakeSubmittedTelemetryInput {
  projectId: string
  title: string
  customerSubject: string
  batchId: string
  fileCount: number
  totalBytes: number
  releaseMode: string
  entry: string
  submittedAt?: Date | string
}

const intakeFlushPending = new WeakSet<Pool>()

export async function emitIntakeSubmittedTelemetry(
  pool: Pool,
  config: Pick<
    RuntimeConfig,
    | 'storeTelemetryUrl'
    | 'storeTelemetryToken'
    | 'storeProjectId'
    | 'containerAppId'
    | 'container'
    | 'executionMode'
  >,
  input: IntakeSubmittedTelemetryInput,
  options?: { fetchImpl?: typeof fetch },
): Promise<{ inserted: boolean }> {
  const occurredAtIso = toIsoString(input.submittedAt ?? new Date())
  const idempotencyKey = `intake_submitted:${input.projectId}:${input.batchId}`
  const result = await enqueueTelemetryEvent(pool, {
    idempotencyKey,
    occurredAt: occurredAtIso,
    eventType: 'intake_submitted',
    externalOrderId: input.projectId,
    customerRef: input.customerSubject,
    status: 'submitted',
    dimensions: {
      batchId: input.batchId,
      externalProjectId: input.projectId,
      title: input.title,
      fileCount: toNonNegInt(input.fileCount, 0),
      totalBytes: toNonNegInt(input.totalBytes, 0),
      releaseMode: input.releaseMode,
      entry: input.entry,
      submittedAt: occurredAtIso,
      recipe: config.container.id,
      executionMode: config.executionMode,
    },
  })

  if (result.inserted && isTelemetryConfigured(config) && !intakeFlushPending.has(pool)) {
    intakeFlushPending.add(pool)
    const timer = setTimeout(() => {
      const poolState = pool as Pool & { ending?: boolean; ended?: boolean }
      if (poolState.ending || poolState.ended) {
        intakeFlushPending.delete(pool)
        return
      }
      void flushTelemetryOutbox(pool, config, {
        batchSize: 10,
        timeoutMs: 5_000,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
        .catch(() => {
          // Fire-and-forget: row stays in telemetry_outbox for background retry
        })
        .finally(() => {
          intakeFlushPending.delete(pool)
        })
    }, 50)
    timer.unref?.()
  }

  return result
}

export function startTelemetryWorker(
  pool: Pool,
  config: RuntimeConfig,
): { stop: () => void } {
  if (!isTelemetryConfigured(config) || config.telemetryFlushIntervalMs <= 0) {
    return { stop: () => {} }
  }

  let stopped = false
  let running = false

  const tick = async () => {
    if (stopped || running) return
    running = true
    try {
      await flushTelemetryOutbox(pool, config)
    } catch {
      // Never crash runtime on background telemetry errors
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => {
    void tick()
  }, config.telemetryFlushIntervalMs)
  timer.unref?.()

  return {
    stop: () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
    },
  }
}
