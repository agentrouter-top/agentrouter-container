import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import type { RuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer, type ContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
import { listCssImports, readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'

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
      containerAppId: 'test-css-bundler',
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

async function makeTempDir(prefix = 'ar-css-bundle-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('HTTP 63-to-1 /styles.css server bundler', () => {
  it('inlines all local @import modules from real web/styles.css in exact declaration order with zero leftover local @imports', async () => {
    const baseUrl = await startStaticServer(WEB_DIR)
    const manifestSrc = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    const manifestImports = listCssImports(manifestSrc)
    expect(manifestImports.length).toBeGreaterThanOrEqual(60)

    const res = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'identity' },
    })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.headers.vary).toBe('Accept-Encoding')
    expect(res.headers['cache-control']).toBe('no-cache')

    // Strong ETag (quoted, NOT weak W/)
    const etag = String(res.headers.etag ?? '')
    expect(etag).toMatch(/^"[a-f0-9]{24}"$/)
    expect(etag.startsWith('W/')).toBe(false)

    const servedCss = res.body.toString('utf8')
    // Zero leftover local ./styles/ @imports (outside comments)
    const strippedComments = servedCss.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(strippedComments).not.toMatch(/@import\s+(?:url\(\s*)?['"]\.\/styles\//i)
    expect(strippedComments).not.toMatch(/@import\s+(?:url\(\s*)?['"]styles\//i)

    // Matches exact cascade order from readResolvedWebCss helper
    const expectedOrderMarkers = [
      ':root {',
      'LAYER 1 · STOREFRONT',
      'LAYER 2 · DECORATED CONTAINER WORKROOM',
      'Pluggable Ops Canvas',
      'AI Access / Invite Gate Modal',
    ]
    let lastIndex = -1
    for (const marker of expectedOrderMarkers) {
      const idx = servedCss.indexOf(marker)
      expect(idx, `missing marker: ${marker}`).toBeGreaterThan(lastIndex)
      lastIndex = idx
    }

    // Verify ALL 62 imported modules appear verbatim in exact declaration order!
    const resolvedByHelper = await readResolvedWebCss()
    let cursor = 0
    for (const relImport of manifestImports) {
      const modPath = path.resolve(WEB_DIR, relImport)
      const modCss = await readFile(modPath, 'utf8')
      const probe = modCss.trim().slice(0, 120)
      const foundAt = servedCss.indexOf(probe, cursor)
      expect(foundAt, `module ${relImport} missing or out of order`).toBeGreaterThanOrEqual(cursor)
      cursor = foundAt + 1
    }
    expect(servedCss.length).toBeGreaterThanOrEqual(resolvedByHelper.length)

    // Individual source modules under /styles/** remain untouched & individually servable
    const singleMod = await rawRequest(baseUrl, '/styles/tokens.css')
    expect(singleMod.status).toBe(200)
    expect(singleMod.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(singleMod.body.toString('utf8')).toContain(':root {')
  })

  it('supports gzip compression, strong ETag + 304 Not Modified, and HEAD requests', async () => {
    const baseUrl = await startStaticServer(WEB_DIR)

    const rawRes = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'identity' },
    })
    expect(rawRes.status).toBe(200)
    const rawEtag = String(rawRes.headers.etag)

    // 304 Not Modified for identity
    const raw304 = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'identity', 'If-None-Match': rawEtag },
    })
    expect(raw304.status).toBe(304)
    expect(raw304.headers.etag).toBe(rawEtag)
    expect(raw304.headers.vary).toBe('Accept-Encoding')
    expect(raw304.body.byteLength).toBe(0)

    // Gzip response when Accept-Encoding includes gzip
    const gzRes = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    })
    expect(gzRes.status).toBe(200)
    expect(gzRes.headers['content-encoding']).toBe('gzip')
    expect(gzRes.headers.vary).toBe('Accept-Encoding')
    const gzEtag = String(gzRes.headers.etag)
    expect(gzEtag).toMatch(/^"[a-f0-9]{24}-gzip"$/)
    expect(gzRes.body.byteLength).toBeLessThan(rawRes.body.byteLength / 3)

    const gunzipped = gunzipSync(gzRes.body)
    expect(gunzipped.equals(rawRes.body)).toBe(true)

    // 304 Not Modified for gzip
    const gz304 = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': gzEtag },
    })
    expect(gz304.status).toBe(304)
    expect(gz304.headers.etag).toBe(gzEtag)
    expect(gz304.body.byteLength).toBe(0)

    // Respects gzip;q=0 -> identity
    const noGzRes = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'gzip;q=0, identity' },
    })
    expect(noGzRes.status).toBe(200)
    expect(noGzRes.headers['content-encoding']).toBeUndefined()
    expect(noGzRes.body.equals(rawRes.body)).toBe(true)

    // HEAD returns headers and zero body
    const headRes = await rawRequest(baseUrl, '/styles.css', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(headRes.status).toBe(200)
    expect(headRes.headers['content-encoding']).toBe('gzip')
    expect(Number(headRes.headers['content-length'])).toBe(gzRes.body.byteLength)
    expect(headRes.body.byteLength).toBe(0)
  })

  it('recursively resolves nested @imports, rewrites relative url(...), skips commented/external @imports, and auto-invalidates cache on file mtime change', async () => {
    const webDir = await makeTempDir('ar-css-nested-')
    await mkdir(path.join(webDir, 'styles', 'nested', 'deep'), { recursive: true })
    await writeFile(
      path.join(webDir, 'styles.css'),
      [
        "/* @import './styles/commented-out-missing.css'; */",
        "@import url('https://fonts.example.com/inter.css');",
        "@import url('./styles/a.css');",
        "@import './styles/print-only.css' print;",
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      path.join(webDir, 'styles', 'a.css'),
      [
        "@import './nested/b.css';",
        '.from-a { color: #111; background: url("../assets/a.png"); }',
      ].join('\n') + '\n',
      'utf8',
    )
    const leafPath = path.join(webDir, 'styles', 'nested', 'deep', 'c.css')
    await writeFile(
      path.join(webDir, 'styles', 'nested', 'b.css'),
      [
        "@import url('./deep/c.css');",
        ".from-b { background: url('../../assets/bg.webp?v=2#top'); content: \"url(keep-literal.png)\"; }",
        '.from-b-data { mask-image: url(data:image/svg+xml;base64,AAA); clip-path: url(#clip); }',
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(leafPath, '.from-c { opacity: 0.9; background: url(../../../assets/c.svg); }\n', 'utf8')
    await writeFile(path.join(webDir, 'styles', 'print-only.css'), '.print-hide { display: none; }\n', 'utf8')

    const baseUrl = await startStaticServer(webDir)
    const r1 = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'identity' },
    })
    expect(r1.status).toBe(200)
    const css1 = r1.body.toString('utf8')

    // Preserves external @import, skips commented-out @import (would 404 if followed!)
    expect(css1).toContain("@import url('https://fonts.example.com/inter.css');")
    expect(css1.replace(/\/\*[\s\S]*?\*\//g, '')).not.toContain('commented-out-missing')

    // Exact recursive order: c -> b -> a -> print-only
    expect(css1.indexOf('.from-c')).toBeGreaterThanOrEqual(0)
    expect(css1.indexOf('.from-c')).toBeLessThan(css1.indexOf('.from-b'))
    expect(css1.indexOf('.from-b')).toBeLessThan(css1.indexOf('.from-a'))
    expect(css1.indexOf('.from-a')).toBeLessThan(css1.indexOf('@media print'))
    expect(css1).toContain('.print-hide { display: none; }')

    // Rewrites relative url(...) cleanly while leaving data:, #hash, and string literals untouched
    expect(css1).toContain("url('./assets/c.svg')")
    expect(css1).toContain("url('./assets/bg.webp?v=2#top')")
    expect(css1).toContain('url("./assets/a.png")')
    expect(css1).toContain('content: "url(keep-literal.png)"')
    expect(css1).toContain('url(data:image/svg+xml;base64,AAA)')
    expect(css1).toContain('url(#clip)')

    // Modify leaf file + bump mtime -> cache MUST auto-invalidate and ETag MUST change!
    await writeFile(leafPath, '.from-c { opacity: 0.5; color: teal; }\n', 'utf8')
    const future = new Date(Date.now() + 5_000)
    await utimes(leafPath, future, future)

    const r2 = await rawRequest(baseUrl, '/styles.css', {
      headers: { 'Accept-Encoding': 'identity', 'If-None-Match': String(r1.headers.etag) },
    })
    expect(r2.status).toBe(200)
    expect(r2.headers.etag).not.toBe(r1.headers.etag)
    expect(r2.body.toString('utf8')).toContain('color: teal;')
  })

  it('enforces strict path-traversal, non-css extension, symlink escape, and cycle protection', async () => {
    const parentDir = await makeTempDir('ar-css-sec-')
    const webDir = path.join(parentDir, 'web')
    await mkdir(path.join(webDir, 'styles'), { recursive: true })
    await writeFile(path.join(parentDir, 'secret.css'), '.leaked { content: "SECRET"; }\n', 'utf8')
    await writeFile(path.join(webDir, 'styles', 'not-css.txt'), 'secret text\n', 'utf8')

    // 1. Direct URL path traversal
    await writeFile(path.join(webDir, 'styles.css'), '.ok { color: black; }\n', 'utf8')
    const baseUrl = await startStaticServer(webDir)
    const directTraversal = await rawRequest(baseUrl, '/../secret.css')
    expect(directTraversal.status).toBe(403)
    const encodedTraversal = await rawRequest(baseUrl, '/styles/%2e%2e/%2e%2e/secret.css')
    expect(encodedTraversal.status).toBe(403)

    // 2. @import escaping webDir via `..`
    await writeFile(path.join(webDir, 'styles.css'), "@import '../secret.css';\n", 'utf8')
    const future1 = new Date(Date.now() + 2_000)
    await utimes(path.join(webDir, 'styles.css'), future1, future1)
    const importEscape = await rawRequest(baseUrl, '/styles.css')
    expect(importEscape.status).toBe(403)
    expect(importEscape.body.toString('utf8')).not.toContain('SECRET')

    // 3. @import referencing non-.css file
    await writeFile(path.join(webDir, 'styles.css'), "@import './styles/not-css.txt';\n", 'utf8')
    const future2 = new Date(Date.now() + 4_000)
    await utimes(path.join(webDir, 'styles.css'), future2, future2)
    const nonCssImport = await rawRequest(baseUrl, '/styles.css')
    expect(nonCssImport.status).toBe(403)

    // 4. @import cycle protection
    await writeFile(path.join(webDir, 'styles', 'cyc-a.css'), "@import './cyc-b.css';\n", 'utf8')
    await writeFile(path.join(webDir, 'styles', 'cyc-b.css'), "@import './cyc-a.css';\n", 'utf8')
    await writeFile(path.join(webDir, 'styles.css'), "@import './styles/cyc-a.css';\n", 'utf8')
    const future3 = new Date(Date.now() + 6_000)
    await utimes(path.join(webDir, 'styles.css'), future3, future3)
    const cycleRes = await rawRequest(baseUrl, '/styles.css')
    expect(cycleRes.status).toBe(500)
    expect(cycleRes.body.toString('utf8')).toContain('css_bundle_cycle')

    // 5. Symlink escape (best-effort on Windows without Developer Mode symlink privilege)
    const linkPath = path.join(webDir, 'styles', 'evil-link.css')
    let symlinkCreated = false
    try {
      await symlink(path.join(parentDir, 'secret.css'), linkPath)
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      await writeFile(path.join(webDir, 'styles.css'), "@import './styles/evil-link.css';\n", 'utf8')
      const future4 = new Date(Date.now() + 8_000)
      await utimes(path.join(webDir, 'styles.css'), future4, future4)
      const symRes = await rawRequest(baseUrl, '/styles.css')
      expect(symRes.status).toBe(403)
      expect(symRes.body.toString('utf8')).not.toContain('SECRET')
    }
  })
})
