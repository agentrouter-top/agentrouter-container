// Reusable SSE idle-timeout watchdog + Last-Event-ID reconnect for `signal-wait --source sse`.
// Server emits SSE keepalive comments every ~15-30s; dead TCP sockets after pod rollouts trigger
// the 90s idle read watchdog and auto-reconnect cleanly from `Last-Event-ID`.
import { ABP_PROTOCOL_VERSION, PlatformSignalSchema as ProtocolPlatformSignalSchema, type PlatformSignal as ProtocolPlatformSignal } from '@agentrouter-top/container-protocol'
import { readWaitCursor, writeWaitCursorAtomic } from './sidecar/spool.ts'
import { DEFAULT_WAIT_COALESCE_MS, meetsMinSeverity, shouldSkipPlatformAgentReplyTopic, type SignalWaitConfig, type SignalWaitResult } from './sidecar/types.ts'
import { collectRuntimeSecrets, scrubPlatformSignal, type PlatformSignal } from './tools-signals.ts'
import { sleep } from './watch/state.ts'

export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 90_000
export const DEFAULT_SSE_RECONNECT_DELAY_MS = 300
export const MAX_SSE_RECONNECT_DELAY_MS = 5_000

export class SseIdleTimeoutError extends Error {
  readonly idleTimeoutMs: number
  constructor(idleTimeoutMs: number) {
    super(`SSE stream idle timeout after ${idleTimeoutMs}ms without data or keepalive`)
    this.name = 'SseIdleTimeoutError'
    this.idleTimeoutMs = idleTimeoutMs
  }
}

export interface StreamSignalsSseWatchdogOptions {
  baseUrl: string; token: string; agentId: string; afterSeq: number; lastEventId?: string
  topics?: string[]; idleTimeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch
  onSignal: (signal: ProtocolPlatformSignal) => void | Promise<void>
  onServerRestarting?: (info: { reason: string; retryMs: number }) => void | Promise<void>
  onActivity?: (info: { bytes: number; lastEventId: string }) => void
  onIdleTimeout?: (info: { idleTimeoutMs: number; lastEventId: string }) => void
}

export async function streamSignalsSseWithWatchdog(
  options: StreamSignalsSseWatchdogOptions,
): Promise<{ lastEventId: string; receivedBytes: number }> {
  const afterSeq = Math.max(0, Math.floor(options.afterSeq))
  let lastEventId = String(options.lastEventId ?? afterSeq)
  const idleTimeoutMs = Math.max(20, Math.floor(options.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS))
  const params = new URLSearchParams({ afterSeq: String(afterSeq), cursor: String(afterSeq) })
  if (options.topics?.length) params.set('topics', options.topics.join(','))
  const url = `${options.baseUrl.replace(/\/+$/, '')}/api/bridge/v1/signals/stream?${params.toString()}`

  const attemptController = new AbortController()
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let idleTimedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const clearIdle = () => { if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null } }
  const resetIdle = () => {
    clearIdle()
    idleTimer = setTimeout(() => {
      idleTimedOut = true
      const err = new SseIdleTimeoutError(idleTimeoutMs)
      options.onIdleTimeout?.({ idleTimeoutMs, lastEventId })
      attemptController.abort(err)
      void activeReader?.cancel(err).catch(() => {})
    }, idleTimeoutMs)
  }

  const onParentAbort = () => attemptController.abort(options.signal?.reason)
  if (options.signal) {
    if (options.signal.aborted) attemptController.abort(options.signal.reason)
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }

  let receivedBytes = 0
  try {
    resetIdle()
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${options.token}`, 'X-Agent-Id': options.agentId,
        'X-ABP-Version': ABP_PROTOCOL_VERSION, Accept: 'text/event-stream', 'Last-Event-ID': lastEventId,
      },
      signal: attemptController.signal,
    })
    resetIdle()
    if (!response.ok) throw new Error(`SSE stream HTTP ${response.status}`)
    if (!response.body) return { lastEventId, receivedBytes }

    activeReader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''; let eventName = 'message'; let dataLines: string[] = []
    const flushFrame = async () => {
      if (dataLines.length === 0) { eventName = 'message'; return }
      const rawData = dataLines.join('\n'); const currentEvent = eventName
      eventName = 'message'; dataLines = []
      if (currentEvent === 'platform_signal' || currentEvent === 'message') {
        const parsed = ProtocolPlatformSignalSchema.parse(JSON.parse(rawData))
        if (parsed.seq > Number(lastEventId || 0)) lastEventId = String(parsed.seq)
        await options.onSignal(parsed)
      } else if (currentEvent === 'server_restarting' && options.onServerRestarting) {
        let reason = 'restarting'; let retryMs = DEFAULT_SSE_RECONNECT_DELAY_MS
        try {
          const p = JSON.parse(rawData) as { reason?: unknown; retryMs?: unknown }
          if (typeof p.reason === 'string' && p.reason.trim()) reason = p.reason.trim()
          if (typeof p.retryMs === 'number' && Number.isFinite(p.retryMs) && p.retryMs > 0) retryMs = Math.floor(p.retryMs)
        } catch { /* safe defaults */ }
        await options.onServerRestarting({ reason, retryMs })
      }
    }

    while (!attemptController.signal.aborted) {
      const { done, value } = await activeReader.read()
      if (idleTimedOut) throw new SseIdleTimeoutError(idleTimeoutMs)
      if (done) break
      resetIdle()
      if (value && value.byteLength > 0) {
        receivedBytes += value.byteLength
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line === '') await flushFrame()
          else if (line.startsWith(':')) { /* keepalive comment */ }
          else if (line.startsWith('id:')) { const v = line.slice(3).trim(); if (v) lastEventId = v }
          else if (line.startsWith('event:')) eventName = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
        options.onActivity?.({ bytes: value.byteLength, lastEventId })
      }
    }
    if (!attemptController.signal.aborted) await flushFrame()
    return { lastEventId, receivedBytes }
  } catch (err) {
    if (idleTimedOut) throw new SseIdleTimeoutError(idleTimeoutMs)
    throw err
  } finally {
    clearIdle()
    options.signal?.removeEventListener('abort', onParentAbort)
    try { activeReader?.releaseLock() } catch { /* ignore */ }
  }
}

export interface WaitForSignalsSseWatchdogOptions {
  signal?: AbortSignal; fetchImpl?: typeof fetch; idleTimeoutMs?: number
  reconnectDelayMs?: number; maxReconnectDelayMs?: number
  onIdleTimeout?: (info: { idleTimeoutMs: number; lastEventId: string; attempt: number }) => void
  onReconnect?: (info: { attempt: number; delayMs: number; lastEventId: string; reason: string }) => void
}

export async function waitForSignalsSseWithWatchdog(
  config: SignalWaitConfig,
  options: WaitForSignalsSseWatchdogOptions = {},
): Promise<SignalWaitResult> {
  if (!config.url || !config.token) throw new Error('signal-wait in sse mode requires AR_BRIDGE_URL (--url) and AR_BRIDGE_TOKEN (--token).')
  const saved = await readWaitCursor(config.spoolDir, config.consumerId)
  const startSeq = config.afterSeq !== undefined ? Math.max(saved.lastSeq, config.afterSeq) : saved.lastSeq
  const secrets = collectRuntimeSecrets([config.token])
  const topicSet = config.topics?.length ? new Set(config.topics.map((t) => t.trim()).filter(Boolean)) : null
  const coalesceMs = Math.max(0, config.coalesceMs ?? DEFAULT_WAIT_COALESCE_MS)
  const baseReconnectMs = Math.max(10, options.reconnectDelayMs ?? DEFAULT_SSE_RECONNECT_DELAY_MS)
  const maxReconnectMs = Math.max(baseReconnectMs, options.maxReconnectDelayMs ?? MAX_SSE_RECONNECT_DELAY_MS)

  const matched: PlatformSignal[] = []; const seenIds = new Set<string>()
  let cursor = startSeq; let lastEventId = String(startSeq)
  let timedOut = false; let consecutiveFailures = 0; let attempt = 0
  const internalController = new AbortController()
  const combinedSignal = options.signal ? AbortSignal.any([options.signal, internalController.signal]) : internalController.signal
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null
  if (config.timeoutMs > 0) timeoutTimer = setTimeout(() => { if (matched.length === 0) timedOut = true; internalController.abort() }, config.timeoutMs)

  try {
    while (!combinedSignal.aborted) {
      attempt += 1; let restartRetryMs: number | null = null; let reason = 'eof'
      try {
        const res = await streamSignalsSseWithWatchdog({
          baseUrl: config.url, token: config.token, agentId: config.agentId, afterSeq: cursor, lastEventId,
          topics: config.topics, idleTimeoutMs: options.idleTimeoutMs, signal: combinedSignal, fetchImpl: options.fetchImpl,
          onActivity: ({ lastEventId: nextId }) => { consecutiveFailures = 0; if (nextId) { lastEventId = nextId; const n = Number(nextId); if (Number.isFinite(n) && n > cursor) cursor = Math.floor(n) } },
          onIdleTimeout: (info) => { if (info.lastEventId) { lastEventId = info.lastEventId; const n = Number(info.lastEventId); if (Number.isFinite(n) && n > cursor) cursor = Math.floor(n) } options.onIdleTimeout?.({ ...info, attempt }) },
          onSignal: (raw) => {
            if (raw.seq <= startSeq || shouldSkipPlatformAgentReplyTopic(raw.topic, topicSet)) return
            if ((topicSet && !topicSet.has(raw.topic)) || !meetsMinSeverity(raw.severity, config.minSeverity) || seenIds.has(raw.id)) return
            seenIds.add(raw.id); const scrubbed = scrubPlatformSignal(raw, secrets); matched.push(scrubbed)
            cursor = Math.max(cursor, scrubbed.seq); lastEventId = String(cursor)
            if (!coalesceTimer) {
              if (coalesceMs <= 0) internalController.abort()
              else coalesceTimer = setTimeout(() => { coalesceTimer = null; internalController.abort() }, coalesceMs)
            }
          },
          onServerRestarting: (info) => { reason = info.reason || 'server_restarting'; restartRetryMs = info.retryMs > 0 ? info.retryMs : baseReconnectMs },
        })
        if (res.lastEventId) lastEventId = res.lastEventId
        const numericId = Number(lastEventId)
        if (Number.isFinite(numericId) && numericId > cursor) cursor = Math.floor(numericId)
      } catch (err) {
        if (combinedSignal.aborted) break
        reason = err instanceof SseIdleTimeoutError ? 'idle_timeout' : 'error'; consecutiveFailures += 1
      }
      if (matched.length > 0 || combinedSignal.aborted) break
      const delayMs = restartRetryMs ?? Math.min(maxReconnectMs, baseReconnectMs * Math.pow(2, Math.max(0, consecutiveFailures - 1)))
      options.onReconnect?.({ attempt, delayMs, lastEventId, reason })
      await sleep(delayMs, combinedSignal)
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (coalesceTimer) clearTimeout(coalesceTimer)
  }

  if (matched.length > 0) {
    matched.sort((a, b) => a.seq - b.seq)
    const lastSeq = matched.reduce((acc, s) => Math.max(acc, s.seq), cursor)
    await writeWaitCursorAtomic(config.spoolDir, config.consumerId, lastSeq)
    return { ok: true, source: 'sse', consumerId: config.consumerId, lastSeq, count: matched.length, untrustedTelemetry: true, signals: matched }
  }
  return {
    ok: false, ...(options.signal?.aborted ? { interrupted: true } : { timedOut: timedOut || config.timeoutMs > 0 }),
    source: 'sse', consumerId: config.consumerId, lastSeq: cursor, count: 0, untrustedTelemetry: true, signals: [],
  }
}
