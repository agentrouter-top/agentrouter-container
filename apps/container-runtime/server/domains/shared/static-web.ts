// Hardened Static Web UI Serving, Pre-built / On-demand ES Module JS Bundler
// (`/app.bundle.js`, `/hero-3d-studio.bundle.js`), Universal Gzip + Strong ETag + 304,
// and Content-Hashed Immutable Caching.
import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import { staticMimeType } from '../../routes/helpers.ts'
import {
  areTrackedFilesFresh,
  getOrBuildStylesCssBundle,
  isWithinRoot,
  makeCompressedPayload,
  sha256Hex24,
  type CachedCompressedPayload,
  type TrackedFile,
} from './css-bundler.ts'

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'

const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.svg',
  '.map',
  '.txt',
])

const VIRTUAL_JS_BUNDLES = new Set([
  'app.bundle.js',
  'hero-3d-studio.bundle.js',
  'starter-templates.bundle.js',
  'v5-meetings.bundle.js',
  'v5-doc-governance.bundle.js',
])

const HOST_BRIDGE_NAMESPACE = 'xuzhang-bridge'

const HOST_BRIDGE_MODULES: Record<string, { key: string; exports: string[] }> = {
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
  { bundleName: 'v5-meetings.bundle.js', entryRel: 'features/v5-meetings/index.js', useHostBridge: true },
  { bundleName: 'v5-doc-governance.bundle.js', entryRel: 'features/v5-doc-governance/index.js', useHostBridge: true },
] as const

interface CachedStaticAsset extends CachedCompressedPayload {
  mtimeMs: number
  size: number
}

interface CachedJsBundle extends CachedCompressedPayload {
  bundleName: string
  source: 'dist' | 'esbuild'
  distMtimeMs: number | null
  files: TrackedFile[]
}

interface CachedJsBundleSet {
  bundles: Map<string, CachedJsBundle>
  source: 'dist' | 'esbuild'
  manifestMtimeMs: number | null
}

interface CachedIndexHtml extends CachedCompressedPayload {
  key: string
}

interface DistManifestBundleEntry {
  entry?: string
  file?: string
  digest?: string
  inputs?: string[]
}

interface DistManifest {
  version?: number
  bundles?: Record<string, DistManifestBundleEntry>
}

interface EsbuildLike {
  build: (options: Record<string, unknown>) => Promise<{
    outputFiles: Array<{ contents: Uint8Array }>
    metafile?: { inputs?: Record<string, unknown> }
  }>
}

const jsBundleCache = new Map<string, CachedJsBundleSet | null>()
const jsBundleInflight = new Map<string, Promise<CachedJsBundleSet | null>>()

const staticAssetCache = new Map<string, CachedStaticAsset>()
const indexHtmlCache = new Map<string, CachedIndexHtml>()
const runtimeBuildHashCache = new Map<string, string>()

let esbuildLoadAttempted = false
let cachedEsbuild: EsbuildLike | null = null

async function tryReadRawFileDigest(realWebDir: string, relPath: string): Promise<string | null> {
  const candidate = path.join(realWebDir, relPath)
  if (!isWithinRoot(realWebDir, candidate)) return null
  try {
    const realTarget = await realpath(candidate)
    if (!isWithinRoot(realWebDir, realTarget)) return null
    const buf = await readFile(realTarget)
    return sha256Hex24(buf)
  } catch {
    return null
  }
}

/**
 * Computes a stable 16-char hex digest combining the active JS bundle (or `app.js`),
 * `styles.css`, and `fallbackVersion`. Uses pre-built `.dist/manifest.json` + raw
 * SHA-256 reads (zero esbuild/gzip overhead on startup) and is safe even when
 * `webDir` is missing in minimal unit tests.
 */
export async function resolveRuntimeBuildHash(
  webDir: string,
  fallbackVersion: string,
): Promise<string> {
  const safeVersion =
    typeof fallbackVersion === 'string' && fallbackVersion.trim()
      ? fallbackVersion.trim()
      : '0.0.0'
  const rawWebDir = typeof webDir === 'string' ? webDir.trim() : ''
  if (!rawWebDir) {
    return sha256Hex24(Buffer.from(`||${safeVersion}`, 'utf8')).slice(0, 16)
  }

  const resolvedWebDir = path.resolve(rawWebDir)
  const realWebDir = await realpath(resolvedWebDir).catch(() => resolvedWebDir)
  const cacheKey = `${realWebDir}|${safeVersion}`
  const cached = runtimeBuildHashCache.get(cacheKey)
  if (cached) return cached

  let appDigest = jsBundleCache.get(realWebDir)?.bundles.get('app.bundle.js')?.digest ?? ''
  if (!appDigest) {
    try {
      const manifestRaw = await readFile(path.join(realWebDir, '.dist', 'manifest.json'), 'utf8')
      const parsed = JSON.parse(manifestRaw) as DistManifest
      const manifestDigest = parsed?.bundles?.['app.bundle.js']?.digest
      if (typeof manifestDigest === 'string' && manifestDigest.trim()) {
        appDigest = manifestDigest.trim()
      }
    } catch {
      // fall through to raw file digest
    }
  }
  if (!appDigest) {
    appDigest =
      (await tryReadRawFileDigest(realWebDir, path.join('.dist', 'app.bundle.js'))) ??
      (await tryReadRawFileDigest(realWebDir, 'app.js')) ??
      ''
  }

  const stylesDigest = (await tryReadRawFileDigest(realWebDir, 'styles.css')) ?? ''

  const buildHash = sha256Hex24(
    Buffer.from(`${appDigest}|${stylesDigest}|${safeVersion}`, 'utf8'),
  ).slice(0, 16)
  if (runtimeBuildHashCache.size > 32) {
    runtimeBuildHashCache.clear()
  }
  runtimeBuildHashCache.set(cacheKey, buildHash)
  return buildHash
}

// ---- HTTP Negotiation & Compressed Response Helpers ----------------------------------------------------

function acceptsGzipEncoding(req: IncomingMessage): boolean {
  const raw = req.headers['accept-encoding']
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '')
  if (!header) return false
  for (const part of header.split(',')) {
    const segments = part.trim().toLowerCase().split(';')
    const coding = segments[0]?.trim()
    if (coding !== 'gzip') continue
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      const m = segments[i]?.trim().match(/^q\s*=\s*([0-9.]+)$/)
      if (m) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    return q > 0
  }
  return false
}

function matchesIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const ifNoneMatch = req.headers['if-none-match']
  const inm = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch
  if (typeof inm !== 'string' || !inm.trim()) return false
  if (inm.trim() === '*') return true
  return inm
    .split(',')
    .map((t) => t.trim())
    .some((token) => token === etag || token === `W/${etag}`)
}

function matchesVersionToken(reqVersion: string | null | undefined, digest: string): boolean {
  if (!reqVersion) return false
  const clean = reqVersion.trim()
  if (!clean) return false
  return clean === digest || clean === digest.slice(0, 16)
}

export function sendCompressedResponse(
  payload: CachedCompressedPayload,
  contentType: string,
  cacheControl: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  extraHeaders?: Record<string, string>,
): void {
  const useGzip = acceptsGzipEncoding(req)
  const etag = useGzip ? payload.etagGzip : payload.etagRaw

  if (!cacheControl.toLowerCase().includes('no-store') && matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      Vary: 'Accept-Encoding',
      ...(extraHeaders ?? {}),
    })
    res.end()
    return
  }

  const body = useGzip ? payload.gzipBuffer : payload.rawBuffer
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(body.byteLength),
    'Cache-Control': cacheControl,
    ETag: etag,
    Vary: 'Accept-Encoding',
    ...(extraHeaders ?? {}),
  }
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip'
  }
  res.writeHead(200, headers)
  res.end(headOnly ? undefined : body)
}

async function tryLoadEsbuild(): Promise<EsbuildLike | null> {
  if (esbuildLoadAttempted) return cachedEsbuild
  esbuildLoadAttempted = true
  try {
    // Dynamic string specifier keeps production runtime (no devDependencies) zero-coupling
    const pkgName = 'esbuild'
    const mod = (await import(pkgName)) as Partial<EsbuildLike> & { default?: Partial<EsbuildLike> }
    const buildFn = mod.build ?? mod.default?.build
    if (typeof buildFn === 'function') {
      cachedEsbuild = { build: buildFn }
    }
  } catch {
    cachedEsbuild = null
  }
  return cachedEsbuild
}

// ---- Pre-built (.dist) / On-Demand (esbuild) ES Module JS Bundler --------------------------------------

async function collectVendorDigests(realWebDir: string): Promise<Map<string, string>> {
  const vendorDir = path.join(realWebDir, 'vendor')
  const digests = new Map<string, string>()

  async function walk(dir: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        // Hash only (avoid eagerly gzipping ~3MB of lazy vendor bundles during initial app bundle build)
        const existing = staticAssetCache.get(full)
        const digest = existing ? existing.digest : sha256Hex24(await readFile(full))
        const rel = path.relative(realWebDir, full).replace(/\\/g, '/')
        digests.set(rel, digest)
      }
    }
  }

  await walk(vendorDir)
  return digests
}

async function tryLoadPrebuiltJsBundleSet(realWebDir: string): Promise<CachedJsBundleSet | null> {
  const manifestPath = path.join(realWebDir, '.dist', 'manifest.json')
  let manifestStat: Awaited<ReturnType<typeof stat>>
  try {
    manifestStat = await stat(manifestPath)
    if (!manifestStat.isFile()) return null
  } catch {
    return null
  }

  let parsed: DistManifest
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as DistManifest
  } catch {
    return null
  }
  if (!parsed?.bundles || typeof parsed.bundles !== 'object') return null

  const isProd = process.env.NODE_ENV === 'production'
  const bundles = new Map<string, CachedJsBundle>()

  for (const [bundleName, entry] of Object.entries(parsed.bundles)) {
    if (!VIRTUAL_JS_BUNDLES.has(bundleName) || typeof entry?.file !== 'string') continue
    const candidate = path.resolve(realWebDir, entry.file)
    if (!isWithinRoot(realWebDir, candidate)) continue
    let distStat: Awaited<ReturnType<typeof stat>>
    let realDistPath: string
    try {
      distStat = await stat(candidate)
      if (!distStat.isFile()) return null
      realDistPath = await realpath(candidate)
    } catch {
      return null
    }
    if (!isWithinRoot(realWebDir, realDistPath)) continue

    const trackedFiles: TrackedFile[] = [
      { filePath: realDistPath, mtimeMs: distStat.mtimeMs, size: distStat.size },
    ]
    if (!isProd && Array.isArray(entry.inputs)) {
      for (const relInput of entry.inputs) {
        if (typeof relInput !== 'string') continue
        const inputPath = path.resolve(realWebDir, relInput)
        if (!isWithinRoot(realWebDir, inputPath)) continue
        try {
          const inputStat = await stat(inputPath)
          if (!inputStat.isFile()) return null
          // If a source file was modified after `.dist/` was built in local dev/test, rebuild cleanly
          if (inputStat.mtimeMs > distStat.mtimeMs + 500) {
            return null
          }
          trackedFiles.push({
            filePath: inputPath,
            mtimeMs: inputStat.mtimeMs,
            size: inputStat.size,
          })
        } catch {
          return null
        }
      }
    }

    const rawBuffer = await readFile(realDistPath)
    const payload = makeCompressedPayload(rawBuffer)
    bundles.set(bundleName, {
      ...payload,
      bundleName,
      source: 'dist',
      distMtimeMs: distStat.mtimeMs,
      files: trackedFiles,
    })
  }

  if (!bundles.has('app.bundle.js')) return null
  return {
    bundles,
    source: 'dist',
    manifestMtimeMs: manifestStat.mtimeMs,
  }
}

async function trackMetaInputs(
  metafile: { inputs?: Record<string, unknown> } | undefined,
  realWebDir: string,
): Promise<TrackedFile[]> {
  const tracked: TrackedFile[] = []
  if (!metafile?.inputs) return tracked
  const seen = new Set<string>()
  for (const inputKey of Object.keys(metafile.inputs)) {
    if (inputKey.startsWith(`${HOST_BRIDGE_NAMESPACE}:`)) continue
    const resolved = path.resolve(inputKey)
    if (seen.has(resolved) || !isWithinRoot(realWebDir, resolved)) continue
    seen.add(resolved)
    try {
      const info = await stat(resolved)
      if (info.isFile()) {
        tracked.push({ filePath: resolved, mtimeMs: info.mtimeMs, size: info.size })
      }
    } catch {
      // ignore virtual inputs
    }
  }
  return tracked
}

function rewriteBundledVendorWorkerUrls(
  rawBuffer: Buffer,
  vendorDigests: ReadonlyMap<string, string>,
): Buffer {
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

async function tryBuildJsBundleSetOnDemand(
  realWebDir: string,
  existingManifestMtimeMs: number | null,
): Promise<CachedJsBundleSet | null> {
  const appEntry = path.join(realWebDir, 'app.js')
  try {
    const info = await stat(appEntry)
    if (!info.isFile()) return null
  } catch {
    return null
  }

  const esbuild = await tryLoadEsbuild()
  if (!esbuild) return null

  const bundles = new Map<string, CachedJsBundle>()
  const vendorDigests = await collectVendorDigests(realWebDir)

  const lazyExternalsByEntry = new Map<string, string>()
  const hostBridgePlugin = {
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

  // 1. Optional lazy feature & asset bundles
  for (const spec of LAZY_BUNDLE_SPECS) {
    const entryPath = path.join(realWebDir, ...spec.entryRel.split('/'))
    try {
      const entryStat = await stat(entryPath)
      if (!entryStat.isFile()) continue
      const res = await esbuild.build({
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
        ...(spec.useHostBridge ? { plugins: [hostBridgePlugin] } : {}),
      })
      const output = res.outputFiles[0]
      if (!output) continue
      const payload = makeCompressedPayload(Buffer.from(output.contents))
      bundles.set(spec.bundleName, {
        ...payload,
        bundleName: spec.bundleName,
        source: 'esbuild',
        distMtimeMs: null,
        files: await trackMetaInputs(res.metafile, realWebDir),
      })
      lazyExternalsByEntry.set(spec.entryRel, `/${spec.bundleName}?v=${payload.digest.slice(0, 16)}`)
    } catch {
      // optional bundle absent in minimal test webDirs
    }
  }

  // 2. Primary application ESM bundle
  const appRes = await esbuild.build({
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
        setup(b: {
          onResolve: (
            opts: { filter: RegExp },
            cb: (args: { path: string; resolveDir?: string }) => { path: string; external: boolean } | null,
          ) => void
        }) {
          b.onResolve({ filter: /^\./ }, (args) => {
            if (!args.resolveDir) return null
            const candidate = path.resolve(args.resolveDir, args.path)
            const rel = path.relative(realWebDir, candidate).replace(/\\/g, '/')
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

  const appOutput = appRes.outputFiles[0]
  if (!appOutput) return null
  const appPayload = makeCompressedPayload(
    rewriteBundledVendorWorkerUrls(Buffer.from(appOutput.contents), vendorDigests),
  )
  bundles.set('app.bundle.js', {
    ...appPayload,
    bundleName: 'app.bundle.js',
    source: 'esbuild',
    distMtimeMs: null,
    files: await trackMetaInputs(appRes.metafile, realWebDir),
  })

  return {
    bundles,
    source: 'esbuild',
    manifestMtimeMs: existingManifestMtimeMs,
  }
}

async function readDistManifestMtimeMs(realWebDir: string): Promise<number | null> {
  try {
    const manifestStat = await stat(path.join(realWebDir, '.dist', 'manifest.json'))
    return manifestStat.isFile() ? manifestStat.mtimeMs : null
  } catch {
    return null
  }
}

async function isJsBundleSetFresh(realWebDir: string, cached: CachedJsBundleSet): Promise<boolean> {
  if (process.env.NODE_ENV === 'production' && cached.source === 'dist') {
    return true
  }
  const currentManifestMtimeMs = await readDistManifestMtimeMs(realWebDir)
  if (currentManifestMtimeMs !== cached.manifestMtimeMs) {
    return false
  }
  for (const bundle of cached.bundles.values()) {
    if (!(await areTrackedFilesFresh(bundle.files))) return false
  }
  return true
}

async function getOrBuildJsBundleSet(realWebDir: string): Promise<CachedJsBundleSet | null> {
  if (jsBundleCache.has(realWebDir)) {
    const existing = jsBundleCache.get(realWebDir) ?? null
    if (existing && (await isJsBundleSetFresh(realWebDir, existing))) {
      return existing
    }
    if (existing === null) {
      try {
        const info = await stat(path.join(realWebDir, 'app.js'))
        if (!info.isFile()) return null
      } catch {
        return null
      }
    }
  }

  const inflight = jsBundleInflight.get(realWebDir)
  if (inflight) return inflight

  const promise = (async (): Promise<CachedJsBundleSet | null> => {
    const fromDist = await tryLoadPrebuiltJsBundleSet(realWebDir)
    const built =
      fromDist ??
      (await tryBuildJsBundleSetOnDemand(realWebDir, await readDistManifestMtimeMs(realWebDir)))
    if (jsBundleCache.size > 32) {
      jsBundleCache.clear()
    }
    jsBundleCache.set(realWebDir, built)
    return built
  })().finally(() => {
    jsBundleInflight.delete(realWebDir)
  })

  jsBundleInflight.set(realWebDir, promise)
  return promise
}

// ---- Universal Static Asset Compression Cache ----------------------------------------------------------

async function getOrLoadStaticAsset(resolvedFilePath: string): Promise<CachedStaticAsset> {
  const fileStat = await stat(resolvedFilePath)
  if (!fileStat.isFile()) {
    throw new HttpError(404, 'not_found', 'Static asset is not a file')
  }
  const existing = staticAssetCache.get(resolvedFilePath)
  if (existing && existing.mtimeMs === fileStat.mtimeMs && existing.size === fileStat.size) {
    return existing
  }
  const rawBuffer = await readFile(resolvedFilePath)
  const payload = makeCompressedPayload(rawBuffer)
  const entry: CachedStaticAsset = {
    ...payload,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
  }
  if (staticAssetCache.size >= 256) {
    staticAssetCache.clear()
  }
  staticAssetCache.set(resolvedFilePath, entry)
  return entry
}

export async function tryGetStaticDigest(realWebDir: string, relPath: string): Promise<string | null> {
  const candidate = path.join(realWebDir, relPath)
  if (!isWithinRoot(realWebDir, candidate)) return null
  try {
    const realTarget = await realpath(candidate)
    if (!isWithinRoot(realWebDir, realTarget)) return null
    const asset = await getOrLoadStaticAsset(realTarget)
    return asset.digest
  } catch {
    return null
  }
}

// ---- Index HTML Asset Rewriter + Gzipped Responder -----------------------------------------------------

async function serveIndexHtml(
  realWebDir: string,
  realHtmlPath: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  isShareRoute = false,
): Promise<void> {
  const htmlStat = await stat(realHtmlPath)
  if (!htmlStat.isFile()) {
    throw new HttpError(404, 'not_found', 'index.html not found')
  }

  const rawHtml = await readFile(realHtmlPath, 'utf8')
  const hasStylesRef = /href=["']\/styles\.css["']/i.test(rawHtml)
  const hasSheetCssRef = /href=["']\/sheet-canvas\.css["']/i.test(rawHtml)
  const hasAppJsRef = /src=["']\/app\.js["']/i.test(rawHtml)

  let stylesToken = ''
  if (hasStylesRef) {
    try {
      const cssBundle = await getOrBuildStylesCssBundle(realWebDir)
      stylesToken = cssBundle.digest.slice(0, 16)
    } catch {
      stylesToken = ''
    }
  }

  let sheetCssToken = ''
  if (hasSheetCssRef) {
    const digest = await tryGetStaticDigest(realWebDir, 'sheet-canvas.css')
    sheetCssToken = digest ? digest.slice(0, 16) : ''
  }

  let appHref = ''
  let isBundledApp = false
  if (hasAppJsRef) {
    const bundleSet = await getOrBuildJsBundleSet(realWebDir).catch(() => null)
    const appBundle = bundleSet?.bundles.get('app.bundle.js') ?? null
    if (appBundle) {
      appHref = `/app.bundle.js?v=${appBundle.digest.slice(0, 16)}`
      isBundledApp = true
    } else {
      const appDigest = await tryGetStaticDigest(realWebDir, 'app.js')
      appHref = appDigest ? `/app.js?v=${appDigest.slice(0, 16)}` : '/app.js'
    }
  }

  const cacheKey = `${realHtmlPath}|${htmlStat.mtimeMs}|${htmlStat.size}|${stylesToken}|${sheetCssToken}|${appHref}|${isBundledApp ? '1' : '0'}`
  let cached = indexHtmlCache.get(realHtmlPath)
  if (!cached || cached.key !== cacheKey) {
    let rewritten = rawHtml
    if (stylesToken) {
      rewritten = rewritten.replace(
        /(<link\b[^>]*\bhref=)(["'])\/styles\.css\2([^>]*>)/i,
        (_, prefix: string, quote: string, suffix: string) => {
          const stylesTag = `${prefix}${quote}/styles.css?v=${stylesToken}${quote}${suffix}`
          if (isBundledApp && appHref) {
            return `${stylesTag}\n  <link rel="modulepreload" href="${appHref}" />`
          }
          return stylesTag
        },
      )
    }
    if (sheetCssToken) {
      rewritten = rewritten.replace(
        /(href=)(["'])\/sheet-canvas\.css\2/i,
        `$1$2/sheet-canvas.css?v=${sheetCssToken}$2`,
      )
    }
    if (appHref) {
      rewritten = rewritten.replace(/(src=)(["'])\/app\.js\2/i, `$1$2${appHref}$2`)
    }

    const payload = makeCompressedPayload(Buffer.from(rewritten, 'utf8'))
    cached = { ...payload, key: cacheKey }
    if (indexHtmlCache.size > 32) {
      indexHtmlCache.clear()
    }
    indexHtmlCache.set(realHtmlPath, cached)
  }

  // index.html MUST remain `no-cache` so new deployments activate immediately while versioned assets are immutable.
  // Public `/share/*` routes enforce `private, no-store` + `X-Robots-Tag: noindex, nofollow` + `Referrer-Policy: no-referrer`.
  if (isShareRoute) {
    sendCompressedResponse(cached, 'text/html; charset=utf-8', 'private, no-store', headOnly, req, res, {
      Pragma: 'no-cache',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    return
  }
  sendCompressedResponse(cached, 'text/html; charset=utf-8', 'no-cache', headOnly, req, res)
}

// ---- Main Static Web Entrypoint ------------------------------------------------------------------------

function resolveCacheControl(
  cleanRel: string,
  targetPath: string,
  digest: string | null,
  reqVersion: string | null,
): string {
  if (cleanRel === 'index.html') return 'no-cache'
  if (digest && matchesVersionToken(reqVersion, digest)) {
    return IMMUTABLE_CACHE_CONTROL
  }
  const isVendorAsset = cleanRel.startsWith('vendor/') && /\.(js|mjs|wasm)$/i.test(targetPath)
  if (isVendorAsset) return 'public, max-age=86400'
  const isMediaAsset = /\.(webp|png|jpe?g|gif|avif|svg|ico|woff2?)$/i.test(targetPath)
  if (isMediaAsset) return 'public, max-age=3600'
  return 'no-cache'
}

export async function serveStaticWeb(
  webDir: string,
  pathname: string,
  rawReqPath: string,
  reqVersion: string | null,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let decodedRaw: string
  let decodedPath: string
  try {
    decodedRaw = decodeURIComponent(rawReqPath)
    decodedPath = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, 'invalid_path', 'Malformed static asset path')
  }
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedRaw.includes('\0') ||
    decodedRaw.includes('\\') ||
    decodedRaw.split('/').some((seg) => seg === '..') ||
    decodedPath.split('/').some((seg) => seg === '..')
  ) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  const cleanRel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  if (/^[A-Za-z]:/.test(cleanRel)) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  // Never expose internal build artifacts directory (`/.dist/*`) directly
  if (cleanRel.split('/').some((seg) => seg === '.dist')) {
    throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
  }

  const resolvedWebDir = path.resolve(webDir)
  let targetPath = path.resolve(resolvedWebDir, cleanRel)

  if (!isWithinRoot(resolvedWebDir, targetPath)) {
    throw new HttpError(403, 'forbidden', 'Invalid static asset path')
  }
  if (targetPath === resolvedWebDir) {
    targetPath = path.join(resolvedWebDir, 'index.html')
  }

  const realWebDir = await realpath(resolvedWebDir).catch(() => resolvedWebDir)

  // 1. Virtual 63-to-1 bundled `/styles.css`
  if (cleanRel === 'styles.css') {
    const bundle = await getOrBuildStylesCssBundle(realWebDir)
    const cacheControl = matchesVersionToken(reqVersion, bundle.digest)
      ? IMMUTABLE_CACHE_CONTROL
      : 'no-cache'
    sendCompressedResponse(bundle, 'text/css; charset=utf-8', cacheControl, headOnly, req, res)
    return
  }

  // 2. Virtual bundled JS entrypoints (`/app.bundle.js`, `/hero-3d-studio.bundle.js`)
  if (VIRTUAL_JS_BUNDLES.has(cleanRel)) {
    const bundleSet = await getOrBuildJsBundleSet(realWebDir)
    const jsBundle = bundleSet?.bundles.get(cleanRel) ?? null
    if (!jsBundle) {
      throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
    }
    const cacheControl = matchesVersionToken(reqVersion, jsBundle.digest)
      ? IMMUTABLE_CACHE_CONTROL
      : 'no-cache'
    sendCompressedResponse(
      jsBundle,
      'application/javascript; charset=utf-8',
      cacheControl,
      headOnly,
      req,
      res,
    )
    return
  }

  // 3. Regular static file resolution + SPA fallback to `index.html`
  let fileStat: Awaited<ReturnType<typeof stat>>
  let resolvedFilePath: string
  let effectiveRel = cleanRel
  const isSpaShareRoute = cleanRel === 'share' || cleanRel.startsWith('share/')
  try {
    const info = await stat(targetPath)
    if (!info.isFile()) {
      throw new Error('not_a_file')
    }
    const realTarget = await realpath(targetPath)
    if (!isWithinRoot(realWebDir, realTarget)) {
      throw new HttpError(403, 'forbidden', 'Invalid static asset path')
    }
    fileStat = info
    resolvedFilePath = realTarget
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (!path.extname(cleanRel) || isSpaShareRoute) {
      targetPath = path.join(resolvedWebDir, 'index.html')
      fileStat = await stat(targetPath)
      resolvedFilePath = await realpath(targetPath).catch(() => targetPath)
      effectiveRel = 'index.html'
    } else {
      throw new HttpError(404, 'not_found', `Asset not found: ${pathname}`)
    }
  }

  // 4. Rewritten + gzipped `index.html`
  if (effectiveRel === 'index.html') {
    await serveIndexHtml(realWebDir, resolvedFilePath, headOnly, req, res, isSpaShareRoute)
    return
  }

  // 5. Compressible static assets (.html, .js, .mjs, .css, .json, .svg, .map, .txt)
  const ext = path.extname(targetPath).toLowerCase()
  const contentType = staticMimeType(targetPath)
  if (COMPRESSIBLE_EXTENSIONS.has(ext)) {
    const asset = await getOrLoadStaticAsset(resolvedFilePath)
    const cacheControl = resolveCacheControl(effectiveRel, targetPath, asset.digest, reqVersion)
    sendCompressedResponse(asset, contentType, cacheControl, headOnly, req, res)
    return
  }

  // 6. Non-compressible binary/media assets (.webp, .png, .woff2, .wasm, etc.)
  const cacheControl = resolveCacheControl(effectiveRel, targetPath, null, reqVersion)
  const etag = `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`
  if (matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
    })
    res.end()
    return
  }

  const content = await readFile(resolvedFilePath)
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(content.byteLength),
    'Cache-Control': cacheControl,
    ETag: etag,
  })
  res.end(headOnly ? undefined : content)
}
