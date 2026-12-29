#!/usr/bin/env node
// Builds production minified ESM bundles for the Container Runtime Web UI into `web/.dist/`.
// Run from repo root or apps/container-runtime:
//   npm run build:web --workspace apps/container-runtime
//
// Produces:
//   - web/.dist/app.bundle.js               (eager ES modules; heavy viewers, 3D hero, templates, meetings & doc-governance stay lazy)
//   - web/.dist/hero-3d-studio.bundle.js    (lazy 3D Storefront Hero + Three.js)
//   - web/.dist/starter-templates.bundle.js (lazy Starter Templates gallery)
//   - web/.dist/sheet-canvas-viewer.bundle.js (lazy Sheet & Financial Reconciliation Canvas Viewer)
//   - web/.dist/v5-meetings.bundle.js       (lazy M3-B Meeting Capture studio deck + 60m PCM audio engine + IDB spool)
//   - web/.dist/v5-doc-governance.bundle.js (lazy 3-Tab Document Governance & CI drawer)
//   - web/.dist/manifest.json               (content hashes, byte sizes, and source input lists for server/http.ts)

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const defaultWebDir = path.resolve(__dirname, '..', 'web')

const HOST_BRIDGE_NAMESPACE = 'xuzhang-bridge'

// Host-owned singletons & shared utilities exposed on `globalThis.__xuzhangLazyHostBridge` by `app.bundle.js`.
// Bridging these avoids duplicating mutable singletons (`state`, `voice-mic-devices`) across separate ESM bundles.
const HOST_BRIDGE_MODULES = {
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

const LAZY_BUNDLE_SPECS = [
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

function sha256Hex24(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 24)
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function createLazyModuleRedirectPlugin(resolvedWebDir, redirects) {
  return {
    name: 'xuzhang-lazy-module-redirect',
    setup(b) {
      b.onResolve({ filter: /^./ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = path.resolve(args.resolveDir, args.path)
        const rel = path.relative(resolvedWebDir, candidate).replace(/\\/g, '/')
        if (!Object.prototype.hasOwnProperty.call(redirects, rel)) return null
        return { path: path.join(resolvedWebDir, ...redirects[rel].split('/')) }
      })
    },
  }
}

function createLazyVendorExternalPlugin(resolvedWebDir, vendorDigests) {
  return {
    name: 'xuzhang-lazy-vendor-externals',
    setup(b) {
      b.onResolve({ filter: /^./ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = path.resolve(args.resolveDir, args.path)
        const rel = path.relative(resolvedWebDir, candidate).replace(/\\/g, '/')
        if (!rel.startsWith('vendor/')) return null
        const vendorDigest = vendorDigests.get(rel)
        const suffix = vendorDigest ? `?v=${vendorDigest.slice(0, 16)}` : ''
        return { path: `/${rel}${suffix}`, external: true }
      })
    },
  }
}

function createLazyBundlePlugins(resolvedWebDir, spec, hostBridgePlugin, vendorDigests) {
  const plugins = []
  if (spec.useHostBridge) plugins.push(hostBridgePlugin)
  if (spec.externalizeVendor) plugins.push(createLazyVendorExternalPlugin(resolvedWebDir, vendorDigests))
  if (spec.moduleRedirects && Object.keys(spec.moduleRedirects).length > 0) {
    plugins.push(createLazyModuleRedirectPlugin(resolvedWebDir, spec.moduleRedirects))
  }
  return plugins
}

function createLazyHostBridgePlugin(resolvedWebDir) {
  return {
    name: 'xuzhang-lazy-host-bridge',
    setup(b) {
      b.onResolve({ filter: /^\./ }, (args) => {
        if (!args.resolveDir) return null
        const candidate = path.resolve(args.resolveDir, args.path)
        const rel = path.relative(resolvedWebDir, candidate).replace(/\\/g, '/')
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

async function hashVendorFiles(webDir) {
  const vendorDir = path.join(webDir, 'vendor')
  const digests = new Map()
  if (!existsSync(vendorDir)) return digests

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        const rel = path.relative(webDir, full).replace(/\\/g, '/')
        const buf = await readFile(full)
        digests.set(rel, sha256Hex24(buf))
      }
    }
  }

  await walk(vendorDir)
  return digests
}

function normalizeMetaInputs(metafile, webDir) {
  if (!metafile?.inputs) return []
  return Object.keys(metafile.inputs)
    .filter((p) => !p.startsWith(`${HOST_BRIDGE_NAMESPACE}:`))
    .map((p) => path.relative(webDir, path.resolve(p)).replace(/\\/g, '/'))
    .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel))
    .sort()
}

function rewriteBundledVendorWorkerUrls(rawBuffer, vendorDigests) {
  const workerDigest = vendorDigests.get('vendor/pdfjs/pdf.worker.min.mjs')
  if (!workerDigest) return rawBuffer
  const versioned = `/vendor/pdfjs/pdf.worker.min.mjs?v=${workerDigest.slice(0, 16)}`
  const rewritten = rawBuffer
    .toString('utf8')
    .replace(
      /(["'])\/vendor\/pdfjs\/pdf\.worker\.min\.mjs(?:\?[^"']*)?\1/g,
      `$1${versioned}$1`,
    )
  return Buffer.from(rewritten, 'utf8')
}

/**
 * Build production minified ESM bundles into `<webDir>/.dist/`.
 * Keeps heavy document viewers (Tiptap, docx-preview, PDF.js), 3D Hero, Starter Templates,
 * Meeting Capture, and Document Governance strictly lazy-loaded with content-hashed `?v=` URLs.
 */
export async function buildWebBundles(webDir = defaultWebDir, options = {}) {
  const resolvedWebDir = path.resolve(webDir)
  const distDir = path.join(resolvedWebDir, '.dist')
  const appEntry = path.join(resolvedWebDir, 'app.js')
  if (!existsSync(appEntry)) {
    throw new Error(`Web entrypoint not found: ${appEntry}`)
  }

  await rm(distDir, { recursive: true, force: true })
  await mkdir(distDir, { recursive: true })

  const vendorDigests = await hashVendorFiles(resolvedWebDir)
  const bundles = {}
  const lazyExternalsByEntry = new Map()
  const hostBridgePlugin = createLazyHostBridgePlugin(resolvedWebDir)

  // 1. Optional lazy feature & asset bundles
  for (const spec of LAZY_BUNDLE_SPECS) {
    const entryPath = path.join(resolvedWebDir, ...spec.entryRel.split('/'))
    if (!existsSync(entryPath)) continue
    const bundlePlugins = createLazyBundlePlugins(resolvedWebDir, spec, hostBridgePlugin, vendorDigests)
    const res = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      sourcemap: false,
      legalComments: 'none',
      write: false,
      metafile: true,
      ...(bundlePlugins.length > 0 ? { plugins: bundlePlugins } : {}),
    })
    const buf = Buffer.from(res.outputFiles[0].contents)
    const gz = gzipSync(buf, { level: 6 })
    const digest = sha256Hex24(buf)
    await writeFile(path.join(distDir, spec.bundleName), buf)
    bundles[spec.bundleName] = {
      entry: spec.entryRel,
      file: `.dist/${spec.bundleName}`,
      digest,
      bytes: buf.byteLength,
      gzipBytes: gz.byteLength,
      inputs: normalizeMetaInputs(res.metafile, resolvedWebDir),
    }
    lazyExternalsByEntry.set(spec.entryRel, `/${spec.bundleName}?v=${digest.slice(0, 16)}`)
  }

  // 2. Primary application ESM bundle (bundles eager local modules; externalizes lazy bundles & heavy viewers)
  const appResult = await build({
    entryPoints: [appEntry],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    write: false,
    metafile: true,
    plugins: [
      {
        name: 'container-web-lazy-externals',
        setup(b) {
          b.onResolve({ filter: /^\./ }, (args) => {
            if (!args.resolveDir) return null
            const candidate = path.resolve(args.resolveDir, args.path)
            const rel = path.relative(resolvedWebDir, candidate).replace(/\\/g, '/')
            if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null

            const lazyUrl = lazyExternalsByEntry.get(rel)
            if (lazyUrl) return { path: lazyUrl, external: true }

            if (rel.startsWith('vendor/')) {
              const vendorDigest = vendorDigests.get(rel)
              const suffix = vendorDigest ? `?v=${vendorDigest.slice(0, 16)}` : ''
              return { path: `/${rel}${suffix}`, external: true }
            }
            return null
          })
        },
      },
    ],
  })

  const appBuf = rewriteBundledVendorWorkerUrls(
    Buffer.from(appResult.outputFiles[0].contents),
    vendorDigests,
  )
  const appGz = gzipSync(appBuf, { level: 6 })
  const appDigest = sha256Hex24(appBuf)
  await writeFile(path.join(distDir, 'app.bundle.js'), appBuf)
  bundles['app.bundle.js'] = {
    entry: 'app.js',
    file: '.dist/app.bundle.js',
    digest: appDigest,
    bytes: appBuf.byteLength,
    gzipBytes: appGz.byteLength,
    inputs: normalizeMetaInputs(appResult.metafile, resolvedWebDir),
  }

  const manifest = {
    version: 1,
    builtAt: new Date().toISOString(),
    bundles,
  }
  await writeFile(path.join(distDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  if (!options.silent) {
    console.log(`Built production web bundles in ${path.relative(process.cwd(), distDir)}:`)
    for (const [name, info] of Object.entries(bundles)) {
      console.log(
        `  - ${name} (${info.inputs.length} modules -> ${formatSize(info.bytes)} raw, ${formatSize(info.gzipBytes)} gzip, digest=${info.digest.slice(0, 16)})`,
      )
    }
  }

  return manifest
}

const isCli =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isCli) {
  const customWebDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultWebDir
  buildWebBundles(customWebDir).catch((err) => {
    console.error('Failed to build web bundles:', err)
    process.exit(1)
  })
}
