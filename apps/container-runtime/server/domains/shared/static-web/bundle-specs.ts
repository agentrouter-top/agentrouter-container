// Virtual JS bundle specs and shared host-singleton bridge plugin for on-demand esbuild bundling.

import path from 'node:path'

export const VIRTUAL_JS_BUNDLES = new Set([
  'app.bundle.js',
  'hero-3d-studio.bundle.js',
  'starter-templates.bundle.js',
  'v5-meetings.bundle.js',
  'v5-doc-governance.bundle.js',
])

export const HOST_BRIDGE_NAMESPACE = 'xuzhang-bridge'

export const HOST_BRIDGE_MODULES: Record<string, { key: string; exports: string[] }> = {
  'modules/state.js': {
    key: 'state',
    exports: ['state', 'getPreviewProject', 'getPreviewProjectId', 'getPreviewFiles'],
  },
  'modules/api.js': {
    key: 'api',
    exports: ['apiFetch', 'generateIdempotencyKey'],
  },
  'features/v5-stream/voice-mic-devices.js': {
    key: 'voiceMicDevices',
    exports: [
      'analyzeSpeechVsHumSignal',
      'formatHumSuspectedToast',
      'getMeetingMicState',
      'getPreferredMicDeviceId',
      'listAudioInputDevices',
      'publishMeetingMicState',
      'registerMeetingMicSwitcher',
      'requestMeetingMicSwitch',
      'resolveActiveTrackDeviceInfo',
      'setPreferredMicDeviceId',
      'subscribeMeetingMicState',
    ],
  },
  'features/v5-stream/voice-pcm-capture.js': {
    key: 'voicePcmCapture',
    exports: [
      'acquireVoiceMediaStream',
      'closeAudioContextSafely',
      'computeByteTimeDomainRms',
      'computeRmsAndPeak',
      'encodePcmWav16kMono',
      'normalizeMeterLevel',
      'PCM_TARGET_SAMPLE_RATE',
      'prewarmAudioContext',
      'SILENT_MIC_PEAK_RMS',
      'stopMediaStreamTracks',
    ],
  },
}

export const LAZY_BUNDLE_SPECS = [
  { bundleName: 'hero-3d-studio.bundle.js', entryRel: 'modules/hero-3d-studio.js', useHostBridge: false },
  { bundleName: 'starter-templates.bundle.js', entryRel: 'modules/templates.js', useHostBridge: false },
  { bundleName: 'v5-meetings.bundle.js', entryRel: 'features/v5-meetings/index.js', useHostBridge: true },
  { bundleName: 'v5-doc-governance.bundle.js', entryRel: 'features/v5-doc-governance/index.js', useHostBridge: true },
] as const

export function createLazyHostBridgePlugin(realWebDir: string): Record<string, unknown> {
  return {
    name: 'xuzhang-lazy-host-bridge',
    setup(b: {
      onResolve: (
        opts: { filter: RegExp },
        cb: (args: { path: string; resolveDir?: string }) => { path: string; namespace: string } | null,
      ) => void
      onLoad: (
        opts: { filter: RegExp; namespace: string },
        cb: (args: { path: string }) => { contents: string; loader: string } | null,
      ) => void
    }) {
      b.onResolve({ filter: /^\./ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = path.resolve(args.resolveDir, args.path)
        const rel = path.relative(realWebDir, candidate).replace(/\\/g, '/')
        if (!Object.prototype.hasOwnProperty.call(HOST_BRIDGE_MODULES, rel)) return null
        return { path: rel, namespace: HOST_BRIDGE_NAMESPACE }
      })
      b.onLoad({ filter: /.*/, namespace: HOST_BRIDGE_NAMESPACE }, (args) => {
        const spec = HOST_BRIDGE_MODULES[args.path]
        if (!spec) return null
        const contents =
          `const _b = globalThis.__xuzhangLazyHostBridge && globalThis.__xuzhangLazyHostBridge.${spec.key};\n` +
          `if (!_b) throw new Error('XuZhang lazy host bridge unavailable: ${spec.key}');\n` +
          `export const { ${spec.exports.join(', ')} } = _b;\n`
        return { contents, loader: 'js' }
      })
    },
  }
}
