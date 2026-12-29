// Virtual JS bundle specs and shared host-singleton bridge plugin for on-demand esbuild bundling.

import path from 'node:path'

export const VIRTUAL_JS_BUNDLES = new Set([
  'app.bundle.js',
  'hero-3d-studio.bundle.js',
  'starter-templates.bundle.js',
  'sheet-canvas-viewer.bundle.js',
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

export interface LazyBundleSpec {
  readonly bundleName: string
  readonly entryRel: string
  readonly useHostBridge: boolean
  readonly externalizeVendor?: boolean
  readonly moduleRedirects?: Readonly<Record<string, string>>
}

export const LAZY_BUNDLE_SPECS: readonly LazyBundleSpec[] = [
  { bundleName: 'hero-3d-studio.bundle.js', entryRel: 'modules/hero-3d-studio.js', useHostBridge: false },
  { bundleName: 'starter-templates.bundle.js', entryRel: 'modules/templates.js', useHostBridge: false },
  {
    bundleName: 'sheet-canvas-viewer.bundle.js',
    entryRel: 'sheet-canvas-viewer.js',
    useHostBridge: false,
    externalizeVendor: true,
    moduleRedirects: {
      'modules/workspace-canvas.js': 'modules/workspace-canvas/canvas-registry-core.js',
    },
  },
  { bundleName: 'v5-meetings.bundle.js', entryRel: 'features/v5-meetings/index.js', useHostBridge: true },
  { bundleName: 'v5-doc-governance.bundle.js', entryRel: 'features/v5-doc-governance/index.js', useHostBridge: true },
]

export function createLazyModuleRedirectPlugin(
  realWebDir: string,
  redirects: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return {
    name: 'xuzhang-lazy-module-redirect',
    setup(b: {
      onResolve: (
        opts: { filter: RegExp },
        cb: (args: { path: string; resolveDir?: string }) => { path: string } | null,
      ) => void
    }) {
      b.onResolve({ filter: /^./ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = path.resolve(args.resolveDir, args.path)
        const rel = path.relative(realWebDir, candidate).replace(/\\/g, '/')
        const target = Object.prototype.hasOwnProperty.call(redirects, rel) ? redirects[rel] : undefined
        if (!target) return null
        return { path: path.join(realWebDir, ...target.split('/')) }
      })
    },
  }
}

export function createLazyVendorExternalPlugin(
  realWebDir: string,
  vendorDigests: ReadonlyMap<string, string>,
): Record<string, unknown> {
  return {
    name: 'xuzhang-lazy-vendor-externals',
    setup(b: {
      onResolve: (
        opts: { filter: RegExp },
        cb: (args: { path: string; resolveDir?: string }) => { path: string; external: boolean } | null,
      ) => void
    }) {
      b.onResolve({ filter: /^./ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = path.resolve(args.resolveDir, args.path)
        const rel = path.relative(realWebDir, candidate).replace(/\\/g, '/')
        if (!rel.startsWith('vendor/')) return null
        const vendorDigest = vendorDigests.get(rel)
        const suffix = vendorDigest ? `?v=${vendorDigest.slice(0, 16)}` : ''
        return { path: `/${rel}${suffix}`, external: true }
      })
    },
  }
}

export function createLazyBundlePlugins(
  realWebDir: string,
  spec: LazyBundleSpec,
  hostBridgePlugin?: Record<string, unknown>,
  vendorDigests?: ReadonlyMap<string, string>,
): Record<string, unknown>[] {
  const plugins: Record<string, unknown>[] = []
  if (spec.useHostBridge) {
    plugins.push(hostBridgePlugin || createLazyHostBridgePlugin(realWebDir))
  }
  if (spec.externalizeVendor) {
    plugins.push(createLazyVendorExternalPlugin(realWebDir, vendorDigests || new Map()))
  }
  if (spec.moduleRedirects && Object.keys(spec.moduleRedirects).length > 0) {
    plugins.push(createLazyModuleRedirectPlugin(realWebDir, spec.moduleRedirects))
  }
  return plugins
}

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
