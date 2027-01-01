// Google Gemini Live (`BidiGenerateContent`) upstream adapter implementing `VoiceLiveUpstreamAdapter`.
// Authenticates strictly via `x-goog-api-key` WebSocket upgrade header (NEVER in URL query string)
// and scrubs any secret tokens before surfacing errors to downstream clients.
import WebSocket, { type RawData } from 'ws'
import { sanitizeAsrErrorText } from '../asr-client.ts'
import type {
  VoiceLiveAdapterCallbacks,
  VoiceLiveSessionConfig,
  VoiceLiveUpstreamAdapter,
} from './types.ts'

export interface GeminiLiveAdapterOptions {
  createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket
  connectTimeoutMs?: number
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
  let ws: WebSocket | null = null
  let callbacks: VoiceLiveAdapterCallbacks | null = null
  let readySent = false
  let closed = false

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
      return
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
  }
}
