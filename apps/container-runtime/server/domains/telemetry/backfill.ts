import type { Pool } from 'pg'
import { isSimulatedLedgerKey } from '../../access-gate.ts'
import type { RuntimeConfig } from '../../config.ts'
import { enqueueTelemetryEvent } from './summary-and-enqueue.ts'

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
     WHERE kind = 'space'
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
    const payload = (row.payload ?? {}) as {
      card?: { version?: string; revisionNumber?: number; files?: unknown[] }
    }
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
            ...(typeof meta.paymentMethod === 'string'
              ? { paymentMethod: meta.paymentMethod }
              : {}),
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
