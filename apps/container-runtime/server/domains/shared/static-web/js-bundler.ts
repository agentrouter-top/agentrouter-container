// Pre-built (.dist) JS bundle loader, freshness-validated LRU cache & runtime build hash resolver.

import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  areTrackedFilesFresh,
  isWithinRoot,
  makeCompressedPayload,
  sha256Hex24,
  type TrackedFile,
} from '../css-bundler.ts'
import { VIRTUAL_JS_BUNDLES } from './bundle-specs.ts'
import {
  tryBuildJsBundleSetOnDemand,
  type CachedJsBundle,
  type CachedJsBundleSet,
} from './esbuild-ondemand.ts'
import { BoundedLruCache } from './http-negotiation.ts'

export { VIRTUAL_JS_BUNDLES, type CachedJsBundle, type CachedJsBundleSet }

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

const jsBundleCache = new BoundedLruCache<string, CachedJsBundleSet | null>(32)
const jsBundleInflight = new Map<string, Promise<CachedJsBundleSet | null>>()
const runtimeBuildHashCache = new BoundedLruCache<string, string>(32)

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
      (await tryReadRawFileDigest(realWebDir, 'index.html')) ??
      ''
  }

  const stylesDigest = (await tryReadRawFileDigest(realWebDir, 'styles.css')) ?? ''
  const buildHash = sha256Hex24(
    Buffer.from(`${appDigest}|${stylesDigest}|${safeVersion}`, 'utf8'),
  ).slice(0, 16)
  runtimeBuildHashCache.set(cacheKey, buildHash)
  return buildHash
}

async function tryLoadPrebuiltJsBundleSet(realWebDir: string): Promise<CachedJsBundleSet | null> {
  const manifestPath = path.join(realWebDir, '.dist', 'manifest.json')
  let manifestStat: Awaited<ReturnType<typeof stat>>
  let parsed: DistManifest
  try {
    manifestStat = await stat(manifestPath)
    if (!manifestStat.isFile()) return null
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
          if (inputStat.mtimeMs > distStat.mtimeMs + 500) return null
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
    bundles.set(bundleName, {
      ...makeCompressedPayload(rawBuffer),
      bundleName,
      source: 'dist',
      distMtimeMs: distStat.mtimeMs,
      files: trackedFiles,
    })
  }

  if (!bundles.has('app.bundle.js')) return null
  return { bundles, source: 'dist', manifestMtimeMs: manifestStat.mtimeMs }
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
  if (process.env.NODE_ENV === 'production' && cached.source === 'dist') return true
  const currentManifestMtimeMs = await readDistManifestMtimeMs(realWebDir)
  if (currentManifestMtimeMs !== cached.manifestMtimeMs) return false
  for (const bundle of cached.bundles.values()) {
    if (!(await areTrackedFilesFresh(bundle.files))) return false
  }
  return true
}

export async function getOrBuildJsBundleSet(realWebDir: string): Promise<CachedJsBundleSet | null> {
  if (jsBundleCache.has(realWebDir)) {
    const existing = jsBundleCache.get(realWebDir) ?? null
    if (existing && (await isJsBundleSetFresh(realWebDir, existing))) return existing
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
    jsBundleCache.set(realWebDir, built)
    return built
  })().finally(() => {
    jsBundleInflight.delete(realWebDir)
  })

  jsBundleInflight.set(realWebDir, promise)
  return promise
}
