import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import type { RuntimeConfig } from './config.ts'
import { HttpError } from './errors.ts'
import type { ContainerStore } from './store.ts'

export const MAX_CALLBACK_ATTEMPTS = 8

export interface VerifyWebhookSignatureInput {
  rawBody: string
  timestamp: string | undefined
  eventId: string | undefined
  signature: string | undefined
  secret: string | null | undefined
  replayWindowSeconds: number
  nowSeconds?: number
}

export function verifyWebhookSignature(input: VerifyWebhookSignatureInput): {
  eventId: string
  timestamp: number
} {
  const secret = input.secret?.trim()
  if (!secret) {
    throw new HttpError(
      503,
      'signal_intake_not_configured',
      'SIGNAL_WEBHOOK_SECRET is not configured on this runtime',
    )
  }

  const eventId = input.eventId?.trim()
  const timestampRaw = input.timestamp?.trim()
  const signatureRaw = input.signature?.trim()

  if (!eventId || !timestampRaw || !signatureRaw) {
    throw new HttpError(
      401,
      'missing_signature_headers',
      'Missing required webhook signature headers (X-AgentRouter-Event-Id, X-AgentRouter-Timestamp, X-AgentRouter-Signature)',
    )
  }

  if (!/^\d+$/.test(timestampRaw)) {
    throw new HttpError(401, 'invalid_timestamp', 'Invalid X-AgentRouter-Timestamp header')
  }
  const timestamp = Number(timestampRaw)
  if (!Number.isSafeInteger(timestamp)) {
    throw new HttpError(401, 'invalid_timestamp', 'Invalid X-AgentRouter-Timestamp header')
  }

  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (Math.abs(nowSeconds - timestamp) > input.replayWindowSeconds) {
    throw new HttpError(
      401,
      'expired_timestamp',
      'X-AgentRouter-Timestamp is outside the allowed replay window',
    )
  }

  const sigMatch = signatureRaw.match(/^sha256=([0-9a-f]{64})$/)
  if (!sigMatch) {
    throw new HttpError(
      401,
      'invalid_signature_format',
      'X-AgentRouter-Signature must match sha256=<64-hex-chars>',
    )
  }

  const expectedDigest = createHmac('sha256', secret)
    .update(`${timestampRaw}.${eventId}.${input.rawBody}`)
    .digest()
  const providedDigest = Buffer.from(sigMatch[1]!, 'hex')

  if (
    providedDigest.length !== expectedDigest.length ||
    !timingSafeEqual(providedDigest, expectedDigest)
  ) {
    throw new HttpError(
      401,
      'invalid_signature',
      'Webhook HMAC-SHA256 signature verification failed',
    )
  }

  return { eventId, timestamp }
}

export function signWebhookPayload(input: {
  bodyJson: string
  timestamp: number | string
  eventId: string
  secret: string
}): string {
  const digest = createHmac('sha256', input.secret)
    .update(`${String(input.timestamp)}.${input.eventId}.${input.bodyJson}`)
    .digest('hex')
  return `sha256=${digest}`
}

export function redactSecrets(
  text: string,
  secrets: ReadonlyArray<string | null | undefined> = [],
): string {
  let clean = text
  for (const raw of secrets) {
    const token = raw?.trim()
    if (token && token.length >= 4) {
      clean = clean.split(token).join('[REDACTED]')
    }
  }
  clean = clean.replace(/https?:\/\/[^\s'")>\]]+/gi, '[REDACTED_URL]')
  clean = clean.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
  clean = clean.replace(/whsec_[A-Za-z0-9_-]{6,}/g, 'whsec_[REDACTED]')
  return clean.slice(0, 500)
}

function collectUrlRedactions(rawUrl: string | null | undefined): string[] {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return []
  const parts: string[] = [trimmed]
  try {
    const parsed = new URL(trimmed)
    if (parsed.origin && parsed.origin !== 'null') parts.push(parsed.origin)
    if (parsed.host) parts.push(parsed.host)
    if (parsed.hostname) parts.push(parsed.hostname)
    if (parsed.pathname && parsed.pathname !== '/') parts.push(parsed.pathname)
    if (parsed.search && parsed.search.length > 1) parts.push(parsed.search)
    for (const [, v] of parsed.searchParams.entries()) {
      if (v && v.length >= 4) parts.push(v)
    }
  } catch {
    // ignore malformed URL
  }
  return parts
}

function computeCallbackBackoffMs(nextAttemptCount: number): number {
  const exp = Math.min(10, Math.max(0, nextAttemptCount - 1))
  return Math.min(3_600_000, 5_000 * Math.pow(2, exp))
}

function isNonRetryableHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429 && status !== 408
}

export interface FlushApprovalCallbacksOptions {
  batchSize?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface FlushApprovalCallbacksResult {
  processed: number
  sent: number
  failed: number
  abandoned: number
  retried: number
}

export async function flushApprovalCallbacks(
  pool: Pool,
  config: Pick<
    RuntimeConfig,
    'approvalCallback' | 'signalIntake' | 'bridgeToken' | 'adminToken'
  >,
  store: ContainerStore,
  options: FlushApprovalCallbacksOptions = {},
): Promise<FlushApprovalCallbacksResult> {
  const batchSize = Math.max(1, Math.min(50, Math.floor(options.batchSize ?? 20)))
  const timeoutMs = Math.max(500, Math.floor(options.timeoutMs ?? config.approvalCallback.timeoutMs))
  const fetchFn = options.fetchImpl ?? fetch
  const secretsToRedact = [
    config.approvalCallback.secret,
    config.approvalCallback.storeOperatorToken,
    config.signalIntake.webhookSecret,
    config.bridgeToken,
    config.adminToken,
    ...collectUrlRedactions(config.approvalCallback.url),
  ]

  const pendingRes = await pool.query(
    `SELECT *
     FROM approval_callbacks
     WHERE status = 'pending'
       AND next_attempt_at <= NOW()
     ORDER BY next_attempt_at ASC, created_at ASC
     LIMIT $1`,
    [batchSize],
  )

  let processed = 0
  let sent = 0
  let failed = 0
  let abandoned = 0
  let retried = 0

  for (const row of pendingRes.rows) {
    processed += 1
    const callbackId = String(row.id)
    const projectId = String(row.project_id)
    const cardId = String(row.card_id)
    const caseId = row.case_id ? String(row.case_id) : null
    const callbackMode = String(row.callback_mode)
    const targetUrl = (row.callback_url ? String(row.callback_url) : null) ?? config.approvalCallback.url
    const requestId = String(row.request_id)
    const currentAttempts = Number(row.attempts ?? 0)
    const nextAttempts = currentAttempts + 1
    const rawPayload = (row.payload ?? {}) as Record<string, unknown>

    const rowSecretsToRedact =
      row.callback_url && String(row.callback_url) !== config.approvalCallback.url
        ? [...secretsToRedact, ...collectUrlRedactions(String(row.callback_url))]
        : secretsToRedact

    if (callbackMode === 'none' || !targetUrl) {
      await pool.query(
        `UPDATE approval_callbacks SET status = 'skipped', updated_at = NOW() WHERE id = $1`,
        [callbackId],
      )
      continue
    }

    let requestBodyJson: string
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'AgentRouter-Request-Id': requestId,
    }

    if (callbackMode === 'webhook') {
      const secret = config.approvalCallback.secret?.trim()
      if (!secret) {
        const msg = 'APPROVAL_CALLBACK_SECRET is not configured for webhook callback mode'
        await store.markApprovalCallbackTerminalFailure({
          callbackId,
          projectId,
          cardId,
          caseId,
          status: 'failed',
          attempts: nextAttempts,
          httpStatus: null,
          lastError: msg,
          requestId,
        })
        failed += 1
        continue
      }
      requestBodyJson = JSON.stringify(rawPayload)
      const timestamp = Math.floor(Date.now() / 1000)
      headers['X-AgentRouter-Event-Id'] = callbackId
      headers['X-AgentRouter-Timestamp'] = String(timestamp)
      headers['X-AgentRouter-Signature'] = signWebhookPayload({
        bodyJson: requestBodyJson,
        timestamp,
        eventId: callbackId,
        secret,
      })
    } else if (callbackMode === 'store_operator') {
      const token = config.approvalCallback.storeOperatorToken?.trim()
      if (!token) {
        const msg = 'STORE_OPERATOR_API_TOKEN is not configured for store_operator callback mode'
        await store.markApprovalCallbackTerminalFailure({
          callbackId,
          projectId,
          cardId,
          caseId,
          status: 'failed',
          attempts: nextAttempts,
          httpStatus: null,
          lastError: msg,
          requestId,
        })
        failed += 1
        continue
      }

      const operationId =
        typeof rawPayload.operationId === 'string' && rawPayload.operationId.trim()
          ? rawPayload.operationId.trim()
          : null
      const hasChannelId =
        rawPayload.channelId !== null &&
        rawPayload.channelId !== undefined &&
        rawPayload.channelId !== ''
      const hasExpectedStatus =
        rawPayload.expectedStatus !== null &&
        rawPayload.expectedStatus !== undefined &&
        rawPayload.expectedStatus !== ''
      const hasStatus =
        rawPayload.status !== null &&
        rawPayload.status !== undefined &&
        rawPayload.status !== ''
      const channelId = hasChannelId ? Number(rawPayload.channelId) : NaN
      const expectedStatus = hasExpectedStatus ? Number(rawPayload.expectedStatus) : NaN
      const status = hasStatus ? Number(rawPayload.status) : NaN

      if (
        !operationId ||
        !Number.isInteger(channelId) ||
        channelId <= 0 ||
        !Number.isInteger(expectedStatus) ||
        (status !== 1 && status !== 2)
      ) {
        const msg =
          'Invalid store_operator callback payload: requires operationId, positive integer channelId, integer expectedStatus, and status (1 or 2)'
        await store.markApprovalCallbackTerminalFailure({
          callbackId,
          projectId,
          cardId,
          caseId,
          status: 'failed',
          attempts: nextAttempts,
          httpStatus: null,
          lastError: msg,
          requestId,
        })
        failed += 1
        continue
      }

      requestBodyJson = JSON.stringify({
        operationId,
        channelId,
        expectedStatus,
        status,
      })
      headers.Authorization = `Bearer ${token}`
    } else {
      await store.markApprovalCallbackTerminalFailure({
        callbackId,
        projectId,
        cardId,
        caseId,
        status: 'failed',
        attempts: nextAttempts,
        httpStatus: null,
        lastError: `Unsupported callback mode: ${callbackMode}`,
        requestId,
      })
      failed += 1
      continue
    }

    let responseStatus: number | null = null
    let errorMessage: string | null = null
    let nonRetryable = false

    try {
      const response = await fetchFn(targetUrl, {
        method: 'POST',
        headers,
        body: requestBodyJson,
        signal: AbortSignal.timeout(timeoutMs),
      })
      responseStatus = response.status

      if (response.ok) {
        await store.markApprovalCallbackSucceeded({
          callbackId,
          projectId,
          cardId,
          caseId,
          attempts: nextAttempts,
          httpStatus: response.status,
          requestId,
        })
        sent += 1
        continue
      }

      let bodySnippet = ''
      try {
        bodySnippet = (await response.text()).trim()
      } catch {
        // ignore body read error
      }
      errorMessage = redactSecrets(
        `Approval callback returned HTTP ${response.status}${bodySnippet ? `: ${bodySnippet}` : ''}`,
        rowSecretsToRedact,
      )
      nonRetryable = isNonRetryableHttpStatus(response.status)
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err)
      errorMessage = redactSecrets(rawMessage, rowSecretsToRedact)
    }

    if (nonRetryable) {
      await store.markApprovalCallbackTerminalFailure({
        callbackId,
        projectId,
        cardId,
        caseId,
        status: 'failed',
        attempts: nextAttempts,
        httpStatus: responseStatus,
        lastError: errorMessage ?? 'Approval callback failed (non-retryable)',
        requestId,
      })
      failed += 1
    } else if (nextAttempts >= MAX_CALLBACK_ATTEMPTS) {
      await store.markApprovalCallbackTerminalFailure({
        callbackId,
        projectId,
        cardId,
        caseId,
        status: 'abandoned',
        attempts: nextAttempts,
        httpStatus: responseStatus,
        lastError: errorMessage ?? 'Approval callback abandoned after max retry attempts',
        requestId,
      })
      abandoned += 1
    } else {
      const nextAttemptAt = new Date(
        Date.now() + computeCallbackBackoffMs(nextAttempts),
      ).toISOString()
      await pool.query(
        `UPDATE approval_callbacks
         SET attempts = $2,
             next_attempt_at = $3::timestamptz,
             http_status = $4,
             last_error = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [callbackId, nextAttempts, nextAttemptAt, responseStatus, errorMessage],
      )
      retried += 1
    }
  }

  return { processed, sent, failed, abandoned, retried }
}

export interface ApprovalCallbackWorkerHandle {
  stop: () => void
  nudge: () => void
  flush: () => Promise<FlushApprovalCallbacksResult>
}

export function startApprovalCallbackWorker(
  pool: Pool,
  config: RuntimeConfig,
  store: ContainerStore,
): ApprovalCallbackWorkerHandle {
  if (config.approvalCallback.mode === 'none' || !config.approvalCallback.url) {
    return {
      stop: () => {},
      nudge: () => {},
      flush: async () => ({ processed: 0, sent: 0, failed: 0, abandoned: 0, retried: 0 }),
    }
  }

  let stopped = false
  let running = false
  let rerunRequested = false

  const tick = async (): Promise<FlushApprovalCallbacksResult> => {
    if (stopped) {
      return { processed: 0, sent: 0, failed: 0, abandoned: 0, retried: 0 }
    }
    if (running) {
      rerunRequested = true
      return { processed: 0, sent: 0, failed: 0, abandoned: 0, retried: 0 }
    }
    running = true
    let lastResult: FlushApprovalCallbacksResult = {
      processed: 0,
      sent: 0,
      failed: 0,
      abandoned: 0,
      retried: 0,
    }
    try {
      do {
        rerunRequested = false
        lastResult = await flushApprovalCallbacks(pool, config, store)
      } while (!stopped && rerunRequested)
    } catch {
      // Never crash runtime on background callback errors
    } finally {
      running = false
    }
    return lastResult
  }

  const onEnqueued = () => {
    if (!stopped) {
      void tick()
    }
  }
  store.eventsBus.on('approval_callback_enqueued', onEnqueued)

  const timer = setInterval(() => {
    void tick()
  }, config.approvalCallback.pollIntervalMs)
  timer.unref?.()

  return {
    stop: () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      store.eventsBus.off('approval_callback_enqueued', onEnqueued)
    },
    nudge: onEnqueued,
    flush: tick,
  }
}
