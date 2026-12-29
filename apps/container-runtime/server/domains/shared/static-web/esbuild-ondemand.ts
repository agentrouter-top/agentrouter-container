// On-demand esbuild ESM bundler for local dev / test fallback when pre-built `.dist/` is absent or stale.

import type { Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  isWithinRoot,
  makeCompressedPayload,
  sha256Hex24,
  type CachedCompressedPayload,
  type TrackedFile,
} from '../css-bundler.ts'
import {
  createLazyBundlePlugins,
  createLazyHostBridgePlugin,
  HOST_BRIDGE_NAMESPACE,
  LAZY_BUNDLE_SPECS,
} from './bundle-specs.ts'
import { getCachedStaticAssetDigest } from './http-negotiation.ts'

export interface CachedJsBundle extends CachedCompressedPayload {
  bundleName: string
  source: 'dist' | 'esbuild'
  distMtimeMs: number | null
  files: TrackedFile[]
}

export interface CachedJsBundleSet {
  bundles: Map<string, CachedJsBundle>
  source: 'dist' | 'esbuild'
  manifestMtimeMs: number | null
}

interface EsbuildLike {
  build: (options: Record<string, unknown>) => Promise<{
    outputFiles: Array<{ contents: Uint8Array }>
    metafile?: { inputs?: Record<string, unknown> }
  }>
}

let esbuildLoadAttempted = false
let cachedEsbuild: EsbuildLike | null = null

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
        const digest = getCachedStaticAssetDigest(full) ?? sha256Hex24(await readFile(full))
        const rel = path.relative(realWebDir, full).replace(/\\/g, '/')
        digests.set(rel, digest)
      }
    }
  }

  await walk(vendorDir)
  return digests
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

export async function tryBuildJsBundleSetOnDemand(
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
  const hostBridgePlugin = createLazyHostBridgePlugin(realWebDir)

  for (const spec of LAZY_BUNDLE_SPECS) {
    const entryPath = path.join(realWebDir, ...spec.entryRel.split('/'))
    try {
      const entryStat = await stat(entryPath)
      if (!entryStat.isFile()) continue
      const bundlePlugins = createLazyBundlePlugins(realWebDir, spec, hostBridgePlugin, vendorDigests)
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
        ...(bundlePlugins.length > 0 ? { plugins: bundlePlugins } : {}),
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

  return { bundles, source: 'esbuild', manifestMtimeMs: existingManifestMtimeMs }
}
