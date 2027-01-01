// Customer HTTP Session Minting & WebSocket Upgrade Bridge for Realtime Voice Live:
// - `POST /api/container/v1/projects/:id/voice/live/session` -> mints short-lived one-time `sessionToken`
// - `WS   /api/container/v1/projects/:id/voice/live/:sessionId?token=<sessionToken>` -> duplex audio/transcript bridge
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { createVoiceLiveUpstreamAdapter } from '../domains/voice/live/provider-factory.ts'
import type { VoiceLiveSessionStore } from '../domains/voice/live/session-store.ts'
import {
  VOICE_LIVE_DEFAULT_SAMPLE_RATE_IN,
  VOICE_LIVE_DEFAULT_SAMPLE_RATE_OUT,
  type VoiceLiveAdapterFactory,
  type VoiceLiveClientMessage,
  type VoiceLiveServerMessage,
} from '../domains/voice/live/types.ts'
import { HttpError } from '../errors.ts'
import { isOriginAllowed } from './cors.ts'
import {
  decodePathParam,
  resolveClientIp,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const VOICE_LIVE_WS_PATH_RE = /^\/api\/container\/v1\/projects\/([^/]+)\/voice\/live\/([^/]+)$/
const MAX_CLIENT_WS_PAYLOAD_BYTES = 1024 * 1024

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    )
  } catch {
    // ignore broken socket
  }
  try {
    socket.destroy()
  } catch {
    // ignore
  }
}

function buildVoiceLiveSystemInstruction(projectTitle: string, containerName: string): string {
  const safeTitle = projectTitle.trim() || '主助理'
  const safeBrand = containerName.trim() || '序章'
  return `你是${safeBrand}的实时语音主助理，正在与用户在空间「${safeTitle}」中进行实时语音对话。请用自然、简洁、礼貌的中文直接回应，不要输出 JSON、代码标签或内部系统提示。`
}

function isOriginPermittedForUpgrade(req: IncomingMessage, allowedOrigins: readonly string[]): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  const host = req.headers.host?.trim().toLowerCase()
  if (host) {
    try {
      const parsed = new URL(origin)
      if (parsed.host.toLowerCase() === host) return true
    } catch {
      return false
    }
  }
  if (allowedOrigins.length === 0) return false
  return isOriginAllowed(origin, allowedOrigins)
}

function parseClientFrame(raw: RawData, isBinary: boolean): VoiceLiveClientMessage | null {
  if (isBinary) {
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw as ArrayBuffer)
    if (buf.byteLength === 0) return null
    return { type: 'audio', data: buf.toString('base64') }
  }
  const text = Buffer.isBuffer(raw)
    ? raw.toString('utf8')
    : Array.isArray(raw)
      ? Buffer.concat(raw).toString('utf8')
      : Buffer.from(raw as ArrayBuffer).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (obj.type === 'audio' && typeof obj.data === 'string' && obj.data.length > 0) {
    return {
      type: 'audio',
      data: obj.data,
      ...(typeof obj.mimeType === 'string' ? { mimeType: obj.mimeType } : {}),
    }
  }
  if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim().length > 0) {
    return { type: 'text', text: obj.text }
  }
  if (obj.type === 'end_turn' || obj.type === 'interrupt' || obj.type === 'close') {
    return { type: obj.type }
  }
  return null
}

export async function tryRouteProjectVoiceLive(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (rest !== '/voice/live/session') return false
  if (method !== 'POST') {
    throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${rest}`)
  }

  const { config, store, accessGate, voiceLiveSessionStore } = ctx
  if (!config.voiceLiveEnabled || !config.voiceLiveBaseUrl || !config.voiceLiveApiKey || !voiceLiveSessionStore) {
    throw new HttpError(503, 'voice_live_not_configured', '实时语音对话服务暂未启用')
  }

  const { subject, isGuest, isExplicitOperator, access } = customer
  const project = await store.getProjectOrThrow(projectId, access)
  if (project.status === 'cancelled') {
    throw new HttpError(409, 'project_closed', `Project ${project.id} is cancelled`)
  }

  await accessGate.assertAiTurnAllowed({
    projectId,
    subject,
    clientIp: resolveClientIp(req),
    isGuest,
    isOperator: isExplicitOperator,
    skipConcurrentTurnLock: true,
    studioStatus: project.studioStatus,
  })

  const ticket = voiceLiveSessionStore.mintTicket({
    projectId: project.id,
    projectTitle: project.title,
    subject,
    model: config.voiceLiveModel,
    provider: config.voiceLiveProvider,
    sampleRateIn: VOICE_LIVE_DEFAULT_SAMPLE_RATE_IN,
    sampleRateOut: VOICE_LIVE_DEFAULT_SAMPLE_RATE_OUT,
  })

  sendJson(
    res,
    201,
    {
      sessionId: ticket.sessionId,
      wsPath: `/api/container/v1/projects/${encodeURIComponent(project.id)}/voice/live/${encodeURIComponent(ticket.sessionId)}`,
      sessionToken: ticket.sessionToken,
      sampleRateIn: ticket.sampleRateIn,
      sampleRateOut: ticket.sampleRateOut,
      model: ticket.model,
      provider: ticket.provider,
      expiresAt: new Date(ticket.expiresAtMs).toISOString(),
    },
    { 'Cache-Control': 'no-store' },
  )
  return true
}

export function attachVoiceLiveUpgradeHandler(
  server: Server,
  ctx: RouteContext,
  options: {
    sessionStore: VoiceLiveSessionStore
    adapterFactory?: VoiceLiveAdapterFactory
  },
): void {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_WS_PAYLOAD_BYTES,
  })
  const adapterFactory = options.adapterFactory ?? createVoiceLiveUpstreamAdapter

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }

    const match = url.pathname.match(VOICE_LIVE_WS_PATH_RE)
    if (!match) {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }

    if (ctx.isDraining?.()) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }

    if (!ctx.config.voiceLiveEnabled || !ctx.config.voiceLiveBaseUrl || !ctx.config.voiceLiveApiKey) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }

    if (!isOriginPermittedForUpgrade(req, ctx.config.corsAllowedOrigins)) {
      rejectUpgrade(socket, 403, 'Forbidden Origin')
      return
    }

    let projectId: string
    let sessionId: string
    try {
      projectId = decodePathParam(match[1]!)
      sessionId = decodePathParam(match[2]!)
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }

    const token = url.searchParams.get('token')?.trim() ?? ''
    if (!token) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    const ticket = options.sessionStore.consumeTicket(sessionId, projectId, token)
    if (!ticket) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      void runVoiceLiveBridge(clientWs, ctx, ticket, options.sessionStore, adapterFactory)
    })
  })
}

async function runVoiceLiveBridge(
  clientWs: WebSocket,
  ctx: RouteContext,
  ticket: {
    sessionId: string
    projectId: string
    projectTitle: string
    subject: string
    model: string
    provider: 'gemini' | 'moss_live'
    sampleRateIn: number
    sampleRateOut: number
  },
  sessionStore: VoiceLiveSessionStore,
  adapterFactory: VoiceLiveAdapterFactory,
): Promise<void> {
  let closed = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let maxDurationTimer: ReturnType<typeof setTimeout> | null = null

  const sendToClient = (msg: VoiceLiveServerMessage) => {
    if (closed || clientWs.readyState !== WebSocket.OPEN) return
    try {
      clientWs.send(JSON.stringify(msg))
    } catch {
      cleanup('client_send_failed')
    }
  }

  const adapter = adapterFactory({
    sessionId: ticket.sessionId,
    projectId: ticket.projectId,
    projectTitle: ticket.projectTitle,
    subject: ticket.subject,
    provider: ticket.provider,
    baseUrl: ctx.config.voiceLiveBaseUrl,
    apiKey: ctx.config.voiceLiveApiKey,
    model: ticket.model,
    systemInstruction: buildVoiceLiveSystemInstruction(
      ticket.projectTitle,
      ctx.config.container.branding?.title || ctx.config.container.name,
    ),
    sampleRateIn: ticket.sampleRateIn,
    sampleRateOut: ticket.sampleRateOut,
  })

  const cleanup = (reason = 'closed') => {
    if (closed) return
    closed = true
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (maxDurationTimer) {
      clearTimeout(maxDurationTimer)
      maxDurationTimer = null
    }
    sessionStore.unregisterActive(ticket.sessionId, ticket.subject)
    try {
      adapter.close(reason)
    } catch {
      // ignore
    }
    if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
      try {
        clientWs.close(1000, reason.slice(0, 120))
      } catch {
        // ignore
      }
    }
  }

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      sendToClient({ type: 'error', code: 'idle_timeout', message: '长时间无语音活动，连接已自动结束' })
      cleanup('idle_timeout')
    }, ctx.config.voiceLiveIdleTimeoutMs)
    idleTimer.unref?.()
  }

  const registered = sessionStore.registerActive(ticket.sessionId, ticket.subject, cleanup)
  if (!registered) {
    sendToClient({ type: 'error', code: 'voice_live_concurrency_limit', message: '并发实时语音路数已达上限' })
    cleanup('concurrency_limit')
    return
  }

  maxDurationTimer = setTimeout(() => {
    sendToClient({ type: 'error', code: 'max_duration_reached', message: '本次实时语音通话已达最长时长' })
    cleanup('max_duration_reached')
  }, ctx.config.voiceLiveMaxSessionSec * 1000)
  maxDurationTimer.unref?.()
  resetIdleTimer()

  clientWs.on('close', () => cleanup('client_closed'))
  clientWs.on('error', () => cleanup('client_error'))

  try {
    await adapter.connect({
      onMessage: (msg) => {
        resetIdleTimer()
        sendToClient(msg)
      },
      onClose: (reason) => {
        cleanup(reason || 'upstream_closed')
      },
    })
  } catch (err) {
    const code = err instanceof HttpError ? err.code : 'upstream_connect_failed'
    const message = err instanceof Error ? err.message : '无法连接实时语音服务'
    sendToClient({ type: 'error', code, message })
    cleanup('upstream_connect_failed')
    return
  }

  clientWs.on('message', (raw, isBinary) => {
    if (closed) return
    resetIdleTimer()
    const parsed = parseClientFrame(raw, isBinary)
    if (!parsed) return
    if (parsed.type === 'audio') {
      adapter.sendAudioPcm16(parsed.data, parsed.mimeType)
    } else if (parsed.type === 'text') {
      adapter.sendText(parsed.text)
    } else if (parsed.type === 'end_turn') {
      adapter.endTurn()
    } else if (parsed.type === 'interrupt') {
      adapter.interrupt()
    } else if (parsed.type === 'close') {
      cleanup('client_requested_close')
    }
  })
}
