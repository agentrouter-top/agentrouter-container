import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import type { RuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer, type ContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function startStaticServer(webDir: string): Promise<string> {
  const srv: ContainerRuntimeServer = createContainerRuntimeServer({
    config: {
      port: 0,
      host: '127.0.0.1',
      webDir,
      authMode: 'dev_header',
      operatorSubjects: [],
      executionMode: 'local_bridge',
      containerAppId: 'test-asset-bundler',
      aiAccessGate: { enabled: false },
      container: { id: 'bid-delivery-v1', version: '1.0.0' },
    } as unknown as RuntimeConfig,
    store: { pool: {} } as unknown as ContainerStore,
    auth: { authMode: 'dev_header' } as unknown as AuthService,
    accessGate: {} as unknown as AiAccessGateService,
    businessSyncReporter: {} as unknown as StoreBusinessSyncReporter,
  })
  const baseUrl = await srv.start()
  cleanups.push(() => srv.stop())
  return baseUrl
}

interface RawHttpResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

function rawRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawHttpResponse> {
  const url = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: reqPath,
        method: options.method ?? 'GET',
        agent: false,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function makeTempDir(prefix = 'ar-asset-bundle-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('HTTP ES Module JS bundler, full static gzip & immutable versioned caching', () => {
  it(
    'rewrites index.html with content-hashed /styles.css, /sheet-canvas.css, /app.bundle.js + modulepreload and serves gzipped no-cache HTML',
    { timeout: 20_000 },
    async () => {
    const baseUrl = await startStaticServer(WEB_DIR)

    const res = await rawRequest(baseUrl, '/', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(res.headers['content-encoding']).toBe('gzip')
    expect(res.headers.vary).toBe('Accept-Encoding')
    expect(res.headers['cache-control']).toBe('no-cache')
    expect(String(res.headers.etag)).toMatch(/^"[a-f0-9]{24}-gzip"$/)
    expect(res.body.byteLength).toBeLessThan(20_000)

    const html = gunzipSync(res.body).toString('utf8')
    const stylesMatch = html.match(/href="(\/styles\.css\?v=[a-f0-9]{16})"/)
    const sheetMatch = html.match(/href="(\/sheet-canvas\.css\?v=[a-f0-9]{16})"/)
    const appMatch = html.match(/src="(\/app\.bundle\.js\?v=[a-f0-9]{16})"/)
    expect(stylesMatch?.[1]).toBeTruthy()
    expect(sheetMatch?.[1]).toBeTruthy()
    expect(appMatch?.[1]).toBeTruthy()
    expect(html).toContain(`<link rel="modulepreload" href="${appMatch![1]}" />`)

    // 304 Not Modified on index.html
    const html304 = await rawRequest(baseUrl, '/', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': String(res.headers.etag) },
    })
    expect(html304.status).toBe(304)
    expect(html304.headers.vary).toBe('Accept-Encoding')
    expect(html304.headers['cache-control']).toBe('no-cache')
    expect(html304.body.byteLength).toBe(0)

    // Versioned URLs from index.html get `public, max-age=31536000, immutable` + gzip!
    for (const versionedUrl of [stylesMatch![1]!, sheetMatch![1]!, appMatch![1]!]) {
      const assetRes = await rawRequest(baseUrl, versionedUrl, {
        headers: { 'Accept-Encoding': 'gzip' },
      })
      expect(assetRes.status, `${versionedUrl} status`).toBe(200)
      expect(assetRes.headers['content-encoding'], `${versionedUrl} gzip`).toBe('gzip')
      expect(assetRes.headers.vary, `${versionedUrl} vary`).toBe('Accept-Encoding')
      expect(assetRes.headers['cache-control'], `${versionedUrl} immutable`).toBe(
        'public, max-age=31536000, immutable',
      )
      const asset304 = await rawRequest(baseUrl, versionedUrl, {
        headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': String(assetRes.headers.etag) },
      })
      expect(asset304.status, `${versionedUrl} 304`).toBe(304)
      expect(asset304.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    }

    // Wrong or missing ?v= MUST NEVER receive immutable (prevents stale cache poisoning)
    const wrongV = await rawRequest(baseUrl, '/app.bundle.js?v=0000000000000000', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(wrongV.status).toBe(200)
    expect(wrongV.headers['cache-control']).toBe('no-cache')

    const noV = await rawRequest(baseUrl, '/app.bundle.js', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(noV.status).toBe(200)
    expect(noV.headers['cache-control']).toBe('no-cache')
  })

  it(
    'bundles app.js 64-to-1 while keeping heavy viewers (Tiptap, docx-preview, PDF.js) and 3D Hero strictly lazy-loaded',
    { timeout: 20_000 },
    async () => {
    const baseUrl = await startStaticServer(WEB_DIR)

    const bundleRes = await rawRequest(baseUrl, '/app.bundle.js', {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(bundleRes.status).toBe(200)
    expect(bundleRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(bundleRes.headers['content-encoding']).toBe('gzip')
    // Bundled + minified + gzipped stays compact (<720 KB gz across V5 base + V6 stream/trust + V6 desktop shell + V6 mobile shell, with heavy viewers/3D Hero/templates/meetings/doc-governance lazy-loaded)
    expect(bundleRes.body.byteLength).toBeLessThan(720 * 1024)

    const code = gunzipSync(bundleRes.body).toString('utf8')

    // Zero eager top-level static imports (no 2nd-hop waterfall blocking boot!)
    expect(code).not.toMatch(/^\s*import\s+[^()]*from\s+["']/m)
    // Heavy vendor bundles and 3D Hero MUST NOT be inlined into app.bundle.js
    expect(code).not.toContain('WebGLRenderer')
    expect(code).not.toContain('ZB-2026-YQYW-001')
    expect(code).not.toContain('千万级政企园区全栈信息化与智能化运维投标响应文件')
    expect(code).not.toContain('xuzhang_meeting_spool_v1')
    expect(code).not.toContain('pcm-ring-worklet.js')
    expect(code).not.toContain('createDocGovernanceDrawerController')
    expect(code).not.toContain('DOC_CI_STARTER_PACKS')
    expect(code).toMatch(/import\(["']\/hero-3d-studio\.bundle\.js\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/import\(["']\/starter-templates\.bundle\.js\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/import\(["']\/v5-meetings\.bundle\.js\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/import\(["']\/v5-doc-governance\.bundle\.js\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/import\(["']\/vendor\/tiptap-doc-bundle\.min\.js\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/import\(["']\/vendor\/docx-preview-bundle\.min\.js\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/import\(["']\/vendor\/pdfjs\/pdf\.min\.mjs\?v=[a-f0-9]{16}["']\)/)
    expect(code).toMatch(/["']\/vendor\/pdfjs\/pdf\.worker\.min\.mjs\?v=[a-f0-9]{16}["']/)
    expect(code).not.toMatch(/["']\/vendor\/pdfjs\/pdf\.worker\.min\.mjs["']/)

    // Versioned PDF.js worker URL inside app.bundle.js resolves gzipped + immutable (prevents stale 24h worker cache)
    const pdfWorkerUrlMatch = code.match(/\/vendor\/pdfjs\/pdf\.worker\.min\.mjs\?v=[a-f0-9]{16}/)
    expect(pdfWorkerUrlMatch?.[0]).toBeTruthy()
    const pdfWorkerRes = await rawRequest(baseUrl, pdfWorkerUrlMatch![0], {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(pdfWorkerRes.status).toBe(200)
    expect(pdfWorkerRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(pdfWorkerRes.headers['content-encoding']).toBe('gzip')
    expect(pdfWorkerRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')

    // Lazy 3D Hero bundle is servable in 1 single gzipped immutable request
    const heroUrlMatch = code.match(/\/hero-3d-studio\.bundle\.js\?v=[a-f0-9]{16}/)
    expect(heroUrlMatch?.[0]).toBeTruthy()
    const heroRes = await rawRequest(baseUrl, heroUrlMatch![0], {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(heroRes.status).toBe(200)
    expect(heroRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(heroRes.headers['content-encoding']).toBe('gzip')
    expect(heroRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const heroCode = gunzipSync(heroRes.body).toString('utf8')
    expect(heroCode).toContain('WebGLRenderer')
    expect(heroCode).not.toMatch(/from\s+["']\.\.\/vendor\/three/)

    // Lazy Starter Templates bundle is servable in 1 single gzipped immutable request
    const tplUrlMatch = code.match(/\/starter-templates\.bundle\.js\?v=[a-f0-9]{16}/)
    expect(tplUrlMatch?.[0]).toBeTruthy()
    const tplRes = await rawRequest(baseUrl, tplUrlMatch![0], {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(tplRes.status).toBe(200)
    expect(tplRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(tplRes.headers['content-encoding']).toBe('gzip')
    expect(tplRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const tplCode = gunzipSync(tplRes.body).toString('utf8')
    expect(tplCode).toContain('case-smart-park')
    expect(tplCode).toContain('<!-- cover:start -->')
    expect(tplCode).not.toMatch(/from\s+["']\.\/templates\//)

    // Lazy V5 Meetings bundle is servable in 1 single gzipped immutable request
    const mtgUrlMatch = code.match(/\/v5-meetings\.bundle\.js\?v=[a-f0-9]{16}/)
    expect(mtgUrlMatch?.[0]).toBeTruthy()
    const mtgRes = await rawRequest(baseUrl, mtgUrlMatch![0], {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(mtgRes.status).toBe(200)
    expect(mtgRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(mtgRes.headers['content-encoding']).toBe('gzip')
    expect(mtgRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const mtgCode = gunzipSync(mtgRes.body).toString('utf8')
    expect(mtgCode).toContain('xuzhang_meeting_spool_v1')
    expect(mtgCode).toContain('pcm-ring-worklet.js')
    expect(mtgCode).not.toMatch(/from\s+["']\.\.\/\.\.\/modules\//)

    // Lazy V5 Document Governance bundle is servable in 1 single gzipped immutable request
    const dgUrlMatch = code.match(/\/v5-doc-governance\.bundle\.js\?v=[a-f0-9]{16}/)
    expect(dgUrlMatch?.[0]).toBeTruthy()
    const dgRes = await rawRequest(baseUrl, dgUrlMatch![0], {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(dgRes.status).toBe(200)
    expect(dgRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(dgRes.headers['content-encoding']).toBe('gzip')
    expect(dgRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const dgCode = gunzipSync(dgRes.body).toString('utf8')
    expect(dgCode).toContain('createDocGovernanceDrawerController')
    expect(dgCode).toContain('DOC_CI_STARTER_PACKS')
    expect(dgCode).not.toMatch(/from\s+["']\.\.\/\.\.\/modules\//)

    // Lazy Tiptap vendor bundle URL inside app.bundle.js also resolves gzipped + immutable
    const tiptapUrlMatch = code.match(/\/vendor\/tiptap-doc-bundle\.min\.js\?v=[a-f0-9]{16}/)
    expect(tiptapUrlMatch?.[0]).toBeTruthy()
    const tiptapRes = await rawRequest(baseUrl, tiptapUrlMatch![0], {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(tiptapRes.status).toBe(200)
    expect(tiptapRes.headers['content-encoding']).toBe('gzip')
    expect(tiptapRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(tiptapRes.body.byteLength).toBeLessThan(220 * 1024)
  })

  it('gzips all compressible static extensions (.html, .js, .mjs, .css, .json, .svg, .map, .txt), respects gzip;q=0, and leaves binary .webp uncompressed', async () => {
    const webDir = await makeTempDir('ar-static-gzip-')
    const repeatable = 'hello world asset compression payload '.repeat(80)
    await writeFile(path.join(webDir, 'index.html'), `<!doctype html><html><body>${repeatable}</body></html>`, 'utf8')
    await writeFile(path.join(webDir, 'sample.js'), `export const s = ${JSON.stringify(repeatable)};\n`, 'utf8')
    await writeFile(path.join(webDir, 'sample.mjs'), `export const m = ${JSON.stringify(repeatable)};\n`, 'utf8')
    await writeFile(path.join(webDir, 'extra.css'), `.box { content: ${JSON.stringify(repeatable)}; }\n`, 'utf8')
    await writeFile(path.join(webDir, 'data.json'), JSON.stringify({ data: repeatable }), 'utf8')
    await writeFile(path.join(webDir, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg"><desc>${repeatable}</desc></svg>`, 'utf8')
    await writeFile(path.join(webDir, 'bundle.js.map'), JSON.stringify({ version: 3, sources: [repeatable] }), 'utf8')
    await writeFile(path.join(webDir, 'robots.txt'), `User-agent: *\n# ${repeatable}\n`, 'utf8')
    await writeFile(path.join(webDir, 'pic.webp'), Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ' + 'A'.repeat(200)))

    const baseUrl = await startStaticServer(webDir)

    const compressibleCases: Array<[string, string]> = [
      ['/', 'text/html; charset=utf-8'],
      ['/sample.js', 'application/javascript; charset=utf-8'],
      ['/sample.mjs', 'application/javascript; charset=utf-8'],
      ['/extra.css', 'text/css; charset=utf-8'],
      ['/data.json', 'application/json; charset=utf-8'],
      ['/icon.svg', 'image/svg+xml'],
      ['/bundle.js.map', 'application/json; charset=utf-8'],
      ['/robots.txt', 'text/plain; charset=utf-8'],
    ]

    for (const [reqPath, expectedType] of compressibleCases) {
      const gz = await rawRequest(baseUrl, reqPath, { headers: { 'Accept-Encoding': 'gzip' } })
      expect(gz.status, `${reqPath} status`).toBe(200)
      expect(gz.headers['content-type'], `${reqPath} mime`).toBe(expectedType)
      expect(gz.headers['content-encoding'], `${reqPath} gzip`).toBe('gzip')
      expect(gz.headers.vary, `${reqPath} vary`).toBe('Accept-Encoding')
      expect(String(gz.headers.etag)).toMatch(/^"[a-f0-9]{24}-gzip"$/)

      const raw = await rawRequest(baseUrl, reqPath, { headers: { 'Accept-Encoding': 'gzip;q=0, identity' } })
      expect(raw.status).toBe(200)
      expect(raw.headers['content-encoding']).toBeUndefined()
      expect(gunzipSync(gz.body).equals(raw.body), `${reqPath} gunzip equality`).toBe(true)
      expect(gz.body.byteLength, `${reqPath} compressed smaller`).toBeLessThan(raw.body.byteLength / 3)

      const notMod = await rawRequest(baseUrl, reqPath, {
        headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': String(gz.headers.etag) },
      })
      expect(notMod.status, `${reqPath} 304`).toBe(304)
      expect(notMod.body.byteLength).toBe(0)

      const head = await rawRequest(baseUrl, reqPath, {
        method: 'HEAD',
        headers: { 'Accept-Encoding': 'gzip' },
      })
      expect(head.status).toBe(200)
      expect(Number(head.headers['content-length'])).toBe(gz.body.byteLength)
      expect(head.body.byteLength).toBe(0)
    }

    // Non-compressible binary image stays uncompressed
    const webp = await rawRequest(baseUrl, '/pic.webp', { headers: { 'Accept-Encoding': 'gzip' } })
    expect(webp.status).toBe(200)
    expect(webp.headers['content-type']).toBe('image/webp')
    expect(webp.headers['content-encoding']).toBeUndefined()
    expect(webp.headers['cache-control']).toBe('public, max-age=3600')
  })

  it(
    'serves pre-built web/.dist/ bundles cleanly, hides /.dist/* routes, and auto-invalidates on source mtime change',
    { timeout: 20_000 },
    async () => {
    const webDir = await makeTempDir('ar-dist-bundle-')
    await mkdir(path.join(webDir, 'modules'), { recursive: true })
    await writeFile(
      path.join(webDir, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="/styles.css" /></head><body><script type="module" src="/app.js"></script></body></html>\n',
      'utf8',
    )
    await writeFile(path.join(webDir, 'styles.css'), 'body { color: #111; }\n', 'utf8')
    const depFile = path.join(webDir, 'modules', 'greet.js')
    await writeFile(depFile, 'export const GREETING = "HELLO_DIST_V1";\n', 'utf8')
    await mkdir(path.join(webDir, 'vendor', 'pdfjs'), { recursive: true })
    await writeFile(
      path.join(webDir, 'vendor', 'pdfjs', 'pdf.worker.min.mjs'),
      'export const worker = "legacy-pdf-worker";\n',
      'utf8',
    )
    await writeFile(
      path.join(webDir, 'app.js'),
      'import { GREETING } from "./modules/greet.js"; window.__G = GREETING; window.__PDF_W = "/vendor/pdfjs/pdf.worker.min.mjs";\n',
      'utf8',
    )

    // Pre-build `.dist/` via the build script module just like the Docker build stage does
    const buildScriptUrl = pathToFileURL(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'build-web-bundle.mjs'),
    ).href
    const { buildWebBundles } = (await import(buildScriptUrl)) as {
      buildWebBundles: (
        dir: string,
        opts?: { silent?: boolean },
      ) => Promise<{ bundles: Record<string, { digest: string }> }>
    }
    const manifest = await buildWebBundles(webDir, { silent: true })
    expect(manifest.bundles['app.bundle.js']?.digest).toMatch(/^[a-f0-9]{24}$/)

    const baseUrl = await startStaticServer(webDir)

    // Internal `.dist/*` paths must NOT be exposed directly
    const distLeak = await rawRequest(baseUrl, '/.dist/manifest.json')
    expect(distLeak.status).toBe(404)
    const distBundleLeak = await rawRequest(baseUrl, '/.dist/app.bundle.js')
    expect(distBundleLeak.status).toBe(404)

    // Served bundle matches pre-built `.dist/app.bundle.js` digest & content
    const expectedV = manifest.bundles['app.bundle.js']!.digest.slice(0, 16)
    const htmlRes1 = await rawRequest(baseUrl, '/', { headers: { 'Accept-Encoding': 'identity' } })
    expect(htmlRes1.status).toBe(200)
    expect(htmlRes1.body.toString('utf8')).toContain(`/app.bundle.js?v=${expectedV}`)

    const b1 = await rawRequest(baseUrl, `/app.bundle.js?v=${expectedV}`, {
      headers: { 'Accept-Encoding': 'identity' },
    })
    expect(b1.status).toBe(200)
    expect(b1.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(b1.body.toString('utf8')).toContain('HELLO_DIST_V1')
    expect(b1.body.toString('utf8')).toMatch(/["']\/vendor\/pdfjs\/pdf\.worker\.min\.mjs\?v=[a-f0-9]{16}["']/)
    expect(b1.body.toString('utf8')).not.toMatch(/["']\/vendor\/pdfjs\/pdf\.worker\.min\.mjs["']/)
    expect(b1.body.toString('utf8')).toBe(
      await readFile(path.join(webDir, '.dist', 'app.bundle.js'), 'utf8'),
    )

    // Mutate source dependency + bump mtime -> non-prod server detects stale `.dist/`, rebuilds on-demand, updates ETag & index.html ?v=
    await writeFile(depFile, 'export const GREETING = "HELLO_UPDATED_V2";\n', 'utf8')
    const future = new Date(Date.now() + 5_000)
    await utimes(depFile, future, future)

    const htmlRes2 = await rawRequest(baseUrl, '/', { headers: { 'Accept-Encoding': 'identity' } })
    expect(htmlRes2.status).toBe(200)
    const nextMatch = htmlRes2.body.toString('utf8').match(/src="(\/app\.bundle\.js\?v=[a-f0-9]{16})"/)
    expect(nextMatch?.[1]).toBeTruthy()
    expect(nextMatch![1]).not.toBe(`/app.bundle.js?v=${expectedV}`)

    const b2 = await rawRequest(baseUrl, nextMatch![1]!, {
      headers: { 'Accept-Encoding': 'identity' },
    })
    expect(b2.status).toBe(200)
    expect(b2.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(b2.body.toString('utf8')).toContain('HELLO_UPDATED_V2')
  })
})
