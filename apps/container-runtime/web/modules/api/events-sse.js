// Project events pagination & resilient SSE stream transport (exponential backoff + ZDT handover).

import { apiFetch } from './http-core.js'

export async function getProjectEvents(projectId, afterSeq = 0, limit = 100, opts = {}) {
  const qs = new URLSearchParams()
  const beforeSeq = Number(opts?.beforeSeq)
  if (Number.isFinite(beforeSeq) && beforeSeq > 0) {
    qs.set('beforeSeq', String(Math.floor(beforeSeq)))
    qs.set('limit', String(Math.max(1, Math.min(500, Number(limit) || 100))))
  } else {
    qs.set('afterSeq', String(Math.max(0, Number(afterSeq) || 0)))
    qs.set('limit', String(Math.max(1, Math.min(200, Number(limit) || 100))))
  }
  return apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(projectId)}/events?${qs.toString()}`,
  )
}

export const SSE_RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000]

export function computeReconnectDelayMs(attempt = 0, randomFn = Math.random) {
  const idx = Math.min(Math.max(0, Math.floor(Number(attempt) || 0)), SSE_RECONNECT_DELAYS_MS.length - 1)
  const base = SSE_RECONNECT_DELAYS_MS[idx]
  const rawRand = typeof randomFn === 'function' ? Number(randomFn()) : 0.5
  const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5
  return Math.min(30000, Math.round(base * (0.85 + 0.15 * r)))
}

export function connectProjectSse(
  projectId,
  afterSeq,
  {
    onEvent,
    onSseSynced,
    onStudioStatus,
    onUsageStatus,
    onAnnotationEvent,
    onCanvasFocus,
    onArtifactUpserted,
    onArtifactArchived,
    onMeetingSessionUpdated,
    onMeetingChunkTranscribed,
    onMeetingSessionFinalized,
    onServerHello,
    onServerRestarting,
    onStatusChange,
    onError,
    EventSourceImpl,
    randomFn,
  } = {},
) {
  const ES = EventSourceImpl || globalThis.EventSource
  let currentCursor = Math.max(0, Number(afterSeq) || 0)
  let reconnectAttempt = 0
  let gracefulRestartRetriesLeft = 0
  let hadDisconnect = false
  let reconnectTimer = null
  let closed = false
  let es = null
  let status = 'connecting'

  function computeJitterMs(maxMs = 150) {
    const rawRand = typeof randomFn === 'function' ? Number(randomFn()) : Math.random()
    const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5
    return Math.round(r * maxMs)
  }

  function setStatus(nextStatus, meta = {}) {
    status = nextStatus
    onStatusChange?.(nextStatus, { cursor: currentCursor, ...meta })
  }

  function openStream({ silent = false } = {}) {
    if (closed || !ES) return
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (es) {
      try {
        es.close()
      } catch {
        // ignore
      }
      es = null
    }

    const url = `/api/container/v1/projects/${encodeURIComponent(projectId)}/events/stream?cursor=${currentCursor}&afterSeq=${currentCursor}`
    if (!silent) {
      setStatus(reconnectAttempt > 0 ? 'reconnecting' : 'connecting', { attempt: reconnectAttempt })
    }
    const instance = new ES(url)
    es = instance

    instance.onopen = () => {
      if (closed || es !== instance) return
      const recovered = hadDisconnect
      hadDisconnect = false
      reconnectAttempt = 0
      gracefulRestartRetriesLeft = 0
      setStatus('connected', { attempt: 0, recovered })
    }

    instance.addEventListener('server_hello', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        gracefulRestartRetriesLeft = 0
        onServerHello?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('server_restarting', (msg) => {
      if (closed || es !== instance) return
      let data = {}
      try {
        data = JSON.parse(msg.data) || {}
      } catch {
        data = {}
      }
      onServerRestarting?.(data)
      const rawRetry = Number(data?.retryMs)
      const baseRetryMs = Number.isFinite(rawRetry)
        ? Math.min(2000, Math.max(150, Math.round(rawRetry)))
        : 300
      const delayMs = baseRetryMs + computeJitterMs(150)
      gracefulRestartRetriesLeft = 3
      try {
        instance.close()
      } catch {
        // ignore
      }
      if (es === instance) {
        es = null
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
      }
      // Zero-flash silent handover: do NOT set hadDisconnect=true or emit 'reconnecting' yet
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!closed) {
          openStream({ silent: true })
        }
      }, delayMs)
    })

    instance.addEventListener('project_event', (msg) => {
      if (closed || es !== instance) return
      try {
        const evt = JSON.parse(msg.data)
        if (typeof evt?.seq === 'number' && evt.seq > currentCursor) {
          currentCursor = evt.seq
        }
        reconnectAttempt = 0
        gracefulRestartRetriesLeft = 0
        if (status !== 'connected') {
          const recovered = hadDisconnect
          hadDisconnect = false
          setStatus('connected', { attempt: 0, recovered })
        }
        onEvent?.(evt)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('sse_synced', (msg) => {
      if (closed || es !== instance) return
      let data = {}
      try {
        data = JSON.parse(msg.data) || {}
      } catch {
        data = {}
      }
      const syncedSeq = Number(data?.lastSeq)
      if (Number.isFinite(syncedSeq) && syncedSeq > currentCursor) {
        currentCursor = syncedSeq
      }
      reconnectAttempt = 0
      gracefulRestartRetriesLeft = 0
      if (status !== 'connected') {
        const recovered = hadDisconnect
        hadDisconnect = false
        setStatus('connected', { attempt: 0, recovered })
      }
      onSseSynced?.(data)
    })

    instance.addEventListener('studio_status', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onStudioStatus?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('usage_status', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onUsageStatus?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('annotation_event', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onAnnotationEvent?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('canvas_focus', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onCanvasFocus?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('artifact_upserted', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onArtifactUpserted?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('artifact_archived', (msg) => {
      if (closed || es !== instance) return
      try {
        const data = JSON.parse(msg.data)
        onArtifactArchived?.(data)
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('meeting_session_updated', (msg) => {
      if (closed || es !== instance) return
      try {
        onMeetingSessionUpdated?.(JSON.parse(msg.data))
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('meeting_chunk_transcribed', (msg) => {
      if (closed || es !== instance) return
      try {
        onMeetingChunkTranscribed?.(JSON.parse(msg.data))
      } catch {
        // ignore malformed frames
      }
    })

    instance.addEventListener('meeting_session_finalized', (msg) => {
      if (closed || es !== instance) return
      try {
        onMeetingSessionFinalized?.(JSON.parse(msg.data))
      } catch {
        // ignore malformed frames
      }
    })

    instance.onerror = (err) => {
      if (closed || es !== instance) return
      try {
        instance.close()
      } catch {
        // ignore
      }
      if (es === instance) {
        es = null
      }
      if (gracefulRestartRetriesLeft > 0) {
        gracefulRestartRetriesLeft -= 1
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          if (!closed) {
            openStream({ silent: true })
          }
        }, 400)
        return
      }
      hadDisconnect = true
      const delayMs = computeReconnectDelayMs(reconnectAttempt, randomFn)
      const nextRetryAt = Date.now() + delayMs
      reconnectAttempt += 1
      setStatus('reconnecting', { attempt: reconnectAttempt, delayMs, nextRetryAt })
      onError?.(err, { attempt: reconnectAttempt, delayMs, nextRetryAt, cursor: currentCursor })
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!closed) {
          openStream()
        }
      }, delayMs)
    }
  }

  openStream()

  const close = () => {
    closed = true
    gracefulRestartRetriesLeft = 0
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (es) {
      try {
        es.close()
      } catch {
        // ignore
      }
      es = null
    }
    setStatus('closed', { attempt: reconnectAttempt })
  }
  close.isClosed = () => closed || (!es && !reconnectTimer)
  close.getCursor = () => currentCursor
  close.getStatus = () => status
  close.updateCursor = (seq) => {
    const n = Number(seq)
    if (Number.isFinite(n) && n > currentCursor) {
      currentCursor = n
    }
  }
  close.reconnectNow = () => {
    if (closed) return
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    gracefulRestartRetriesLeft = 0
    reconnectAttempt = 0
    openStream()
  }
  return close
}
