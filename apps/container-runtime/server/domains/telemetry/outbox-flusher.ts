import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { backfillTelemetryOutbox } from './backfill.ts'
import {
  computeBackoffMs,
  isTelemetryConfigured,
  sanitizeTelemetryError,
  type FlushTelemetryOptions,
  type FlushTelemetryResult,
  type TelemetryPayload,
  type TelemetryStoreConfig,
} from './types-and-redaction.ts'

export interface ClaimedTelemetryRow {
  id: number
  idempotencyKey: string
  payload: TelemetryPayload
  attempts: number
}

function isPoolClosed(pool: Pool): boolean {
  const poolState = pool as Pool & { ending?: boolean; ended?: boolean }
  return Boolean(poolState.ending || poolState.ended)
}

async function countPendingOutbox(pool: Pool): Promise<number> {
  const remRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM telemetry_outbox WHERE sent_at IS NULL`,
  )
  return Number(remRes.rows[0]?.cnt ?? 0)
}

async function safeCountPendingOutbox(pool: Pool): Promise<number> {
  if (isPoolClosed(pool)) return 0
  try {
    return await countPendingOutbox(pool)
  } catch {
    return 0
  }
}

export async function claimDueTelemetryBatch(
  pool: Pool,
  batchSize: number,
  claimLeaseMs: number,
): Promise<ClaimedTelemetryRow[]> {
  const safeBatchSize = Math.max(1, Math.min(50, Math.floor(batchSize)))
  const safeLeaseMs = Math.max(25, Math.min(3_600_000, Math.floor(claimLeaseMs)))
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const claimed = await client.query<{
      id: string | number
      idempotency_key: string
      payload: TelemetryPayload
      attempts: number
      prev_next_attempt_at: Date | string
    }>(
      `WITH due AS (
         SELECT id, next_attempt_at AS prev_next_attempt_at
         FROM telemetry_outbox
         WHERE sent_at IS NULL
           AND next_attempt_at <= NOW()
         ORDER BY next_attempt_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE telemetry_outbox o
       SET next_attempt_at = NOW() + ($2::bigint * interval '1 millisecond')
       FROM due
       WHERE o.id = due.id
       RETURNING o.id, o.idempotency_key, o.payload, o.attempts, due.prev_next_attempt_at`,
      [safeBatchSize, safeLeaseMs],
    )
    await client.query('COMMIT')
    return claimed.rows
      .sort((a, b) => {
        const ta = new Date(a.prev_next_attempt_at).getTime()
        const tb = new Date(b.prev_next_attempt_at).getTime()
        if (ta !== tb) return ta - tb
        return Number(a.id) - Number(b.id)
      })
      .map((row) => ({
        id: Number(row.id),
        idempotencyKey: String(row.idempotency_key),
        payload: row.payload,
        attempts: Number(row.attempts ?? 0),
      }))
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore rollback error
    }
    throw err
  } finally {
    client.release()
  }
}

export async function markTelemetryBatchSent(pool: Pool, ids: number[]): Promise<void> {
  if (ids.length === 0) return
  await pool.query(
    `UPDATE telemetry_outbox
     SET sent_at = NOW(), last_error = NULL
     WHERE id = ANY($1::bigint[])
       AND sent_at IS NULL`,
    [ids],
  )
}

export async function markTelemetryBatchFailed(
  pool: Pool,
  rows: ClaimedTelemetryRow[],
  errorMessage: string,
): Promise<void> {
  if (rows.length === 0) return
  const ids = rows.map((row) => row.id)
  const nextAttempts = rows.map((row) => row.attempts + 1)
  const backoffMs = nextAttempts.map((count) => computeBackoffMs(count))
  await pool.query(
    `UPDATE telemetry_outbox o
     SET attempts = v.attempts,
         next_attempt_at = NOW() + (v.backoff_ms * interval '1 millisecond'),
         last_error = $4
     FROM UNNEST($1::bigint[], $2::int[], $3::bigint[]) AS v(id, attempts, backoff_ms)
     WHERE o.id = v.id
       AND o.sent_at IS NULL`,
    [ids, nextAttempts, backoffMs, errorMessage],
  )
}

async function releaseTelemetryBatchClaim(pool: Pool, ids: number[]): Promise<void> {
  if (ids.length === 0 || isPoolClosed(pool)) return
  try {
    await pool.query(
      `UPDATE telemetry_outbox
       SET next_attempt_at = NOW()
       WHERE id = ANY($1::bigint[])
         AND sent_at IS NULL`,
      [ids],
    )
  } catch {
    // Best-effort lease release during shutdown; lease still expires automatically.
  }
}

export async function flushTelemetryOutbox(
  pool: Pool,
  config: TelemetryStoreConfig,
  options: FlushTelemetryOptions = {},
): Promise<FlushTelemetryResult> {
  if (!isTelemetryConfigured(config)) {
    return {
      ok: false,
      configured: false,
      sent: 0,
      deduplicated: 0,
      remaining: await countPendingOutbox(pool),
      error: 'telemetry_not_configured',
    }
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      configured: true,
      sent: 0,
      deduplicated: 0,
      remaining: await safeCountPendingOutbox(pool),
      error: 'Telemetry flush aborted',
    }
  }

  if (options.backfill) {
    await backfillTelemetryOutbox(pool, config)
  }

  const batchSize = Math.max(1, Math.min(50, Math.floor(options.batchSize ?? 50)))
  const timeoutMs = Math.max(500, Math.floor(options.timeoutMs ?? 10_000))
  const claimLeaseMs =
    options.claimLeaseMs !== undefined
      ? Math.max(25, Math.min(3_600_000, Math.floor(options.claimLeaseMs)))
      : Math.max(timeoutMs + 10_000, 30_000)
  const fetchFn = options.fetchImpl ?? fetch
  const endpoint = `${config.storeTelemetryUrl}/api/agentrouter/v1/projects/${encodeURIComponent(config.storeProjectId!)}/telemetry`

  let totalSent = 0
  let totalDeduplicated = 0

  while (!options.signal?.aborted) {
    const rows = await claimDueTelemetryBatch(pool, batchSize, claimLeaseMs)
    if (rows.length === 0) {
      break
    }

    const ids = rows.map((r) => r.id)
    const events = rows.map((r) => r.payload)
    const batchHash = createHash('sha256')
      .update(rows.map((r) => r.idempotencyKey).join(','))
      .digest('hex')
      .slice(0, 16)

    let responseStatus: number | undefined
    let errorMessage: string | null = null

    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const requestSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal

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
        signal: requestSignal,
      })
      responseStatus = response.status

      if (response.ok) {
        let parsedBody: { accepted?: unknown; deduplicated?: unknown } | null = null
        try {
          parsedBody = (await response.json()) as { accepted?: unknown; deduplicated?: unknown }
        } catch {
          // 2xx with empty or non-JSON body is still treated as accepted
        }

        await markTelemetryBatchSent(pool, ids)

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
      if (options.signal?.aborted) {
        await releaseTelemetryBatchClaim(pool, ids)
        return {
          ok: false,
          configured: true,
          sent: totalSent,
          deduplicated: totalDeduplicated,
          remaining: await safeCountPendingOutbox(pool),
          error: 'Telemetry flush aborted',
        }
      }
      const rawMessage = err instanceof Error ? err.message : String(err)
      errorMessage = sanitizeTelemetryError(rawMessage, config.storeTelemetryToken)
    }

    const finalError = errorMessage ?? 'Telemetry delivery failed'
    await markTelemetryBatchFailed(pool, rows, finalError)

    return {
      ok: false,
      configured: true,
      sent: totalSent,
      deduplicated: totalDeduplicated,
      remaining: await countPendingOutbox(pool),
      ...(responseStatus !== undefined ? { status: responseStatus } : {}),
      error: finalError,
    }
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      configured: true,
      sent: totalSent,
      deduplicated: totalDeduplicated,
      remaining: await safeCountPendingOutbox(pool),
      error: 'Telemetry flush aborted',
    }
  }

  return {
    ok: true,
    configured: true,
    sent: totalSent,
    deduplicated: totalDeduplicated,
    remaining: await countPendingOutbox(pool),
  }
}
