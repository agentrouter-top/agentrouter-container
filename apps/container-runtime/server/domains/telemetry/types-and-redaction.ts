import type { Pool, PoolClient } from 'pg'
import type { ExecutionMode, RuntimeConfig } from '../../config.ts'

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
  claimLeaseMs?: number
  signal?: AbortSignal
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

export type Queryable = Pick<Pool | PoolClient, 'query'>

export type TelemetryStoreConfig = Pick<
  RuntimeConfig,
  | 'storeTelemetryUrl'
  | 'storeTelemetryToken'
  | 'storeProjectId'
  | 'containerAppId'
  | 'container'
  | 'executionMode'
>

export function isTelemetryConfigured(
  config: Pick<RuntimeConfig, 'storeTelemetryUrl' | 'storeTelemetryToken' | 'storeProjectId'>,
): boolean {
  return Boolean(config.storeTelemetryUrl && config.storeTelemetryToken && config.storeProjectId)
}

export function toIsoString(val: string | Date): string {
  if (val instanceof Date) return val.toISOString()
  const parsed = Date.parse(val)
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  return new Date().toISOString()
}

export function toOptionalIsoString(val: unknown): string | null {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string') {
    const parsed = Date.parse(val)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : val
  }
  return null
}

export function toInt(val: unknown, fallback = 0): number {
  const n = Number(val ?? fallback)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

export function toNonNegInt(val: unknown, fallback = 0): number {
  return Math.max(0, toInt(val, fallback))
}

export function buildTelemetryPayload(event: TelemetryEventInput): TelemetryPayload {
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

export function sanitizeTelemetryError(
  message: string,
  secretToken: string | null = null,
): string {
  let clean = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()

  if (secretToken) {
    clean = clean.split(secretToken).join('[REDACTED]')
    const encoded = encodeURIComponent(secretToken)
    if (encoded && encoded !== secretToken) {
      clean = clean.split(encoded).join('[REDACTED]')
    }
  }

  clean = clean
    .replace(/\b(https?:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:art_[A-Za-z0-9_-]{3,}|sk[-_][A-Za-z0-9_-]{3,})\b/g, '[REDACTED]')
    .replace(
      /(["']?\b(?:token|api[_-]?key|secret|authorization|access[_-]?token|refresh[_-]?token|password)\b["']?\s*[:=]\s*["']?)(?!Bearer\b|Basic\b|\[REDACTED\])([^"'\s&;,}]+)/gi,
      '$1[REDACTED]',
    )

  return clean.slice(0, 500)
}

export function computeBackoffMs(nextAttemptCount: number): number {
  const exp = Math.min(10, Math.max(0, nextAttemptCount - 1))
  return Math.min(3_600_000, 5_000 * Math.pow(2, exp))
}
