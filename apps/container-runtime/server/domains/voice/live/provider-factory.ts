// Provider registry for realtime duplex voice (`VOICE_LIVE_PROVIDER=gemini | moss_live`).
import { HttpError } from '../../../errors.ts'
import { createGeminiLiveAdapter } from './gemini-live-adapter.ts'
import type { VoiceLiveSessionConfig, VoiceLiveUpstreamAdapter } from './types.ts'

export function createVoiceLiveUpstreamAdapter(
  config: VoiceLiveSessionConfig,
): VoiceLiveUpstreamAdapter {
  if (config.provider === 'gemini') {
    return createGeminiLiveAdapter(config)
  }
  if (config.provider === 'moss_live') {
    throw new HttpError(
      503,
      'voice_live_provider_not_implemented',
      'MOSS-Live provider adapter is not yet enabled on this runtime',
    )
  }
  throw new HttpError(
    503,
    'voice_live_provider_unsupported',
    `Unsupported voice live provider: ${String(config.provider)}`,
  )
}
