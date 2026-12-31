// Project event polling, posting, shared SSE framing parser, real-time streaming, and waitForEvent loop.
import {
  BridgeCreateSpaceResponseSchema,
  GetEventsResponseSchema,
  PostEventResponseSchema,
  ProjectEventSchema,
  StudioStatusSummarySchema,
  type BridgeCreateSpaceRequest,
  type BridgeCreateSpaceResponse,
  type EmitUiComponentRequest,
  type GetEventsResponse,
  type PostAgentEventInput,
  type PostEventResponse,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { CanvasFocusPayloadSchema } from '../tools-canvas-feedback.ts'
import type { BridgeClientTransport } from './transport.ts'
import type { StreamEventsOptions, WaitForEventOptions, WaitForEventResult } from './types.ts'

export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onChunkBytes: (byteLength: number) => void,
  onFrame: (eventName: string, rawData: string) => Promise<void>,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = 'message'
  let dataLines: string[] = []

  const flushFrame = async () => {
    if (dataLines.length === 0) {
      eventName = 'message'
      return
    }
    const rawData = dataLines.join('\n')
    const currentEvent = eventName
    eventName = 'message'
    dataLines = []
    await onFrame(currentEvent, rawData)
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        onChunkBytes(value.byteLength)
      }
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        if (line === '') {
          await flushFrame()
        } else if (line.startsWith(':')) {
          // SSE heartbeat/keepalive comment
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart())
        }
      }
    }
    await flushFrame()
  } finally {
    reader.releaseLock()
  }
}

export async function getEvents(
  transport: BridgeClientTransport,
  projectId: string,
  options: { afterSeq?: number; limit?: number } = {},
): Promise<GetEventsResponse> {
  const params = new URLSearchParams()
  params.set('afterSeq', String(options.afterSeq ?? 0))
  if (options.limit !== undefined) {
    params.set('limit', String(options.limit))
  }
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/events?${params.toString()}`,
    GetEventsResponseSchema,
  )
}

export async function postEvent(
  transport: BridgeClientTransport,
  projectId: string,
  input: PostAgentEventInput,
): Promise<PostEventResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/events`,
    PostEventResponseSchema,
    input,
  )
}

export async function emitUiComponent(
  transport: BridgeClientTransport,
  projectId: string,
  input: EmitUiComponentRequest,
): Promise<PostEventResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/ui-components`,
    PostEventResponseSchema,
    input,
  )
}

export async function createSpaceFromProject(
  transport: BridgeClientTransport,
  projectId: string,
  input: BridgeCreateSpaceRequest,
): Promise<BridgeCreateSpaceResponse> {
  return transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/spaces`,
    BridgeCreateSpaceResponseSchema,
    input,
  )
}

/**
 * Consume real-time project events over SSE (`text/event-stream`) starting after `afterSeq`.
 * Resolves cleanly when `signal` aborts or the stream ends.
 */
export async function streamEvents(
  transport: BridgeClientTransport,
  projectId: string,
  options: StreamEventsOptions,
): Promise<void> {
  const afterSeq = options.afterSeq ?? 0
  const url = `${transport.baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/events/stream?cursor=${afterSeq}&afterSeq=${afterSeq}`
  const response = await transport.fetchImpl(url, {
    method: 'GET',
    headers: transport.headers({ Accept: 'text/event-stream' }),
    signal: options.signal,
  })
  if (!response.ok) {
    await transport.throwHttpError(response)
  }
  if (!response.body) {
    return
  }

  await consumeSseStream(
    response.body,
    (byteLength) => transport.recordTraffic(projectId, byteLength, 0),
    async (currentEvent, rawData) => {
      if (currentEvent === 'project_event' || currentEvent === 'message') {
        const parsed = ProjectEventSchema.parse(JSON.parse(rawData))
        await options.onEvent(parsed)
      } else if (currentEvent === 'studio_status' && options.onStudioStatus) {
        const rawObj = JSON.parse(rawData) as { projectId?: string; studioStatus?: unknown }
        if (rawObj && rawObj.studioStatus) {
          const studioStatus = StudioStatusSummarySchema.parse(rawObj.studioStatus)
          await options.onStudioStatus({
            projectId: rawObj.projectId ?? projectId,
            studioStatus,
          })
        }
      } else if (currentEvent === 'canvas_focus' && options.onCanvasFocus) {
        const parsed = CanvasFocusPayloadSchema.parse(JSON.parse(rawData))
        await options.onCanvasFocus(parsed)
      }
    },
  )
}

/**
 * Wait for the next matching event after `afterSeq`.
 * 1. Immediately catches up via cursor polling (`getEvents`) so events sent during sleep/restart are never missed.
 * 2. Uses SSE for instant wakeup, transparently falling back to cursor polling if SSE disconnects or is unsupported.
 */
export async function waitForEvent(
  deps: {
    getEvents: (
      projectId: string,
      options?: { afterSeq?: number; limit?: number },
    ) => Promise<GetEventsResponse>
    streamEvents: (projectId: string, options: StreamEventsOptions) => Promise<void>
  },
  projectId: string,
  options: WaitForEventOptions,
): Promise<WaitForEventResult> {
  const timeoutMs = options.timeoutMs ?? 60_000
  const pollIntervalMs = options.pollIntervalMs ?? 500
  const useSse = options.useSse ?? true
  const predicate = options.predicate ?? (() => true)

  let cursor = options.afterSeq
  const collected: ProjectEvent[] = []
  const deadline = Date.now() + timeoutMs

  // Step 1: deterministic cursor catch-up before opening stream.
  const initial = await deps.getEvents(projectId, { afterSeq: cursor })
  for (const evt of initial.events) {
    if (evt.seq > cursor) {
      cursor = evt.seq
      collected.push(evt)
      if (predicate(evt)) {
        return { matched: evt, events: collected, lastSeq: cursor, timedOut: false }
      }
    }
  }

  // Step 2: SSE listen with graceful fallback to cursor polling until deadline.
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      return { matched: null, events: collected, lastSeq: cursor, timedOut: false }
    }
    const remainingMs = Math.max(1, deadline - Date.now())

    if (useSse) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), remainingMs)
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal
      let matched: ProjectEvent | null = null

      try {
        await deps.streamEvents(projectId, {
          afterSeq: cursor,
          signal: combinedSignal,
          onEvent: (evt) => {
            if (evt.seq > cursor) {
              cursor = evt.seq
              collected.push(evt)
              if (predicate(evt)) {
                matched = evt
                controller.abort()
              }
            }
          },
        })
      } catch {
        // Expected on AbortController cancellation or transient SSE drop; fall through to catch-up check.
      } finally {
        clearTimeout(timer)
      }

      if (matched) {
        return { matched, events: collected, lastSeq: cursor, timedOut: false }
      }
      if (Date.now() >= deadline || options.signal?.aborted) {
        break
      }
    }

    // Fallback poll / reconnect backoff
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())), options.signal)
    if (options.signal?.aborted) break

    const polled = await deps.getEvents(projectId, { afterSeq: cursor })
    for (const evt of polled.events) {
      if (evt.seq > cursor) {
        cursor = evt.seq
        collected.push(evt)
        if (predicate(evt)) {
          return { matched: evt, events: collected, lastSeq: cursor, timedOut: false }
        }
      }
    }
  }

  return { matched: null, events: collected, lastSeq: cursor, timedOut: true }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
