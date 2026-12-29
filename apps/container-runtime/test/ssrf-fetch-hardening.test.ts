import { readFile } from 'node:fs/promises'
import http, { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  buildPinnedRequestOptions,
  sanitizeSocketErrorMessage,
  ssrfFetch,
  validateAndResolveUrlHop,
  type PinnedHttpRequestFn,
} from '../server/domains/external-ingest/ssrf-fetch.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const INGEST_DIR = path.resolve(__dirname, '..', 'server', 'domains', 'external-ingest')

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, port }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

describe('ssrf-fetch hardening (autoSelectFamily=false, native zlib cap, stacked encoding, AbortSignal, premature close)', () => {
  it('passes autoSelectFamily=false & agent=false on pinned sockets and supports normal gzip/brotli responses', async () => {
    const srv = await startServer((req, res) => {
      if (req.url === '/br') {
        const body = brotliCompressSync(Buffer.from('<h1>Brotli OK</h1>', 'utf8'))
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'br' })
        res.end(body)
        return
      }
      const body = gzipSync(Buffer.from('<h1>Gzip OK</h1>', 'utf8'))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' })
      res.end(body)
    })
    try {
      const seenOpts: Array<{ autoSelectFamily?: boolean; agent?: unknown }> = []
      const spyReq: PinnedHttpRequestFn = (opts, cb) => {
        seenOpts.push({ autoSelectFamily: opts.autoSelectFamily, agent: opts.agent })
        return http.request(opts, cb)
      }
      const opts = {
        allowedPorts: new Set([srv.port]),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
        requestFn: spyReq,
      }

      const gzRes = await ssrfFetch(`http://pub.example.test:${srv.port}/gz`, opts)
      expect(Buffer.from(gzRes.body).toString('utf8')).toBe('<h1>Gzip OK</h1>')
      const brRes = await ssrfFetch(`http://pub.example.test:${srv.port}/br`, opts)
      expect(Buffer.from(brRes.body).toString('utf8')).toBe('<h1>Brotli OK</h1>')

      expect(seenOpts).toHaveLength(2)
      for (const o of seenOpts) {
        expect(o.autoSelectFamily).toBe(false)
        expect(o.agent).toBe(false)
      }

      const hop = await validateAndResolveUrlHop('https://93.184.216.34/test')
      expect(buildPinnedRequestOptions(hop, { userAgent: 'UA', connectAddress: '93.184.216.34', connectFamily: 4 }).autoSelectFamily).toBe(false)
    } finally {
      await closeServer(srv.server)
    }
  })

  it('rejects brotli decompression bombs via native maxOutputLength (413), stacked content-encoding bombs (502), and premature socket drop', async () => {
    const brBomb = brotliCompressSync(Buffer.alloc(128 * 1024, 0x41))
    const srv = await startServer((req, res) => {
      if (req.url === '/br-bomb') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'br' })
        res.end(brBomb)
        return
      }
      if (req.url === '/stacked') {
        const inner = gzipSync(gzipSync(Buffer.from('nested')))
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip, gzip' })
        res.end(inner)
        return
      }
      if (req.url === '/truncated') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '500' })
        res.write('partial')
        res.socket?.destroy()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    })
    try {
      const baseOpts = {
        maxBytes: 2_048,
        timeoutMs: 3_000,
        allowedPorts: new Set([srv.port]),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
      }

      await expect(ssrfFetch(`http://pub.example.test:${srv.port}/br-bomb`, baseOpts)).rejects.toMatchObject({
        status: 413,
        code: 'url_ingest_too_large',
      })
      await expect(ssrfFetch(`http://pub.example.test:${srv.port}/stacked`, baseOpts)).rejects.toMatchObject({
        status: 502,
        code: 'url_ingest_decode_error',
      })
      const t0 = Date.now()
      await expect(ssrfFetch(`http://pub.example.test:${srv.port}/truncated`, baseOpts)).rejects.toMatchObject({
        status: 502,
        code: 'url_ingest_fetch_failed',
      })
      expect(Date.now() - t0).toBeLessThan(1_000)
    } finally {
      await closeServer(srv.server)
    }
  })

  it('cancels DNS wait and active pinned HTTP streams immediately when caller AbortSignal fires', async () => {
    // 1. Abort during DNS lookup
    const dnsAc = new AbortController()
    const tDns = Date.now()
    setTimeout(() => dnsAc.abort(), 40)
    await expect(
      ssrfFetch('http://slow-dns.example.test/doc', {
        timeoutMs: 5_000,
        signal: dnsAc.signal,
        lookupFn: () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({ status: 499, code: 'url_ingest_aborted' })
    expect(Date.now() - tDns).toBeLessThan(1_000)

    // 2. Abort during stalled streaming HTTP body
    let reqSeen!: () => void
    const onServerReq = new Promise<void>((r) => { reqSeen = r })
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' })
      res.flushHeaders()
      reqSeen()
    })
    try {
      const httpAc = new AbortController()
      const pending = ssrfFetch(`http://pub.example.test:${srv.port}/stall`, {
        timeoutMs: 5_000,
        signal: httpAc.signal,
        allowedPorts: new Set([srv.port]),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
      })
      await onServerReq
      const tHttp = Date.now()
      httpAc.abort()
      await expect(pending).rejects.toMatchObject({ status: 499, code: 'url_ingest_aborted' })
      expect(Date.now() - tHttp).toBeLessThan(1_000)
    } finally {
      await closeServer(srv.server)
    }
  })

  it('sanitizes socket error strings and enforces <190L/<250L/<270L acyclic module boundaries', async () => {
    const dirty = sanitizeSocketErrorMessage(`ECONNRESET\r\n\x00\x1b[31m${'x'.repeat(260)}`)
    expect(dirty).not.toMatch(/[\u0000-\u001f\u007f]/)
    expect(dirty.length).toBeLessThanOrEqual(200)
    expect(dirty.endsWith('...')).toBe(true)

    const limits: Array<[string, number]> = [
      ['ssrf-fetch.ts', 190],
      ['ssrf-ip-policy.ts', 250],
      ['ssrf-pinned-http.ts', 270],
    ]
    const allNames = limits.map(([n]) => n)
    const graph = new Map<string, string[]>()
    for (const [name, maxLines] of limits) {
      const src = await readFile(path.join(INGEST_DIR, name), 'utf8')
      expect(src.split('\n').length, `${name} must be <${maxLines}L`).toBeLessThan(maxLines)
      const deps: string[] = []
      for (const m of src.matchAll(/(?:import|export)\s+[^'"]*?from\s+['"]\.\/([^'"]+)['"]/g)) {
        if (m[1] && allNames.includes(m[1])) deps.push(m[1])
      }
      graph.set(name, deps)
    }
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (n: string) => {
      expect(visiting.has(n), `Cycle at ${n}`).toBe(false)
      if (visited.has(n)) return
      visiting.add(n)
      for (const d of graph.get(n) || []) dfs(d)
      visiting.delete(n)
      visited.add(n)
    }
    for (const n of allNames) dfs(n)
  })
})
