#!/usr/bin/env node
// Builds production minified ESM bundles for the Container Runtime Web UI into `web/.dist/`.
// Run from repo root or apps/container-runtime:
//   npm run build:web --workspace apps/container-runtime
//
// Produces:
//   - web/.dist/app.bundle.js            (all eager ES modules bundled 64-to-1; heavy viewers & 3D hero stay lazy)
//   - web/.dist/hero-3d-studio.bundle.js (lazy 3D Storefront Hero + Three.js bundled 2-to-1)
//   - web/.dist/manifest.json            (content hashes, byte sizes, and source input lists for server/http.ts)

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const defaultWebDir = path.resolve(__dirname, '..', 'web')

function sha256Hex24(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 24)
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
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
 * Keeps heavy document viewers (Tiptap, docx-preview, PDF.js) and the 3D Storefront Hero
 * strictly lazy-loaded with content-hashed `?v=` URLs for immutable browser caching.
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

  // 1. Optional lazy 3D Storefront Hero bundle (bundles hero-3d-studio.js + vendor/three.module.min.js into 1 request)
  let heroBundleDigest = null
  const heroEntry = path.join(resolvedWebDir, 'modules', 'hero-3d-studio.js')
  if (existsSync(heroEntry)) {
    const heroResult = await build({
      entryPoints: [heroEntry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      sourcemap: false,
      legalComments: 'none',
      write: false,
      metafile: true,
    })
    const heroBuf = Buffer.from(heroResult.outputFiles[0].contents)
    const heroGz = gzipSync(heroBuf, { level: 6 })
    heroBundleDigest = sha256Hex24(heroBuf)
    await writeFile(path.join(distDir, 'hero-3d-studio.bundle.js'), heroBuf)
    bundles['hero-3d-studio.bundle.js'] = {
      entry: 'modules/hero-3d-studio.js',
      file: '.dist/hero-3d-studio.bundle.js',
      digest: heroBundleDigest,
      bytes: heroBuf.byteLength,
      gzipBytes: heroGz.byteLength,
      inputs: normalizeMetaInputs(heroResult.metafile, resolvedWebDir),
    }
  }

  // 1b. Optional lazy Starter Templates bundle (bundles templates.js + templates/case-*.js into 1 request)
  let templatesBundleDigest = null
  const templatesEntry = path.join(resolvedWebDir, 'modules', 'templates.js')
  if (existsSync(templatesEntry)) {
    const templatesResult = await build({
      entryPoints: [templatesEntry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      sourcemap: false,
      legalComments: 'none',
      write: false,
      metafile: true,
    })
    const templatesBuf = Buffer.from(templatesResult.outputFiles[0].contents)
    const templatesGz = gzipSync(templatesBuf, { level: 6 })
    templatesBundleDigest = sha256Hex24(templatesBuf)
    await writeFile(path.join(distDir, 'starter-templates.bundle.js'), templatesBuf)
    bundles['starter-templates.bundle.js'] = {
      entry: 'modules/templates.js',
      file: '.dist/starter-templates.bundle.js',
      digest: templatesBundleDigest,
      bytes: templatesBuf.byteLength,
      gzipBytes: templatesGz.byteLength,
      inputs: normalizeMetaInputs(templatesResult.metafile, resolvedWebDir),
    }
  }

  // 2. Primary application ESM bundle (bundles all eager local modules; externalizes lazy viewers & 3D Hero)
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

            if (rel === 'modules/hero-3d-studio.js' && heroBundleDigest) {
              return {
                path: `/hero-3d-studio.bundle.js?v=${heroBundleDigest.slice(0, 16)}`,
                external: true,
              }
            }
            if (rel === 'modules/templates.js' && templatesBundleDigest) {
              return {
                path: `/starter-templates.bundle.js?v=${templatesBundleDigest.slice(0, 16)}`,
                external: true,
              }
            }
            if (rel.startsWith('vendor/')) {
              const vendorDigest = vendorDigests.get(rel)
              const suffix = vendorDigest ? `?v=${vendorDigest.slice(0, 16)}` : ''
              return {
                path: `/${rel}${suffix}`,
                external: true,
              }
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
