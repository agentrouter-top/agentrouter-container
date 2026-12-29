// Shared Host Runtime Bridge & Lightweight Pill Helpers for lazy-loaded V5 feature bundles.
// Exposes live host singletons (`state`, `apiFetch`, `voice-mic-devices`, `voice-pcm-capture`)
// on `globalThis.__xuzhangLazyHostBridge` so separate ESM bundles share 100% live state.

import { apiFetch, generateIdempotencyKey } from '../modules/api.js'
import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../modules/state.js'
import { svgEl } from './v5-extras/dom-utils.js'
import {
  analyzeSpeechVsHumSignal,
  formatHumSuspectedToast,
  getMeetingMicState,
  getPreferredMicDeviceId,
  listAudioInputDevices,
  publishMeetingMicState,
  registerMeetingMicSwitcher,
  requestMeetingMicSwitch,
  resolveActiveTrackDeviceInfo,
  setPreferredMicDeviceId,
  subscribeMeetingMicState,
} from './v5-stream/voice-mic-devices.js'
import {
  acquireVoiceMediaStream,
  closeAudioContextSafely,
  computeByteTimeDomainRms,
  computeRmsAndPeak,
  encodePcmWav16kMono,
  normalizeMeterLevel,
  PCM_TARGET_SAMPLE_RATE,
  prewarmAudioContext,
  SILENT_MIC_PEAK_RMS,
  stopMediaStreamTracks,
} from './v5-stream/voice-pcm-capture.js'

export const V5_LAZY_HOST_BRIDGE_KEY = '__xuzhangLazyHostBridge'

export const TELEMETRY_ONLY_KINDS = new Set([
  'turn_trace',
  'process_event',
  'background_tasks',
  'studio_status',
  'coordinator_receipt',
  'text',
])

const MIC_ICON_PATHS = [
  'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z',
  'M19 10v2a7 7 0 0 1-14 0v-2',
  'M12 19v3',
  'M8 22h8',
]

export function ensureV5LazyHostBridge(win = null) {
  const bridge = {
    state: { state, getPreviewProject, getPreviewProjectId, getPreviewFiles },
    api: { apiFetch, generateIdempotencyKey },
    voiceMicDevices: {
      analyzeSpeechVsHumSignal,
      formatHumSuspectedToast,
      getMeetingMicState,
      getPreferredMicDeviceId,
      listAudioInputDevices,
      publishMeetingMicState,
      registerMeetingMicSwitcher,
      requestMeetingMicSwitch,
      resolveActiveTrackDeviceInfo,
      setPreferredMicDeviceId,
      subscribeMeetingMicState,
    },
    voicePcmCapture: {
      acquireVoiceMediaStream,
      closeAudioContextSafely,
      computeByteTimeDomainRms,
      computeRmsAndPeak,
      encodePcmWav16kMono,
      normalizeMeterLevel,
      PCM_TARGET_SAMPLE_RATE,
      prewarmAudioContext,
      SILENT_MIC_PEAK_RMS,
      stopMediaStreamTracks,
    },
  }
  globalThis[V5_LAZY_HOST_BRIDGE_KEY] = bridge
  if (win && win !== globalThis) {
    try {
      win[V5_LAZY_HOST_BRIDGE_KEY] = bridge
    } catch {
      // ignore non-extensible mock window
    }
  }
  return bridge
}

export function deriveDocGovernancePillStatusLight(snapshot) {
  if (!snapshot) return { tone: 'neutral', label: '文档质检', shortLabel: '待配置' }
  const run = snapshot.lastCiRun
  if (run) {
    const errors = Number(run.errorCount ?? run.summary?.errors ?? 0) || 0
    const warnings = Number(run.warnCount ?? run.summary?.warnings ?? 0) || 0
    if (errors > 0) return { tone: 'error', label: `${errors} 项阻断`, shortLabel: `${errors} 项阻断` }
    if (warnings > 0) return { tone: 'warn', label: `${warnings} 项告警`, shortLabel: `${warnings} 项告警` }
    return { tone: 'pass', label: '质检通过', shortLabel: '质检通过' }
  }
  if (snapshot.configured?.docCi || snapshot.configured?.audiencePersona) {
    return { tone: 'indigo', label: '质检已配置', shortLabel: '已配置' }
  }
  return { tone: 'neutral', label: '质检待配置', shortLabel: '待配置' }
}

export function createMeetingMicIconSvg(doc) {
  return svgEl(
    'svg',
    {
      width: '12',
      height: '12',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.8',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    MIC_ICON_PATHS.map((d) => svgEl('path', { d }, [], doc)),
    doc,
  )
}

export function resolveCurrentRepoProjectId() {
  return String(getPreviewProjectId(state) || getPreviewProject(state)?.id || '').trim()
}

export function isRepoContextActive() {
  return state.activeSpace === 'repo' && Boolean(resolveCurrentRepoProjectId())
}
