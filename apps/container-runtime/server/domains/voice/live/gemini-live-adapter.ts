// Google Gemini Live (`BidiGenerateContent`) upstream adapter implementing `VoiceLiveUpstreamAdapter`.
// Authenticates strictly via `x-goog-api-key` WebSocket upgrade header (NEVER in URL query string),
// scrubs any secret tokens before surfacing errors to downstream clients, parses `usageMetadata`
// (safely computing incremental deltas for both cumulative and per-turn payloads), and tracks
// PCM audio bytes/seconds & elapsed wall-clock time as a deterministic token fallback.
import WebSocket, { type RawData } from 'ws'
import { sanitizeAsrErrorText } from '../asr-client.ts'
import type {
  VoiceLiveAdapterCallbacks,
  VoiceLiveAudioStats,
  VoiceLiveSessionConfig,
  VoiceLiveUpstreamAdapter,
  VoiceLiveUsageDelta,
} from './types.ts'

export const VOICE_LIVE_FALLBACK_TOKENS_PER_AUDIO_SEC = 30

export interface GeminiLiveAdapterOptions {
  createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket
  connectTimeoutMs?: number
}

interface NormalizedUsageSnapshot {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  totalTokens: number
}

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

function normalizeGeminiUsageMetadata(raw: Record<string, unknown>): NormalizedUsageSnapshot | null {
  const rawPrompt = nonNegInt(raw.promptTokenCount)
  const rawCache = nonNegInt(raw.cachedContentTokenCount)
  const rawOutput = nonNegInt(
    raw.responseTokenCount !== undefined ? raw.responseTokenCount : raw.candidatesTokenCount,
  )
  const rawTotal = nonNegInt(raw.totalTokenCount)

  if (rawPrompt === 0 && rawCache === 0 && rawOutput === 0 && rawTotal === 0) {
    return null
  }

  let inputTokens: number
  let cacheReadTokens: number
  let outputTokens = rawOutput

  if (rawPrompt === 0 && rawCache === 0 && rawOutput === 0 && rawTotal > 0) {
    inputTokens = rawTotal
    cacheReadTokens = 0
  } else if (rawCache > 0 && rawTotal > 0 && rawPrompt + rawCache + rawOutput === rawTotal) {
    // Upstream already separated uncached prompt tokens from cached content tokens
    inputTokens = rawPrompt
    cacheReadTokens = rawCache
  } else {
    // Standard Gemini API: `promptTokenCount` includes `cachedContentTokenCount`
    cacheReadTokens = rawPrompt > 0 ? Math.min(rawPrompt, rawCache) : rawCache
    inputTokens = Math.max(0, rawPrompt - cacheReadTokens)
  }

  if (outputTokens === 0 && rawTotal > inputTokens + cacheReadTokens) {
    outputTokens = rawTotal - inputTokens - cacheReadTokens
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens
  if (totalTokens <= 0) return null
  return { inputTokens, cacheReadTokens, outputTokens, totalTokens }
}

/**
 * Stateful delta tracker for Gemini Live `usageMetadata` frames.
 * - When upstream sends monotonically non-decreasing cumulative counts across turns, computes exact
 *   incremental deltas (and emits `null` for identical duplicate snapshots).
 * - When upstream sends per-turn (or reset) counts where a counter drops below the prior snapshot,
 *   emits the full fresh count safely without dropping tokens.
 */
export function createGeminiLiveUsageTracker(): {
  ingest: (raw: unknown) => NormalizedUsageSnapshot | null
} {
  let prev: NormalizedUsageSnapshot | null = null

  return {
    ingest(raw: unknown): NormalizedUsageSnapshot | null {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const cur = normalizeGeminiUsageMetadata(raw as Record<string, unknown>)
      if (!cur) return null

      if (!prev) {
        prev = cur
        return cur
      }

      // Exact duplicate snapshot (e.g. repeated mid-turn / closing frame): emit nothing
      if (
        cur.totalTokens === prev.totalTokens &&
        cur.inputTokens === prev.inputTokens &&
        cur.cacheReadTokens === prev.cacheReadTokens &&
        cur.outputTokens === prev.outputTokens
      ) {
        return null
      }

      // Total dropped strictly below previous snapshot -> per-turn / reset counters
      if (cur.totalTokens < prev.totalTokens) {
        prev = cur
        return cur
      }

      const curPromptTotal = cur.inputTokens + cur.cacheReadTokens
      const prevPromptTotal = prev.inputTokens + prev.cacheReadTokens

      let deltaInput: number
      let deltaCache: number
      if (curPromptTotal < prevPromptTotal) {
        // Prompt counter reset per turn
        deltaInput = cur.inputTokens
        deltaCache = cur.cacheReadTokens
      } else {
        const deltaPromptTotal = curPromptTotal - prevPromptTotal
        deltaCache = Math.max(0, Math.min(deltaPromptTotal, cur.cacheReadTokens - prev.cacheReadTokens))
        deltaInput = Math.max(0, deltaPromptTotal - deltaCache)
      }

      const deltaOutput =
        cur.outputTokens < prev.outputTokens ? cur.outputTokens : cur.outputTokens - prev.outputTokens

      prev = cur
      const deltaTotal = deltaInput + deltaCache + deltaOutput
      if (deltaTotal <= 0) return null
      return {
        inputTokens: deltaInput,
        cacheReadTokens: deltaCache,
        outputTokens: deltaOutput,
        totalTokens: deltaTotal,
      }
    },
  }
}

/**
 * Deterministic token fallback from tracked PCM16 audio bytes/seconds & elapsed wall-clock time
 * when upstream omits `usageMetadata` or reports zero tokens.
 */
export function computeVoiceLiveAudioFallbackUsage(input: {
  inputAudioBytes: number
  outputAudioBytes: number
  sampleRateIn: number
  sampleRateOut: number
  elapsedSeconds: number
  ensureNonZero?: boolean
}): VoiceLiveUsageDelta {
  const safeRateIn = Math.max(1, input.sampleRateIn)
  const safeRateOut = Math.max(1, input.sampleRateOut)
  const inBytes = Math.max(0, Math.floor(input.inputAudioBytes))
  const outBytes = Math.max(0, Math.floor(input.outputAudioBytes))
  const inSec = inBytes / (safeRateIn * 2)
  const outSec = outBytes / (safeRateOut * 2)
  const elapsedSec = Math.max(0, Number.isFinite(input.elapsedSeconds) ? input.elapsedSeconds : 0)

  let inputTokens =
    inBytes > 0 ? Math.max(1, Math.ceil(inSec * VOICE_LIVE_FALLBACK_TOKENS_PER_AUDIO_SEC)) : 0
  let outputTokens =
    outBytes > 0 ? Math.max(1, Math.ceil(outSec * VOICE_LIVE_FALLBACK_TOKENS_PER_AUDIO_SEC)) : 0

  if (inputTokens === 0 && outputTokens === 0 && input.ensureNonZero) {
    inputTokens = Math.max(
      15,
      Math.ceil(Math.min(elapsedSec, 900) * VOICE_LIVE_FALLBACK_TOKENS_PER_AUDIO_SEC),
    )
  }

  return {
    inputTokens,
    cacheReadTokens: 0,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    source: 'audio_fallback',
    inputAudioBytes: inBytes,
    outputAudioBytes: outBytes,
    inputAudioSeconds: Math.round(inSec * 100) / 100,
    outputAudioSeconds: Math.round(outSec * 100) / 100,
    elapsedSeconds: Math.round(elapsedSec * 100) / 100,
  }
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

export function createGeminiLiveAdapter(
  config: VoiceLiveSessionConfig,
  options: GeminiLiveAdapterOptions = {},
): VoiceLiveUpstreamAdapter {
  const secretsToScrub = [config.apiKey, config.baseUrl].filter(Boolean)
  const connectTimeoutMs = Math.max(2_000, Math.floor(options.connectTimeoutMs ?? 15_000))
  const usageTracker = createGeminiLiveUsageTracker()
  let ws: WebSocket | null = null
  let callbacks: VoiceLiveAdapterCallbacks | null = null
  let readySent = false
  let closed = false

  let connectedAtMs = 0
  let lastTurnBoundaryMs = 0
  let totalInputAudioBytes = 0
  let totalOutputAudioBytes = 0
  let turnInputAudioBytes = 0
  let turnOutputAudioBytes = 0
  let turnHadClientText = false
  let sawUsageMetadataThisTurn = false

  const getAudioStats = (): VoiceLiveAudioStats => {
    const elapsedSec = connectedAtMs > 0 ? Math.max(0, (Date.now() - connectedAtMs) / 1000) : 0
    return {
      inputAudioBytes: totalInputAudioBytes,
      outputAudioBytes: totalOutputAudioBytes,
      inputAudioSeconds:
        Math.round((totalInputAudioBytes / (Math.max(1, config.sampleRateIn) * 2)) * 100) / 100,
      outputAudioSeconds:
        Math.round((totalOutputAudioBytes / (Math.max(1, config.sampleRateOut) * 2)) * 100) / 100,
      elapsedSeconds: Math.round(elapsedSec * 100) / 100,
    }
  }

  const emitError = (code: string, rawMessage: string) => {
    const safe = sanitizeAsrErrorText(rawMessage, secretsToScrub) || '实时语音服务异常'
    callbacks?.onMessage({ type: 'error', code, message: safe })
  }

  const sendJson = (payload: Record<string, unknown>) => {
    if (closed || !ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch (err) {
      emitError('upstream_send_failed', err instanceof Error ? err.message : String(err))
    }
  }

  const handleUpstreamMessage = (raw: RawData) => {
    if (closed) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(rawDataToUtf8(raw)) as Record<string, unknown>
    } catch {
      return
    }

    if (parsed.setupComplete && !readySent) {
      readySent = true
      callbacks?.onMessage({
        type: 'ready',
        sessionId: config.sessionId,
        sampleRateIn: config.sampleRateIn,
        sampleRateOut: config.sampleRateOut,
        model: config.model,
        provider: config.provider,
      })
    }

    if (parsed.usageMetadata && typeof parsed.usageMetadata === 'object') {
      const delta = usageTracker.ingest(parsed.usageMetadata)
      if (delta && delta.totalTokens > 0) {
        sawUsageMetadataThisTurn = true
        turnInputAudioBytes = 0
        turnOutputAudioBytes = 0
        turnHadClientText = false
        callbacks?.onUsage?.({
          ...delta,
          source: 'usage_metadata',
          ...getAudioStats(),
        })
      }
    }

    const sc =
      parsed.serverContent && typeof parsed.serverContent === 'object'
        ? (parsed.serverContent as Record<string, unknown>)
        : null
    if (!sc) return

    if (sc.interrupted === true) {
      callbacks?.onMessage({ type: 'interrupted' })
    }

    const inputTx =
      sc.inputTranscription && typeof sc.inputTranscription === 'object'
        ? (sc.inputTranscription as Record<string, unknown>)
        : null
    if (typeof inputTx?.text === 'string' && inputTx.text.length > 0) {
      callbacks?.onMessage({
        type: 'transcript',
        role: 'user',
        text: inputTx.text,
        ...(typeof inputTx.finished === 'boolean' ? { final: inputTx.finished } : {}),
      })
    }

    const outputTx =
      sc.outputTranscription && typeof sc.outputTranscription === 'object'
        ? (sc.outputTranscription as Record<string, unknown>)
        : null
    if (typeof outputTx?.text === 'string' && outputTx.text.length > 0) {
      callbacks?.onMessage({
        type: 'transcript',
        role: 'assistant',
        text: outputTx.text,
        ...(typeof outputTx.finished === 'boolean' ? { final: outputTx.finished } : {}),
      })
    }

    const modelTurn =
      sc.modelTurn && typeof sc.modelTurn === 'object'
        ? (sc.modelTurn as Record<string, unknown>)
        : null
    const parts = Array.isArray(modelTurn?.parts) ? modelTurn.parts : []
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      const inline = (part as Record<string, unknown>).inlineData as
        | Record<string, unknown>
        | undefined
      if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
        const audioBytes = Buffer.byteLength(inline.data, 'base64')
        totalOutputAudioBytes += audioBytes
        turnOutputAudioBytes += audioBytes
        callbacks?.onMessage({
          type: 'audio',
          data: inline.data,
          mimeType:
            typeof inline.mimeType === 'string' && inline.mimeType.trim()
              ? inline.mimeType
              : `audio/pcm;rate=${config.sampleRateOut}`,
        })
      }
    }

    if (sc.turnComplete === true) {
      const nowMs = Date.now()
      if (
        !sawUsageMetadataThisTurn &&
        (turnInputAudioBytes > 0 || turnOutputAudioBytes > 0 || turnHadClientText)
      ) {
        const elapsedSec = Math.max(
          0,
          (nowMs - (lastTurnBoundaryMs || connectedAtMs || nowMs)) / 1000,
        )
        callbacks?.onUsage?.(
          computeVoiceLiveAudioFallbackUsage({
            inputAudioBytes: turnInputAudioBytes,
            outputAudioBytes: turnOutputAudioBytes,
            sampleRateIn: config.sampleRateIn,
            sampleRateOut: config.sampleRateOut,
            elapsedSeconds: elapsedSec,
            ensureNonZero: true,
          }),
        )
      }
      turnInputAudioBytes = 0
      turnOutputAudioBytes = 0
      turnHadClientText = false
      sawUsageMetadataThisTurn = false
      lastTurnBoundaryMs = nowMs
      callbacks?.onMessage({ type: 'turn_complete' })
    }
  }

  return {
    connect(cbs: VoiceLiveAdapterCallbacks): Promise<void> {
      callbacks = cbs
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('Voice live adapter already closed'))
          return
        }
        const headers: Record<string, string> = {
          'x-goog-api-key': config.apiKey,
        }
        const sock = options.createWebSocket
          ? options.createWebSocket(config.baseUrl, headers)
          : new WebSocket(config.baseUrl, { headers })
        ws = sock

        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try {
            sock.close()
          } catch {
            // ignore
          }
          reject(new Error('Upstream Gemini Live connection timed out'))
        }, connectTimeoutMs)
        timer.unref?.()

        sock.once('open', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          connectedAtMs = Date.now()
          lastTurnBoundaryMs = connectedAtMs
          const modelResource = config.model.startsWith('models/')
            ? config.model
            : `models/${config.model}`
          const generationConfig: Record<string, unknown> = {
            responseModalities: ['AUDIO'],
          }
          if (config.voiceName?.trim()) {
            generationConfig.speechConfig = {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: config.voiceName.trim() },
              },
            }
          }
          sendJson({
            setup: {
              model: modelResource,
              generationConfig,
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              systemInstruction: {
                parts: [{ text: config.systemInstruction }],
              },
            },
          })
          resolve()
        })

        sock.on('message', (data) => handleUpstreamMessage(data))

        sock.on('error', (err) => {
          const safeMsg = sanitizeAsrErrorText(
            err instanceof Error ? err.message : String(err),
            secretsToScrub,
          )
          if (!settled) {
            settled = true
            clearTimeout(timer)
            reject(new Error(safeMsg || 'upstream_ws_error'))
            return
          }
          emitError('upstream_ws_error', safeMsg)
        })

        sock.on('close', (_code, reasonBuf) => {
          clearTimeout(timer)
          const reason = sanitizeAsrErrorText(
            Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf ?? ''),
            secretsToScrub,
          )
          if (!settled) {
            settled = true
            reject(new Error(reason || 'upstream_closed_before_open'))
            return
          }
          if (!closed) {
            closed = true
            callbacks?.onClose(reason || 'upstream_closed')
          }
        })
      })
    },

    sendAudioPcm16(base64Pcm16: string, mimeType?: string): void {
      if (!base64Pcm16) return
      const bytes = Buffer.byteLength(base64Pcm16, 'base64')
      totalInputAudioBytes += bytes
      turnInputAudioBytes += bytes
      sendJson({
        realtimeInput: {
          audio: {
            mimeType: mimeType?.trim() || `audio/pcm;rate=${config.sampleRateIn}`,
            data: base64Pcm16,
          },
        },
      })
    },

    sendText(text: string): void {
      const trimmed = text.trim()
      if (!trimmed) return
      turnHadClientText = true
      sendJson({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text: trimmed }] }],
          turnComplete: true,
        },
      })
    },

    endTurn(): void {
      sendJson({
        realtimeInput: {
          audioStreamEnd: true,
        },
      })
    },

    interrupt(): void {
      sendJson({
        clientContent: {
          turns: [],
          turnComplete: false,
        },
      })
    },

    close(reason?: string): void {
      if (closed) return
      closed = true
      try {
        ws?.close(1000, reason?.slice(0, 120) || 'client_closed')
      } catch {
        // ignore
      }
      ws = null
    },

    getAudioStats,
  }
}
