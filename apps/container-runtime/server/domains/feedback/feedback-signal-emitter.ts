// Non-blocking Signal Bus (#17) emitter for newly persisted platform feedback & 1-5 ratings.
//
// Guarantees:
//   - Strictly fire-and-forget on the HTTP write path (never blocks or fails HTTP 201).
//   - Hard 5,000ms AbortController timeout (`.unref()` so shutdown is never delayed).
//   - Optional HMAC-SHA256 signature (`X-AgentRouter-Signature: sha256=<hex>`).
//   - Zero secret/credential logging (never logs secret or webhook query/userinfo).
import { createHmac } from 'node:crypto'
import type { FeedbackRecord } from './feedback-repo.ts'

export type FeedbackSignalPriority = 'immediate' | 'digest'

export interface FeedbackCreatedSignalPayload {
  eventType: 'platform.feedback.created'
  priority: FeedbackSignalPriority
  feedback: FeedbackRecord
}

export interface FeedbackSignalDispatchOptions {
  webhookUrl?: string | null
  secret?: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  logger?: (message: string) => void
}

export interface FeedbackSignalDispatchResult {
  dispatched: boolean
  ok: boolean
  status?: number
  priority: FeedbackSignalPriority
  reason?: string
}

export const DEFAULT_FEEDBACK_SIGNAL_TIMEOUT_MS = 5_000

export function computeFeedbackSignalPriority(
  feedback: Pick<FeedbackRecord, 'rating' | 'severity'>,
): FeedbackSignalPriority {
  if (
    (feedback.rating !== null && feedback.rating <= 3) ||
    feedback.severity === 'blocker' ||
    feedback.severity === 'high'
  ) {
    return 'immediate'
  }
  return 'digest'
}

export function buildFeedbackCreatedSignalPayload(
  feedback: FeedbackRecord,
): FeedbackCreatedSignalPayload {
  return {
    eventType: 'platform.feedback.created',
    priority: computeFeedbackSignalPriority(feedback),
    feedback,
  }
}

export function signFeedbackSignalPayload(rawBody: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  return `sha256=${digest}`
}

function safeLoggableEndpoint(parsedUrl: URL): string {
  return `${parsedUrl.origin}${parsedUrl.pathname}`
}

export async function dispatchFeedbackCreatedSignal(
  feedback: FeedbackRecord,
  options: FeedbackSignalDispatchOptions = {},
): Promise<FeedbackSignalDispatchResult> {
  const env = options.env ?? process.env
  const rawUrl = (options.webhookUrl ?? env.FEEDBACK_SIGNAL_WEBHOOK_URL ?? '').trim()
  const priority = computeFeedbackSignalPriority(feedback)

  if (!rawUrl) {
    return { dispatched: false, ok: true, priority, reason: 'unconfigured' }
  }

  const logWarn = options.logger ?? ((msg: string) => console.warn(msg))

  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Unsupported protocol: ${parsedUrl.protocol}`)
    }
  } catch {
    logWarn(`[feedback-signal] skipped invalid webhook URL for feedback=${feedback.id}`)
    return { dispatched: false, ok: false, priority, reason: 'invalid_url' }
  }

  const payload = buildFeedbackCreatedSignalPayload(feedback)
  const rawBody = JSON.stringify(payload)
  const secret = (options.secret ?? env.FEEDBACK_SIGNAL_SECRET ?? '').trim()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-AgentRouter-Event-Type': payload.eventType,
    'X-AgentRouter-Event-Id': feedback.id,
  }
  if (secret) {
    headers['X-AgentRouter-Signature'] = signFeedbackSignalPayload(rawBody, secret)
  }

  const timeoutMs = Math.max(50, Math.floor(options.timeoutMs ?? DEFAULT_FEEDBACK_SIGNAL_TIMEOUT_MS))
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()

  try {
    const res = await fetchImpl(parsedUrl.toString(), {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
    })
    if (!res.ok) {
      logWarn(
        `[feedback-signal] webhook returned HTTP ${res.status} for feedback=${feedback.id} endpoint=${safeLoggableEndpoint(parsedUrl)}`,
      )
      return { dispatched: true, ok: false, status: res.status, priority, reason: `http_${res.status}` }
    }
    return { dispatched: true, ok: true, status: res.status, priority }
  } catch (err) {
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') || controller.signal.aborted
    const reason = isAbort ? 'timeout' : 'network_error'
    const errTag = err instanceof Error ? err.name : 'Error'
    logWarn(
      `[feedback-signal] delivery failed (${reason}/${errTag}) for feedback=${feedback.id} endpoint=${safeLoggableEndpoint(parsedUrl)}`,
    )
    return { dispatched: true, ok: false, priority, reason }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fire-and-forget wrapper invoked after a new non-deduplicated feedback or rating persists.
 * Never throws or blocks the caller's HTTP response.
 */
export function emitFeedbackCreatedSignalFireAndForget(
  feedback: FeedbackRecord,
  options: FeedbackSignalDispatchOptions = {},
): void {
  const env = options.env ?? process.env
  const rawUrl = (options.webhookUrl ?? env.FEEDBACK_SIGNAL_WEBHOOK_URL ?? '').trim()
  if (!rawUrl) return

  void dispatchFeedbackCreatedSignal(feedback, options).catch(() => {
    // Already safely logged inside dispatchFeedbackCreatedSignal; never reject unhandled.
  })
}
