import type { Pool } from 'pg'
import type { RuntimeConfig } from '../../config.ts'
import { flushTelemetryOutbox } from './outbox-flusher.ts'
import { enqueueTelemetryEvent } from './summary-and-enqueue.ts'
import {
  isTelemetryConfigured,
  toIsoString,
  toNonNegInt,
  type IntakeSubmittedTelemetryInput,
  type TelemetryStoreConfig,
} from './types-and-redaction.ts'

const intakeFlushPending = new WeakSet<Pool>()

export async function emitIntakeSubmittedTelemetry(
  pool: Pool,
  config: TelemetryStoreConfig,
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
  options?: { fetchImpl?: typeof fetch; claimLeaseMs?: number },
): { stop: () => void } {
  if (!isTelemetryConfigured(config) || config.telemetryFlushIntervalMs <= 0) {
    return { stop: () => {} }
  }

  let stopped = false
  let running = false
  let activeAbort: AbortController | null = null

  const tick = async () => {
    if (stopped || running) return
    const poolState = pool as Pool & { ending?: boolean; ended?: boolean }
    if (poolState.ending || poolState.ended) return
    running = true
    const controller = new AbortController()
    activeAbort = controller
    try {
      await flushTelemetryOutbox(pool, config, {
        signal: controller.signal,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options?.claimLeaseMs !== undefined ? { claimLeaseMs: options.claimLeaseMs } : {}),
      })
    } catch {
      // Never crash runtime on background telemetry errors
    } finally {
      if (activeAbort === controller) {
        activeAbort = null
      }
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
      activeAbort?.abort()
    },
  }
}
