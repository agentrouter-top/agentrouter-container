import type { LookupAddress, LookupOptions } from 'node:dns'
import { readFile } from 'node:fs/promises'
import { createServer, request as nodeHttpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  WechatIlinkProtocolClient,
  createIpv4FirstLookup,
  type IlinkDnsLookupFn,
  type IlinkNodeRequestFn,
} from '../server/domains/external-ingest/wechat-ilink-protocol.ts'
import { HttpError } from '../server/errors.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(__dirname, '..')
const INGEST_DIR = path.join(APP_DIR, 'server', 'domains', 'external-ingest')

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, port, origin: `http://127.0.0.1:${port}` }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

describe('WeChat iLink IPv4-first transport (`autoSelectFamily: false`) & Dockerfile NODE_OPTIONS', () => {
  it('enforces autoSelectFamily=false, IPv4-first DNS lookup, IPv6-literal safety, and survives >300ms EU->CN connect delay', async () => {
    const dnsCalls: Array<{ host: string; opts: LookupOptions }> = []
    const wrappedLookup = createIpv4FirstLookup(((
      host: string,
      opts: LookupOptions,
      cb: (err: NodeJS.ErrnoException | null, addr: string | LookupAddress[], family?: number) => void,
    ) => {
      dnsCalls.push({ host, opts })
      // Simulate 340ms EU->China latency exceeding Node's 250ms Happy-Eyeballs timeout
      setTimeout(() => {
        if (opts.all) cb(null, [{ address: '127.0.0.1', family: 4 }])
        else cb(null, '127.0.0.1', 4)
      }, 340)
    }) as typeof import('node:dns').lookup)

    // Verify IPv6 & IPv4 literals bypass DNS cleanly without error
    const ipv6Result = await new Promise<{ addr: string; family?: number }>((resolve, reject) => {
      ;(wrappedLookup as (h: string, o: LookupOptions, cb: (e: Error | null, a: string, f?: number) => void) => void)(
        '[::1]',
        {},
        (err, addr, family) => (err ? reject(err) : resolve({ addr, family })),
      )
    })
    expect(ipv6Result).toEqual({ addr: '::1', family: 6 })
    expect(dnsCalls).toHaveLength(0)

    const srv = await startServer((req, res) => {
      expect(req.headers['ilink-app-id']).toBe('bot')
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end('{"ret":0,"msgs":[{"message_id":18446744073709551615}],"get_updates_buf":"buf_next"}')
    })
    try {
      const capturedOpts: Array<{ autoSelectFamily?: boolean; lookup?: unknown }> = []
      const spyHttpRequest: IlinkNodeRequestFn = (opts, cb) => {
        capturedOpts.push({ autoSelectFamily: opts.autoSelectFamily, lookup: opts.lookup })
        return nodeHttpRequest(opts, cb)
      }

      const client = new WechatIlinkProtocolClient({
        baseUrl: `http://ilinkai.weixin.qq.com:${srv.port}`,
        transportHooks: { lookup: wrappedLookup as IlinkDnsLookupFn, httpRequest: spyHttpRequest },
      })
      const resp = await client.getUpdates({ botToken: 'tok_1', getUpdatesBuf: 'buf_0', timeoutMs: 2_000 })
      expect(resp.get_updates_buf).toBe('buf_next')
      expect(resp.msgs?.[0]?.message_id).toBe('18446744073709551615')
      expect(capturedOpts).toHaveLength(1)
      expect(capturedOpts[0]?.autoSelectFamily).toBe(false)
      expect(typeof capturedOpts[0]?.lookup).toBe('function')
      expect(dnsCalls).toHaveLength(1)
      expect(dnsCalls[0]?.host).toBe('ilinkai.weixin.qq.com')
      expect(dnsCalls[0]?.opts.order).toBe('ipv4first')
      expect((dnsCalls[0]?.opts as { verbatim?: unknown }).verbatim).toBeUndefined()
    } finally {
      await closeServer(srv.server)
    }
  })

  it('enforces bounded timeout, AbortSignal teardown, 3xx block, 524 pass-through, 502 error, and streaming maxResponseBytes cap', async () => {
    const srv = await startServer((req, res) => {
      const u = req.url || ''
      if (u.includes('redirect')) {
        res.writeHead(302, { Location: 'https://evil.example.com' })
        res.end()
        return
      }
      if (u.includes('cf524')) {
        res.writeHead(524)
        res.end('gateway timeout')
        return
      }
      if (u.includes('err500')) {
        res.writeHead(500)
        res.end('boom')
        return
      }
      if (u.includes('chunked_huge')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.write('A'.repeat(700))
        res.end('B'.repeat(700))
        return
      }
      // Stalled endpoint for timeout & AbortSignal tests (never ends)
      res.writeHead(200, { 'Content-Type': 'application/json' })
    })

    try {
      const client = new WechatIlinkProtocolClient({
        baseUrl: srv.origin,
        maxResponseBytes: 1_024,
        allowedOriginsForTest: new Set([srv.origin]),
      })

      await expect(client.postJson({ pathAndQuery: '/redirect' })).rejects.toMatchObject({
        status: 400,
        code: 'wechat_ilink_redirect_blocked',
      })
      await expect(client.postJson({ pathAndQuery: '/err500' })).rejects.toMatchObject({
        status: 502,
        code: 'wechat_ilink_upstream_http_error',
      })
      await expect(client.postJson({ pathAndQuery: '/chunked_huge' })).rejects.toMatchObject({
        status: 502,
        code: 'wechat_ilink_response_too_large',
      })

      // 524 long-poll pass-through on both getUpdates and getQrcodeStatus
      const srv524 = await startServer((_req, res) => { res.writeHead(524); res.end() })
      try {
        const c524 = new WechatIlinkProtocolClient({ baseUrl: srv524.origin })
        expect(await c524.getUpdates({ botToken: 't', getUpdatesBuf: 'keep_buf' })).toEqual({
          ret: 0, msgs: [], get_updates_buf: 'keep_buf',
        })
        expect(await c524.getQrcodeStatus({ qrcode: 'qr1' })).toEqual({ ret: 0, status: 'wait' })
      } finally {
        await closeServer(srv524.server)
      }

      // Bounded timeout: sendMessage rejects TimeoutError; getUpdates cleanly maps idle timeout to empty msgs
      await expect(client.postJson({ pathAndQuery: '/stall', timeoutMs: 160 })).rejects.toMatchObject({
        name: 'TimeoutError',
      })
      expect(await client.getUpdates({ botToken: 't', getUpdatesBuf: 'idle_buf', timeoutMs: 160 })).toEqual({
        ret: 0, msgs: [], get_updates_buf: 'idle_buf',
      })

      // External AbortSignal propagates immediately (not swallowed by getUpdates)
      const ac = new AbortController()
      const pending = client.getUpdates({ botToken: 't', getUpdatesBuf: 'b', timeoutMs: 5_000, signal: ac.signal })
      setTimeout(() => ac.abort(new Error('caller_cancelled')), 40)
      await expect(pending).rejects.toThrow(/caller_cancelled|aborted/i)
    } finally {
      await closeServer(srv.server)
    }
  })

  it('preserves explicit fetchImpl injection override without invoking Node HTTP transport', async () => {
    let fetchCalls = 0
    let nodeCalls = 0
    const fakeFetch: typeof fetch = async () => {
      fetchCalls += 1
      return new Response(JSON.stringify({ ret: 0, errmsg: '' }), { status: 200 })
    }
    const client = new WechatIlinkProtocolClient({
      baseUrl: 'https://ilinkai.weixin.qq.com',
      fetchImpl: fakeFetch,
      transportHooks: {
        httpsRequest: (() => { nodeCalls += 1; throw new Error('should not call node transport') }) as IlinkNodeRequestFn,
      },
    })
    const res = await client.sendMessage({
      botToken: 'tok', toUserId: 'u1', text: 'hi', contextToken: 'ctx1',
    })
    expect(res.ok).toBe(true)
    expect(fetchCalls).toBe(1)
    expect(nodeCalls).toBe(0)
  })

  it('bakes IPv4-first NODE_OPTIONS into Dockerfile runtime stage and keeps split modules acyclic & within line limits', async () => {
    const dockerfile = await readFile(path.join(APP_DIR, 'Dockerfile'), 'utf8')
    const runtimeIdx = dockerfile.indexOf('AS runtime')
    expect(runtimeIdx).toBeGreaterThan(-1)
    const runtimeStage = dockerfile.slice(runtimeIdx)
    expect(runtimeStage).toContain('NODE_OPTIONS=')
    expect(runtimeStage).toContain('--dns-result-order=ipv4first')
    expect(runtimeStage).toContain('--no-network-family-autoselection')

    const limits: Array<[string, number]> = [
      ['wechat-ilink-protocol.ts', 320],
      ['wechat-ilink-json-and-urls.ts', 250],
      ['wechat-ilink-http-transport.ts', 240],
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
    expect(HttpError).toBeTypeOf('function')
  })
})
