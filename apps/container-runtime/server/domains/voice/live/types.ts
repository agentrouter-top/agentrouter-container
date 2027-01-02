// Provider-agnostic realtime duplex voice contract (`VOICE_LIVE_PROVIDER=gemini | moss_live`).
// Adding a new upstream provider implements `VoiceLiveUpstreamAdapter` ONLY — zero changes
// required in HTTP/WS routes, auth, access gate, billing, or frontend `desk-web`.
import type { VoiceLiveProviderKind } from '../../../config/types.ts'

export const VOICE_LIVE_DEFAULT_SAMPLE_RATE_IN = 16_000
export const VOICE_LIVE_DEFAULT_SAMPLE_RATE_OUT = 24_000

// ---- Normalized Client -> Server WebSocket Messages ----------------------------------------------------

export type VoiceLiveClientMessage =
  | { type: 'audio'; data: string; mimeType?: string }
  | { type: 'text'; text: string }
  | { type: 'end_turn' }
  | { type: 'interrupt' }
  | { type: 'close' }

// ---- Normalized Server -> Client WebSocket Messages ----------------------------------------------------

export type VoiceLiveServerMessage =
  | {
      type: 'ready'
      sessionId: string
      sampleRateIn: number
      sampleRateOut: number
      model: string
      provider: VoiceLiveProviderKind
    }
  | {
      type: 'audio'
      data: string
      mimeType: string
    }
  | {
      type: 'transcript'
      role: 'user' | 'assistant'
      text: string
      final?: boolean
    }
  | { type: 'interrupted' }
  | { type: 'turn_complete' }
  | { type: 'error'; code: string; message: string }

export type VoiceLiveUsageSource = 'usage_metadata' | 'audio_fallback'

export interface VoiceLiveUsageDelta {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  totalTokens: number
  source: VoiceLiveUsageSource
  inputAudioBytes?: number
  outputAudioBytes?: number
  inputAudioSeconds?: number
  outputAudioSeconds?: number
  elapsedSeconds?: number
}

export interface VoiceLiveAudioStats {
  inputAudioBytes: number
  outputAudioBytes: number
  inputAudioSeconds: number
  outputAudioSeconds: number
  elapsedSeconds: number
}

export interface VoiceLiveSessionConfig {
  sessionId: string
  projectId: string
  projectTitle: string
  subject: string
  provider: VoiceLiveProviderKind
  baseUrl: string
  apiKey: string
  model: string
  systemInstruction: string
  voiceName?: string
  sampleRateIn: number
  sampleRateOut: number
}

export interface VoiceLiveAdapterCallbacks {
  onMessage: (msg: VoiceLiveServerMessage) => void
  onUsage?: (usage: VoiceLiveUsageDelta) => void
  onClose: (reason?: string) => void
}

export interface VoiceLiveUpstreamAdapter {
  connect(callbacks: VoiceLiveAdapterCallbacks): Promise<void>
  sendAudioPcm16(base64Pcm16: string, mimeType?: string): void
  sendText(text: string): void
  endTurn(): void
  interrupt(): void
  close(reason?: string): void
  getAudioStats?: () => VoiceLiveAudioStats
}

export type VoiceLiveAdapterFactory = (
  config: VoiceLiveSessionConfig,
) => VoiceLiveUpstreamAdapter
