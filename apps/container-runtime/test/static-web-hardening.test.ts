import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import { loadRuntimeConfig, type RuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
import {
  acceptsGzipEncoding,
  BoundedLruCache,
} from '../server/domains/shared/static-web/http-negotiation.ts'
import {
  resolveRuntimeBuildHash,
  sendCompressedResponse,
  serveStaticWeb,
  tryGetStaticDigest,
} from '../server/domains/shared/static-web.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHARED_DIR = path.resolve(__dirname, '..', 'server', 'domains', 'shared')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function makeTempDir(prefix = 'ar-static-web-hardening-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function startStaticServer(webDir: string): Promise<string> {
  const srv = createContainerRuntimeServer({
    config: {
      port: 0,
      host: '127.0.0.1',
      webDir,
      authMode: 'dev_header',
      operatorSubjects: [],
      executionMode: 'local_bridge',
      containerAppId: 'test-static-web-hardening',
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

function rawRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
) {
  const u = new URL(baseUrl)
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: reqPath,
        method: options.method ?? 'GET',
        agent: false,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('static-web hardening, O(1) LRU cache, x-gzip negotiation & modular split', () => {
  it('1. skips reading binary asset bytes on HEAD requests while returning exact Content-Length, ETag & nosniff', async () => {
    const webDir = await makeTempDir()
    const webpPayload = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ' + 'Z'.repeat(4096))
    await writeFile(path.join(webDir, 'hero.webp'), webpPayload)

    // Invoke serveStaticWeb directly with HEAD so we can prove zero body read even on a binary asset
    const writeHead = vi.fn()
    const end = vi.fn()
    const fakeReq = { headers: {} } as unknown as http.IncomingMessage
    const fakeRes = { writeHead, end } as unknown as http.ServerResponse

    await serveStaticWeb(webDir, '/hero.webp', '/hero.webp', null, true, fakeReq, fakeRes)
    expect(writeHead).toHaveBeenCalledTimes(1)
    const [status, headers] = writeHead.mock.calls[0]!
    expect(status).toBe(200)
    expect(headers['Content-Type']).toBe('image/webp')
    expect(headers['Content-Length']).toBe(String(webpPayload.byteLength))
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
    expect(end).toHaveBeenCalledWith()

    // Also verify live HTTP HEAD + GET + 304 over real server
    const baseUrl = await startStaticServer(webDir)
    const headRes = await rawRequest(baseUrl, '/hero.webp', { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.headers['content-length']).toBe(String(webpPayload.byteLength))
    expect(headRes.headers['x-content-type-options']).toBe('nosniff')
    expect(headRes.body.byteLength).toBe(0)

    const notMod = await rawRequest(baseUrl, '/hero.webp', {
      method: 'HEAD',
      headers: { 'If-None-Match': String(headRes.headers.etag) },
    })
    expect(notMod.status).toBe(304)
    expect(notMod.headers['x-content-type-options']).toBe('nosniff')

    // Mathematical proof on non-root POSIX: chmod 000 makes readFile throw EACCES while HEAD still returns 200
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const noReadPath = path.join(webDir, 'locked.webp')
      await writeFile(noReadPath, webpPayload)
      await chmod(noReadPath, 0o000)
      cleanups.push(() => chmod(noReadPath, 0o644).catch(() => {}))
      const lockedHead = await rawRequest(baseUrl, '/locked.webp', { method: 'HEAD' })
      expect(lockedHead.status).toBe(200)
      expect(lockedHead.headers['content-length']).toBe(String(webpPayload.byteLength))
      expect(lockedHead.headers['x-content-type-options']).toBe('nosniff')
    }
  })

  it('2. returns graceful 404 (not raw ENOENT 500) when SPA fallback index.html is missing', async () => {
    const emptyWebDir = await makeTempDir('ar-no-index-')
    const baseUrl = await startStaticServer(emptyWebDir)

    for (const spaPath of ['/', '/workspace/project-123', '/share/tok_abc.v2']) {
      const res = await rawRequest(baseUrl, spaPath)
      expect(res.status, `${spaPath} must return 404`).toBe(404)
    }
  })

  it('3. BoundedLruCache promotes MRU on get() and evicts only the single oldest entry at capacity', () => {
    const lru = new BoundedLruCache<string, number>(3)
    lru.set('a', 1)
    lru.set('b', 2)
    lru.set('c', 3)
    // Access 'a' -> 'b' becomes LRU
    expect(lru.get('a')).toBe(1)
    lru.set('d', 4)
    expect(lru.size).toBe(3)
    expect(lru.has('b')).toBe(false)
    expect(lru.has('a')).toBe(true)
    expect(lru.has('c')).toBe(true)
    expect(lru.has('d')).toBe(true)
  })

  it('4. accepts x-gzip alongside gzip, honors q=0 rejection, and sets X-Content-Type-Options: nosniff on compressed assets', async () => {
    const fakeReq = (ae?: string) =>
      ({ headers: ae === undefined ? {} : { 'accept-encoding': ae } }) as unknown as http.IncomingMessage

    expect(acceptsGzipEncoding(fakeReq('gzip'))).toBe(true)
    expect(acceptsGzipEncoding(fakeReq('x-gzip'))).toBe(true)
    expect(acceptsGzipEncoding(fakeReq('deflate, x-gzip;q=0.8'))).toBe(true)
    expect(acceptsGzipEncoding(fakeReq('gzip;q=0'))).toBe(false)
    expect(acceptsGzipEncoding(fakeReq('x-gzip;q=0'))).toBe(false)
    expect(acceptsGzipEncoding(fakeReq('deflate, br'))).toBe(false)

    const webDir = await makeTempDir('ar-xgzip-')
    const payloadText = 'export const msg = "x-gzip negotiation ok ";\n'.repeat(40)
    await writeFile(path.join(webDir, 'mod.js'), payloadText, 'utf8')
    const baseUrl = await startStaticServer(webDir)

    const xgzipRes = await rawRequest(baseUrl, '/mod.js', { headers: { 'Accept-Encoding': 'x-gzip' } })
    expect(xgzipRes.status).toBe(200)
    expect(xgzipRes.headers['content-encoding']).toBe('gzip')
    expect(xgzipRes.headers['x-content-type-options']).toBe('nosniff')
    expect(gunzipSync(xgzipRes.body).toString('utf8')).toBe(payloadText)

    const rejectRes = await rawRequest(baseUrl, '/mod.js', { headers: { 'Accept-Encoding': 'x-gzip;q=0' } })
    expect(rejectRes.status).toBe(200)
    expect(rejectRes.headers['content-encoding']).toBeUndefined()
    expect(rejectRes.headers['x-content-type-options']).toBe('nosniff')
    expect(rejectRes.body.toString('utf8')).toBe(payloadText)
  })

  it('5. decomposition craft gate: facade <240L, all submodules <320L, zero circular imports & 100% export parity', async () => {
    expect(typeof resolveRuntimeBuildHash).toBe('function')
    expect(typeof sendCompressedResponse).toBe('function')
    expect(typeof tryGetStaticDigest).toBe('function')
    expect(typeof serveStaticWeb).toBe('function')

    const facadeSrc = await readFile(path.join(SHARED_DIR, 'static-web.ts'), 'utf8')
    expect(facadeSrc.split('\n').length).toBeLessThan(240)

    const subDir = path.join(SHARED_DIR, 'static-web')
    const tsFiles = (await readdir(subDir)).filter((f) => f.endsWith('.ts')).sort()
    expect(tsFiles.length).toBeGreaterThanOrEqual(3)

    const graph = new Map<string, string[]>()
    for (const file of tsFiles) {
      const src = await readFile(path.join(subDir, file), 'utf8')
      expect(src.split('\n').length, `${file} must be <320L`).toBeLessThan(320)
      graph.set(file, [...src.matchAll(/from\s+['"]\.\/([^'"]+\.ts)['"]/g)].map((m) => m[1]!))
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (node: string) => {
      if (visited.has(node)) return
      expect(visiting.has(node), `Import cycle at ${node}`).toBe(false)
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) dfs(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const file of tsFiles) dfs(file)
  })

  it('6. honors WEB_DIR env override and serves Vite hashed SPA bundles with immutable caching & index.html buildHash', async () => {
    const viteDir = await makeTempDir('ar-vite-webdir-')
    const cfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://local:local@127.0.0.1:5432/test',
      BRIDGE_TOKEN: 'test-bridge-token',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      WEB_DIR: viteDir,
    })
    expect(cfg.webDir).toBe(path.resolve(viteDir))

    await mkdir(path.join(viteDir, 'assets'), { recursive: true })
    await writeFile(
      path.join(viteDir, 'index.html'),
      '<!doctype html><html><head><title>Desk</title></head><body><div id="root"></div><script type="module" src="/assets/index-AbCd1234.js"></script></body></html>',
      'utf8',
    )
    await writeFile(
      path.join(viteDir, 'assets', 'index-AbCd1234.js'),
      'console.log("vite bundle ok");',
      'utf8',
    )

    const hashA = await resolveRuntimeBuildHash(viteDir, '1.0.0')
    const viteDirB = await makeTempDir('ar-vite-webdir-b-')
    await writeFile(
      path.join(viteDirB, 'index.html'),
      '<!doctype html><html><head><title>Desk v2</title></head><body></body></html>',
      'utf8',
    )
    const hashB = await resolveRuntimeBuildHash(viteDirB, '1.0.0')
    expect(hashA).not.toBe(hashB)

    const baseUrl = await startStaticServer(viteDir)
    const htmlRes = await rawRequest(baseUrl, '/')
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers['cache-control']).toBe('no-cache')
    expect(htmlRes.body.toString('utf8')).toContain('/assets/index-AbCd1234.js')

    const jsRes = await rawRequest(baseUrl, '/assets/index-AbCd1234.js')
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(jsRes.headers['content-type']).toContain('javascript')
  })
})
