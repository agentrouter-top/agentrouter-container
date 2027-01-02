// Customer HTTP Session Minting & WebSocket Upgrade Bridge for Realtime Voice Live:
// - `POST /api/container/v1/projects/:id/voice/live/session` -> enforces lifecycle & pre-flight
//   billing/quota guards, mints stateless HMAC-signed short-lived single-use `sessionToken`
// - `WS   /api/container/v1/projects/:id/voice/live/:sessionId?token=<sessionToken>` -> injects
//   compact project context, bridges duplex audio/transcripts, meters usage on every turn & close
//   with balance-depletion cutoff, and persists finalized call transcripts to `project_events`.
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { computeBillableTokens, type Project, type ProjectUsageSummary } from '@agentrouter-top/container-protocol'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import {
  assertProjectNotPurgedOrCancelled,
  assertProjectQuotaAllowsAiExecution,
} from '../domains/billing/ai-execution-quota-guard.ts'
import {
  VoiceLiveTranscriptCollector,
  buildVoiceLiveSystemInstruction,
  loadCompactVoiceLiveContext,
} from '../domains/voice/live/context-and-transcript.ts'
import { computeVoiceLiveAudioFallbackUsage } from '../domains/voice/live/gemini-live-adapter.ts'
import { createVoiceLiveUpstreamAdapter } from '../domains/voice/live/provider-factory.ts'
import type { PendingVoiceLiveTicket, VoiceLiveSessionStore } from '../domains/voice/live/session-store.ts'
import {
  VOICE_LIVE_DEFAULT_SAMPLE_RATE_IN,
  VOICE_LIVE_DEFAULT_SAMPLE_RATE_OUT,
  type VoiceLiveAdapterFactory,
  type VoiceLiveClientMessage,
  type VoiceLiveServerMessage,
  type VoiceLiveUpstreamAdapter,
  type VoiceLiveUsageSource,
} from '../domains/voice/live/types.ts'
import { HttpError } from '../errors.ts'
import { isOriginAllowed } from './cors.ts'
import {
  decodePathParam,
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

function resolveVoiceLiveQuotaCutoff(usageResult: {
  project?: Project
  usageSummary?: ProjectUsageSummary
}): { code: string; message: string } | null {
  if (usageResult.project?.deliveryReleaseMode === 'manual_release') {
    return null
  }
  const summary = usageResult.project?.usageSummary ?? usageResult.usageSummary
  const status = summary?.quotaStatus
  if (status === 'blocked_hard_cap') {
    return {
      code: 'project_quota_hard_cap',
      message: summary?.blockReason ?? '本项目已达到用量上限，实时语音通话已自动结束。',
    }
  }
  if (status === 'blocked_member_limit') {
    return {
      code: 'member_monthly_limit_reached',
      message: summary?.blockReason ?? '您本月的个人可用额度已达上限，实时语音通话已自动结束。',
    }
  }
  if (status === 'blocked_insufficient_credits') {
    return {
      code: 'insufficient_credits_for_overage',
      message:
        summary?.blockReason ??
        '当前账户余额不足，实时语音通话已自动结束。请充值或开通月卡后继续。',
    }
  }
  if (summary?.blocked === true) {
    return {
      code: 'project_quota_blocked',
      message: summary.blockReason ?? '当前项目额度已暂停，实时语音通话已自动结束。',
    }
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

  const { config, store, voiceLiveSessionStore } = ctx
  if (!config.voiceLiveEnabled || !config.voiceLiveBaseUrl || !config.voiceLiveApiKey || !voiceLiveSessionStore) {
    throw new HttpError(503, 'voice_live_not_configured', '实时语音对话服务暂未启用')
  }

  const { subject, access } = customer
  const project = await store.getProjectOrThrow(projectId, access)
  await assertProjectNotPurgedOrCancelled(ctx, projectId, project, 'voice live session')

  const verifiedProject = await assertProjectQuotaAllowsAiExecution(ctx, customer, projectId, req, {
    actionLabel: '实时语音对话',
  })

  const ticket = voiceLiveSessionStore.mintTicket(
    {
      projectId: verifiedProject.id,
      projectTitle: verifiedProject.title,
      subject,
      model: config.voiceLiveModel,
      provider: config.voiceLiveProvider,
      sampleRateIn: VOICE_LIVE_DEFAULT_SAMPLE_RATE_IN,
      sampleRateOut: VOICE_LIVE_DEFAULT_SAMPLE_RATE_OUT,
    },
    config.sessionSecret,
  )

  sendJson(
    res,
    201,
    {
      sessionId: ticket.sessionId,
      wsPath: `/api/container/v1/projects/${encodeURIComponent(verifiedProject.id)}/voice/live/${encodeURIComponent(ticket.sessionId)}`,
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

    const ticket = options.sessionStore.consumeTicket(
      sessionId,
      projectId,
      token,
      ctx.config.sessionSecret,
    )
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
  ticket: PendingVoiceLiveTicket,
  sessionStore: VoiceLiveSessionStore,
  adapterFactory: VoiceLiveAdapterFactory,
): Promise<void> {
  const sessionStartedAtMs = Date.now()
  let closed = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let maxDurationTimer: ReturnType<typeof setTimeout> | null = null
  let adapter: VoiceLiveUpstreamAdapter | null = null

  // Usage metering & transcript state
  const transcript = new VoiceLiveTranscriptCollector()
  let completedTurnCount = 0
  let usageTurnSeq = 0
  let pendingInputTokens = 0
  let pendingCacheReadTokens = 0
  let pendingOutputTokens = 0
  let pendingFallbackInput = 0
  let pendingFallbackOutput = 0
  let lastFallbackCreditInput = 0
  let lastFallbackCreditOutput = 0
  let pendingUsageSource: VoiceLiveUsageSource = 'usage_metadata'
  let unbilledInputAudioBytes = 0
  let unbilledOutputAudioBytes = 0
  let hadActivitySinceFlush = false
  let lastFlushAtMs = sessionStartedAtMs
  let usageFlushChain: Promise<unknown> = Promise.resolve()
  let finalizePromise: Promise<void> | null = null

  const sendToClient = (msg: VoiceLiveServerMessage) => {
    if (closed || clientWs.readyState !== WebSocket.OPEN) return
    try {
      clientWs.send(JSON.stringify(msg))
    } catch {
      cleanup('client_send_failed')
    }
  }

  const flushPendingUsage = (
    flushReason: 'turn_complete' | 'close',
    turnCountDelta: number,
  ): Promise<{ project: Project; usageSummary: ProjectUsageSummary } | null> => {
    const nowMs = Date.now()
    const elapsedSec = Math.max(0, (nowMs - lastFlushAtMs) / 1000)
    const inAudioBytes = unbilledInputAudioBytes
    const outAudioBytes = unbilledOutputAudioBytes
    const inAudioSec = inAudioBytes / (Math.max(1, ticket.sampleRateIn) * 2)
    const outAudioSec = outAudioBytes / (Math.max(1, ticket.sampleRateOut) * 2)

    let inputTokens = pendingInputTokens
    let cacheReadTokens = pendingCacheReadTokens
    let outputTokens = pendingOutputTokens
    let usageSource: VoiceLiveUsageSource = pendingUsageSource
    const hadPendingFallbackIn = pendingFallbackInput
    const hadPendingFallbackOut = pendingFallbackOutput
    const hadActivity = hadActivitySinceFlush || inAudioBytes > 0 || outAudioBytes > 0

    // Snapshot & clear synchronously so concurrent turn_complete + close NEVER double-bill
    pendingInputTokens = 0
    pendingCacheReadTokens = 0
    pendingOutputTokens = 0
    pendingFallbackInput = 0
    pendingFallbackOutput = 0
    pendingUsageSource = 'usage_metadata'
    unbilledInputAudioBytes = 0
    unbilledOutputAudioBytes = 0
    hadActivitySinceFlush = false
    lastFlushAtMs = nowMs

    if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0 && hadActivity) {
      const shouldFallback =
        flushReason === 'turn_complete' || inAudioBytes > 0 || outAudioBytes > 0
      if (shouldFallback) {
        const fallback = computeVoiceLiveAudioFallbackUsage({
          inputAudioBytes: inAudioBytes,
          outputAudioBytes: outAudioBytes,
          sampleRateIn: ticket.sampleRateIn,
          sampleRateOut: ticket.sampleRateOut,
          elapsedSeconds: elapsedSec,
          ensureNonZero: flushReason === 'turn_complete',
        })
        inputTokens = fallback.inputTokens
        cacheReadTokens = 0
        outputTokens = fallback.outputTokens
        usageSource = 'audio_fallback'
        if (flushReason === 'turn_complete') {
          lastFallbackCreditInput += inputTokens
          lastFallbackCreditOutput += outputTokens
        }
      }
    } else if (flushReason === 'turn_complete') {
      if (usageSource === 'audio_fallback') {
        lastFallbackCreditInput += hadPendingFallbackIn
        lastFallbackCreditOutput += hadPendingFallbackOut
      } else {
        lastFallbackCreditInput = 0
        lastFallbackCreditOutput = 0
      }
    }

    const totalTokens = inputTokens + cacheReadTokens + outputTokens
    if (totalTokens <= 0) {
      return usageFlushChain.then(() => null)
    }

    const seq = flushReason === 'turn_complete' ? ++usageTurnSeq : 0
    const idempotencyKey =
      flushReason === 'turn_complete'
        ? `voice_live:${ticket.sessionId}:turn:${seq}`
        : `voice_live:${ticket.sessionId}:close`

    const run = async (): Promise<{ project: Project; usageSummary: ProjectUsageSummary } | null> => {
      const policy = ctx.store.container.pricingPolicy?.usageQuota
      const billableForModel = computeBillableTokens(
        {
          inputTokens,
          cacheReadTokens,
          outputTokens,
          model: ticket.model,
        },
        policy?.enabled
          ? {
              cacheReadWeightBps: policy.cacheReadWeightBps,
              outputWeightBps: policy.outputWeightBps,
              modelTierWeightsBps: policy.modelTierWeightsBps,
              modelTierOverrides: policy.modelTierOverrides,
            }
          : undefined,
      )

      const runnerName = ticket.provider === 'gemini' ? 'gemini-live' : ticket.provider
      const usageResult = await ctx.store.reportProjectUsage(ticket.projectId, 'voice-live', {
        idempotencyKey,
        lane: 'frontdesk',
        runner: runnerName,
        model: ticket.model,
        turnCount: turnCountDelta,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        byModel: {
          [ticket.model]: {
            inputTokens,
            cacheReadTokens,
            outputTokens,
            billableTokens: billableForModel,
            stepCount: 1,
          },
        },
        metadata: {
          source: 'voice_live',
          sessionId: ticket.sessionId,
          provider: ticket.provider,
          usageSource,
          flushReason,
          inputAudioBytes: inAudioBytes,
          outputAudioBytes: outAudioBytes,
          inputAudioSeconds: Math.round(inAudioSec * 100) / 100,
          outputAudioSeconds: Math.round(outAudioSec * 100) / 100,
          elapsedSeconds: Math.round(elapsedSec * 100) / 100,
        },
      })
      return { project: usageResult.project, usageSummary: usageResult.usageSummary }
    }

    const next = usageFlushChain.then(run, run)
    usageFlushChain = next.catch(() => null)
    return next
  }

  const finalizeSession = (reason: string): Promise<void> => {
    if (finalizePromise) return finalizePromise
    finalizePromise = (async () => {
      await flushPendingUsage('close', 0).catch((err) => {
        console.warn(
          `voice_live_usage_flush_failed sessionId=${ticket.sessionId} reason=${reason}: ${err instanceof Error ? err.message : String(err)}`,
        )
      })

      const persistence = transcript.buildPersistencePayload({
        sessionId: ticket.sessionId,
        model: ticket.model,
        startedAtMs: sessionStartedAtMs,
        endedAtMs: Date.now(),
        completedTurnCount,
      })
      if (persistence) {
        await ctx.store
          .postAgentEvent(ticket.projectId, 'voice-live', {
            idempotencyKey: `voice_live_transcript:${ticket.sessionId}`,
            actor: {
              name: '实时语音助理',
              agentRole: 'frontdesk',
            },
            payload: {
              kind: 'text',
              body: persistence.body,
              format: 'markdown',
              attachments: [],
              lane: 'frontdesk',
              meta: persistence.meta,
            },
          })
          .catch((err) => {
            console.warn(
              `voice_live_transcript_persist_failed sessionId=${ticket.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
      }
    })()
    return finalizePromise
  }

  const stopSessionResources = (reason: string) => {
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
      adapter?.close(reason)
    } catch {
      // ignore
    }
  }

  const closeClientSocket = (reason: string) => {
    if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
      try {
        clientWs.close(1000, reason.slice(0, 120))
      } catch {
        // ignore
      }
    }
  }

  const cleanup = (reason = 'closed') => {
    if (closed) return
    closed = true
    stopSessionResources(reason)
    closeClientSocket(reason)
    void finalizeSession(reason)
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

  // Load compact (<2048 bytes) project context before opening upstream adapter
  const compactContext = await loadCompactVoiceLiveContext(ctx.store, ticket.projectId)
  if (closed) return

  adapter = adapterFactory({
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
      compactContext,
    ),
    sampleRateIn: ticket.sampleRateIn,
    sampleRateOut: ticket.sampleRateOut,
  })

  try {
    await adapter.connect({
      onUsage: (delta) => {
        if (delta.totalTokens <= 0) return
        if (delta.source === 'usage_metadata') {
          let addIn = delta.inputTokens
          let addOut = delta.outputTokens
          if (lastFallbackCreditInput > 0 && addIn > 0) {
            const deducted = Math.min(lastFallbackCreditInput, addIn)
            lastFallbackCreditInput -= deducted
            addIn -= deducted
          }
          if (lastFallbackCreditOutput > 0 && addOut > 0) {
            const deducted = Math.min(lastFallbackCreditOutput, addOut)
            lastFallbackCreditOutput -= deducted
            addOut -= deducted
          }
          pendingInputTokens += addIn
          pendingCacheReadTokens += delta.cacheReadTokens
          pendingOutputTokens += addOut
          pendingUsageSource = 'usage_metadata'
          unbilledInputAudioBytes = 0
          unbilledOutputAudioBytes = 0
        } else if (
          pendingInputTokens === 0 &&
          pendingCacheReadTokens === 0 &&
          pendingOutputTokens === 0
        ) {
          pendingInputTokens += delta.inputTokens
          pendingOutputTokens += delta.outputTokens
          pendingFallbackInput += delta.inputTokens
          pendingFallbackOutput += delta.outputTokens
          pendingUsageSource = 'audio_fallback'
          unbilledInputAudioBytes = 0
          unbilledOutputAudioBytes = 0
        }
      },
      onMessage: (msg) => {
        if (closed) return
        resetIdleTimer()
        if (msg.type === 'audio') {
          unbilledOutputAudioBytes += Buffer.byteLength(msg.data, 'base64')
          hadActivitySinceFlush = true
          sendToClient(msg)
          return
        }
        if (msg.type === 'transcript') {
          transcript.pushTranscriptChunk(msg.role, msg.text, msg.final)
          sendToClient(msg)
          return
        }
        if (msg.type === 'interrupted') {
          transcript.onTurnBoundary()
          sendToClient(msg)
          return
        }
        if (msg.type === 'turn_complete') {
          completedTurnCount += 1
          transcript.onTurnBoundary()
          void flushPendingUsage('turn_complete', 1)
            .then((usageResult) => {
              if (closed) return
              sendToClient(msg)
              const block = usageResult ? resolveVoiceLiveQuotaCutoff(usageResult) : null
              if (block) {
                sendToClient({ type: 'error', code: block.code, message: block.message })
                closed = true
                stopSessionResources(block.code)
                void finalizeSession(block.code).finally(() => {
                  closeClientSocket(block.code)
                })
              }
            })
            .catch((err) => {
              console.warn(
                `voice_live_turn_usage_failed sessionId=${ticket.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
              )
              if (!closed) {
                sendToClient(msg)
              }
            })
          return
        }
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
      unbilledInputAudioBytes += Buffer.byteLength(parsed.data, 'base64')
      hadActivitySinceFlush = true
      adapter?.sendAudioPcm16(parsed.data, parsed.mimeType)
    } else if (parsed.type === 'text') {
      hadActivitySinceFlush = true
      transcript.recordClientText(parsed.text)
      adapter?.sendText(parsed.text)
    } else if (parsed.type === 'end_turn') {
      adapter?.endTurn()
    } else if (parsed.type === 'interrupt') {
      transcript.onTurnBoundary()
      adapter?.interrupt()
    } else if (parsed.type === 'close') {
      closed = true
      stopSessionResources('client_requested_close')
      void finalizeSession('client_requested_close').finally(() => {
        closeClientSocket('client_requested_close')
      })
    }
  })
}
