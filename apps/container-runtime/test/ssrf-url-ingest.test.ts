import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AuthService } from '../server/auth.ts'
import { DEFAULT_GENERIC_CONTAINER, type RuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  createExternalIngestDomain,
  ensureExternalIngestSchema,
  extractHtmlToMarkdown,
  isPublicIpAddress,
  ssrfFetch,
  type ExternalIngestMeshEventInput,
} from '../server/domains/external-ingest/index.ts'
import { HttpError } from '../server/errors.ts'
import {
  createSubjectSlidingRateLimiter,
  tryRouteExternalIngest,
  type ExternalIngestRouteContext,
} from '../server/routes/external-ingest.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'
import { AiAccessGateService } from '../server/access-gate.ts'
import { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import type { Pool } from 'pg'

// Valid GB18030/GBK encoded bytes for:
// "中国政府采购招标公告" + "项目预算金额为500万元。"
const GB18030_TITLE_BYTES = Buffer.from([
  0xd6, 0xd0, 0xb9, 0xfa, 0xd5, 0xfe, 0xb8, 0xae, 0xb2, 0xc9, 0xb9, 0xba, 0xd5, 0xd0, 0xb1, 0xea,
  0xb9, 0xab, 0xb8, 0xe6,
])
const GB18030_BODY_BYTES = Buffer.from([
  0xcf, 0xee, 0xc4, 0xbf, 0xd4, 0xa4, 0xcb, 0xe3, 0xbd, 0xf0, 0xb6, 0xee, 0xce, 0xaa,
  0x35, 0x30, 0x30,
  0xcd, 0xf2, 0xd4, 0xaa, 0xa1, 0xa3,
])

async function createPglitePool(): Promise<{ pool: Pool; close: () => Promise<void> }> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Failed to parse PGLiteSocketServer port')
  const pool = createDatabasePool(`postgres://postgres@127.0.0.1:${match[1]}/postgres`)
  await bootstrapSchema(pool)
  await ensureExternalIngestSchema(pool)
  return {
    pool,
    close: async () => {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('SSRF-Hardened Fetcher, HTML->Markdown Extractor & End-to-End url_ingest', () => {
  let mockServer: Server
  let mockPort: number
  let observedHostHeaders: string[] = []
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ssrf-ingest-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({
      pool,
      storage,
      container: DEFAULT_GENERIC_CONTAINER,
    })
    await store.syncContainerConfig()

    mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      observedHostHeaders.push(String(req.headers.host ?? ''))
      const reqPath = (req.url ?? '/').split('?')[0] ?? '/'

      if (reqPath === '/article') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><head><title>招标规范要点</title><style>.x{color:red}</style></head>
          <body>
            <nav>导航条忽略</nav>
            <article>
              <h1>招标规范要点</h1>
              <p>核心要求如下：</p>
              <ul><li>支持私有化部署</li><li>满足等保三级要求</li></ul>
              <table><thead><tr><th>指标</th><th>要求</th></tr></thead>
                <tbody><tr><td>响应时间</td><td>&lt; 200ms</td></tr></tbody></table>
              <p><a href="https://example.org/spec">官方规范</a> <a href="javascript:alert(1)">危险链接</a></p>
              <script>window.evil = true;</script>
            </article>
            <footer>页脚忽略</footer>
          </body></html>`)
        return
      }

      if (reqPath === '/gb18030') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=gb2312' })
        const parts = [
          Buffer.from('<html><head><meta charset="gb2312"><title>', 'ascii'),
          GB18030_TITLE_BYTES,
          Buffer.from('</title></head><body><main><p>', 'ascii'),
          GB18030_BODY_BYTES,
          Buffer.from('</p></main></body></html>', 'ascii'),
        ]
        res.end(Buffer.concat(parts))
        return
      }

      if (reqPath === '/wechat-mp') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<html><head><title>忽略外层标题</title></head><body>
          <h1 id="activity-name">行业深度：AI工程交付白皮书</h1>
          <a id="js_name">前沿架构实验室</a>
          <em id="publish_time">2026-12-27</em>
          <div id="js_content">
            <p>第一段：零轮询事件网状架构。</p>
            <img data-src="https://mmbiz.qpic.cn/mmbiz_png/demo/0" alt="架构图" />
            <p>第二段：严格租户隔离。</p>
          </div>
        </body></html>`)
        return
      }

      if (reqPath === '/captcha-cf') {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<html><head><title>Just a moment...</title></head>
          <body><div class="cf-turnstile">Please verify you are human</div></body></html>`)
        return
      }

      if (reqPath === '/captcha-wechat') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<html><head><title>微信公众平台</title></head>
          <body><div class="weui-msg">当前环境异常，完成验证后即可继续访问 wappoc_appmsgcaptcha</div></body></html>`)
        return
      }

      if (reqPath === '/valid.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' })
        res.end(Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii'))
        return
      }

      if (reqPath === '/fake.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' })
        res.end(Buffer.from('<html>not a pdf</html>', 'utf8'))
        return
      }

      if (reqPath === '/binary.bin') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(Buffer.from([0x00, 0x01, 0x02, 0x03]))
        return
      }

      if (reqPath === '/redirect-to-private') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }

      if (reqPath === '/redirect-to-loopback') {
        res.writeHead(302, { Location: `http://127.0.0.1:${mockPort}/article` })
        res.end()
        return
      }

      if (reqPath === '/hop1') {
        res.writeHead(302, { Location: '/hop2' })
        res.end()
        return
      }
      if (reqPath === '/hop2') {
        res.writeHead(302, { Location: '/article' })
        res.end()
        return
      }

      if (reqPath === '/redirect-endless') {
        res.writeHead(302, { Location: '/article' })
        res.write('x'.repeat(1024))
        // Deliberately leave response open to prove client destroys redirect socket immediately!
        return
      }

      if (reqPath === '/loop1') {
        res.writeHead(302, { Location: '/loop2' })
        res.end()
        return
      }
      if (reqPath === '/loop2') {
        res.writeHead(302, { Location: '/loop3' })
        res.end()
        return
      }
      if (reqPath === '/loop3') {
        res.writeHead(302, { Location: '/loop4' })
        res.end()
        return
      }
      if (reqPath === '/loop4') {
        res.writeHead(302, { Location: '/article' })
        res.end()
        return
      }

      if (reqPath === '/oversize-stream') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        const chunk = Buffer.alloc(256 * 1024, 0x61) // 256 KiB chunk
        let sent = 0
        const push = () => {
          if (res.destroyed) return
          if (sent >= 24) {
            res.end()
            return
          }
          sent += 1
          res.write(chunk)
          setImmediate(push)
        }
        push()
        return
      }

      if (reqPath === '/gzip-bomb') {
        // 6 MiB of zeros compresses to ~6 KiB on the wire, but expands > 5 MiB when gunzipped!
        const bomb = gzipSync(Buffer.alloc(6 * 1024 * 1024, 0x41))
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'gzip',
        })
        res.end(bomb)
        return
      }

      if (reqPath === '/slow') {
        const t = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'text/plain' })
            res.end('too late')
          }
        }, 2_000)
        t.unref?.()
        return
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('not found')
    })

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    mockPort = (mockServer.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await closeDb()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('blocks the full IPv4/IPv6/CIDR/mapped/NAT64/Teredo/6to4/hostname/scheme SSRF matrix', async () => {
    const blockedIps = [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.12.34.56',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.0.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      '0:0:0:0:0:ffff:7f00:1',
      '::ffff:0:127.0.0.1',
      '64:ff9b::127.0.0.1',
      '2001::1',
      '2001:2::1',
      '2001:3::1',
      '2001:db8::1',
      '2002:7f00:0001::',
      '3fff::1',
      '0200::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe00::1',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
    ]
    for (const ip of blockedIps) {
      expect(isPublicIpAddress(ip), `expected ${ip} to be blocked`).toBe(false)
    }

    const publicIps = [
      '93.184.216.34',
      '1.1.1.1',
      '8.8.8.8',
      '100.63.255.254',
      '100.128.0.1',
      '172.15.255.254',
      '172.32.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
    ]
    for (const ip of publicIps) {
      expect(isPublicIpAddress(ip), `expected ${ip} to be allowed`).toBe(true)
    }

    const blockedUrls = [
      'file:///etc/passwd',
      'ftp://example.com/file.txt',
      'gopher://example.com:80/_GET',
      'http://user:pass@example.com/article',
      'http://localhost/admin',
      'http://localhost./admin',
      'http://sub.localhost/admin',
      'http://service.internal/secret',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.tencentyun.com/latest/meta-data/',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1/secret',
      'http://[::1]/secret',
      'http://[::ffff:127.0.0.1]/secret',
      'http://93.184.216.34:8080/nonstandard-port',
    ]
    for (const badUrl of blockedUrls) {
      await expect(ssrfFetch(badUrl), `expected ${badUrl} to fail`).rejects.toBeInstanceOf(HttpError)
    }
  })

  it('proves DNS-rebinding immunity (IP-pinned single lookup), blocks redirect-to-private & >3 hops, and enforces 5 MiB stream/gzip-bomb cap & timeout', async () => {
    const publicIp = '93.184.216.34'
    const testFetchOpts = {
      allowedPorts: new Set([80, 443, mockPort]),
      lookupFn: async () => [{ address: publicIp, family: 4 }],
      connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
    }

    // 1. DNS Rebinding simulation: 1st call returns public IP, 2nd call would return 127.0.0.1!
    // Proves lookupFn is invoked ONLY ONCE per hop and TCP socket pins directly to validated IP.
    let lookupCalls = 0
    observedHostHeaders = []
    const rebindRes = await ssrfFetch(`http://rebind.example.test:${mockPort}/article`, {
      allowedPorts: new Set([80, 443, mockPort]),
      lookupFn: async () => {
        lookupCalls += 1
        return lookupCalls === 1
          ? [{ address: publicIp, family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }]
      },
      connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
    })
    expect(lookupCalls).toBe(1)
    expect(rebindRes.pinnedIps).toEqual([publicIp])
    expect(observedHostHeaders).toContain(`rebind.example.test:${mockPort}`)

    // 2. Redirect to private IP / cloud metadata on hop 2 MUST be blocked
    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/redirect-to-private`, testFetchOpts),
    ).rejects.toMatchObject({ status: 400, code: 'url_ingest_ssrf_blocked' })

    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/redirect-to-loopback`, testFetchOpts),
    ).rejects.toMatchObject({ status: 400, code: 'url_ingest_ssrf_blocked' })

    // 3. Valid 2-hop redirect succeeds; 4-hop redirect (>3) blocked
    const twoHop = await ssrfFetch(`http://pub.example.test:${mockPort}/hop1`, testFetchOpts)
    expect(twoHop.redirectCount).toBe(2)
    expect(twoHop.finalUrl).toBe(`http://pub.example.test:${mockPort}/article`)

    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/loop1`, testFetchOpts),
    ).rejects.toMatchObject({ status: 400, code: 'url_ingest_too_many_redirects' })

    // 4. Streaming >5 MiB abort & gzip-bomb abort & media-type / fake-PDF rejection & timeout
    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/oversize-stream`, testFetchOpts),
    ).rejects.toMatchObject({ status: 413, code: 'url_ingest_too_large' })

    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/gzip-bomb`, testFetchOpts),
    ).rejects.toMatchObject({ status: 413, code: 'url_ingest_too_large' })

    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/binary.bin`, testFetchOpts),
    ).rejects.toMatchObject({ status: 415, code: 'url_ingest_unsupported_media_type' })

    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/fake.pdf`, testFetchOpts),
    ).rejects.toMatchObject({ status: 415, code: 'url_ingest_unsupported_media_type' })

    await expect(
      ssrfFetch(`http://pub.example.test:${mockPort}/slow`, {
        ...testFetchOpts,
        timeoutMs: 300,
      }),
    ).rejects.toMatchObject({ status: 504, code: 'url_ingest_timeout' })

    // P1-1: Slow DNS lookup respects timeoutMs & redirect with endless body completes immediately
    const dnsStart = Date.now()
    await expect(
      ssrfFetch(`http://slowdns.example.test:${mockPort}/article`, {
        ...testFetchOpts,
        timeoutMs: 250,
        lookupFn: () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({ status: 504, code: 'url_ingest_timeout' })
    expect(Date.now() - dnsStart).toBeLessThan(1_500)

    const endlessRedirect = await ssrfFetch(
      `http://pub.example.test:${mockPort}/redirect-endless`,
      { ...testFetchOpts, timeoutMs: 2_000 },
    )
    expect(endlessRedirect.redirectCount).toBe(1)
    expect(endlessRedirect.statusCode).toBe(200)
  })

  it('extracts UTF-8, GB18030, and WeChat MP HTML to clean Markdown and ethically stubs anti-bot/CAPTCHA pages', async () => {
    const publicIp = '93.184.216.34'
    const fetchOpts = {
      allowedPorts: new Set([80, 443, mockPort]),
      lookupFn: async () => [{ address: publicIp, family: 4 }],
      connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
    }

    // 1. UTF-8 general article with table, list, safe link, stripped script & javascript: link
    const artFetch = await ssrfFetch(`http://pub.example.test:${mockPort}/article`, fetchOpts)
    const artMd = extractHtmlToMarkdown({
      bytes: artFetch.body,
      sourceUrl: artFetch.sourceUrl,
      finalUrl: artFetch.finalUrl,
      statusCode: artFetch.statusCode,
      headerCharset: artFetch.charset,
    })
    expect(artMd.extractionStatus).toBe('extracted')
    expect(artMd.title).toBe('招标规范要点')
    expect(artMd.markdown).toContain('| 指标 | 要求 |')
    expect(artMd.markdown).toContain('- 支持私有化部署')
    expect(artMd.markdown).toContain('[官方规范](https://example.org/spec)')
    expect(artMd.markdown).not.toContain('javascript:alert')
    expect(artMd.markdown).not.toContain('window.evil')
    expect(artMd.markdown).not.toContain('导航条忽略')

    // 2. GB18030 Chinese government portal notice
    const gbFetch = await ssrfFetch(`http://gov.example.test:${mockPort}/gb18030`, fetchOpts)
    const gbMd = extractHtmlToMarkdown({
      bytes: gbFetch.body,
      sourceUrl: gbFetch.sourceUrl,
      finalUrl: gbFetch.finalUrl,
      statusCode: gbFetch.statusCode,
      headerCharset: gbFetch.charset,
    })
    expect(gbMd.detectedCharset).toBe('gb18030')
    expect(gbMd.title).toBe('中国政府采购招标公告')
    expect(gbMd.markdown).toContain('项目预算金额为500万元。')

    // 3. WeChat MP static HTML (`#js_content`, `#activity-name`, `#js_name`, `data-src`)
    const wxFetch = await ssrfFetch(`http://mp.weixin.qq.com:${mockPort}/wechat-mp`, fetchOpts)
    const wxMd = extractHtmlToMarkdown({
      bytes: wxFetch.body,
      sourceUrl: wxFetch.sourceUrl,
      finalUrl: wxFetch.finalUrl,
      statusCode: wxFetch.statusCode,
      headerCharset: wxFetch.charset,
    })
    expect(wxMd.extractionStatus).toBe('extracted')
    expect(wxMd.title).toBe('行业深度：AI工程交付白皮书')
    expect(wxMd.author).toBe('前沿架构实验室')
    expect(wxMd.publishedAt).toBe('2026-12-27')
    expect(wxMd.markdown).toContain('![架构图](https://mmbiz.qpic.cn/mmbiz_png/demo/0)')
    expect(wxMd.markdown).toContain('零轮询事件网状架构')

    // 4. Ethical anti-bot / CAPTCHA stubbing (Cloudflare Turnstile & WeChat 环境异常 — NEVER bypasses!)
    const cfFetch = await ssrfFetch(`http://gated.example.test:${mockPort}/captcha-cf`, fetchOpts)
    const cfMd = extractHtmlToMarkdown({
      bytes: cfFetch.body,
      sourceUrl: cfFetch.sourceUrl,
      finalUrl: cfFetch.finalUrl,
      statusCode: cfFetch.statusCode,
      headerCharset: cfFetch.charset,
    })
    expect(cfMd.extractionStatus).toBe('gated_metadata_only')
    expect(cfMd.gateReason).toContain('Turnstile')
    expect(cfMd.markdown).toContain('不会绕过验证码或反爬验证')

    const wxGateFetch = await ssrfFetch(
      `http://mp.weixin.qq.com:${mockPort}/captcha-wechat`,
      fetchOpts,
    )
    const wxGateMd = extractHtmlToMarkdown({
      bytes: wxGateFetch.body,
      sourceUrl: wxGateFetch.sourceUrl,
      finalUrl: wxGateFetch.finalUrl,
      statusCode: wxGateFetch.statusCode,
      headerCharset: wxGateFetch.charset,
    })
    expect(wxGateMd.extractionStatus).toBe('gated_metadata_only')
    expect(wxGateMd.gateReason).toContain('微信公众平台')

    // P0-1 & P0-1-rem: Linear O(N) ReDoS proof across 100 KB unclosed-tag & 1 MiB whitespace/tag payloads (< 2500ms even on 2-vCPU CI!)
    const adversarialPayloads = [
      '<meta property="og:title" '.repeat(3_500),
      '<a href="x" '.repeat(6_000),
      '<div id="js_content" '.repeat(4_500),
      '<!-- '.repeat(10_000) + '<script>'.repeat(5_000) + '<li>'.repeat(5_000) + '<table>'.repeat(4_000),
      ' '.repeat(1_000_000),
      '<li>'.repeat(250_000),
    ]
    const redosStart = Date.now()
    for (const badHtml of adversarialPayloads) {
      const out = extractHtmlToMarkdown({
        bytes: Buffer.from(badHtml, 'utf8'),
        sourceUrl: 'https://adversarial.example.test/dos',
        finalUrl: 'https://adversarial.example.test/dos',
        statusCode: 200,
      })
      expect(out.extractionStatus).toBe('extracted')
    }
    expect(Date.now() - redosStart).toBeLessThan(2500)
  })

  it('serves end-to-end HTTP routes (/api/container/v1/ingest/url, /api/ingest/url, endpoints CRUD, PDF passthrough, dedupe, and rate limit)', async () => {
    const publicIp = '93.184.216.34'
    const emitted: ExternalIngestMeshEventInput[] = []
    const { project: proj } = await store.createProject('usr_url_alice', { title: 'URL采集测试项目' })

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: {
        masterKey: 'e'.repeat(64),
        batchPollIntervalMs: 0,
      },
      claimScanIntervalMs: 0,
      emitMeshEvent: async (evt) => {
        emitted.push(evt)
        return { signalId: `sig_url_${emitted.length}` }
      },
      fetchOptions: {
        allowedPorts: new Set([80, 443, mockPort]),
        lookupFn: async () => [{ address: publicIp, family: 4 }],
        connectAddressMapper: () => ({ address: '127.0.0.1', family: 4 as const }),
      },
    })

    const auth = new AuthService({
      authMode: 'dev_header',
      bridgeToken: 'test-bridge-tok',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      cookieSecure: false,
    })
    const dummyConfig = {
      operatorSubjects: [],
      container: DEFAULT_GENERIC_CONTAINER,
      authMode: 'dev_header',
      sessionSecret: 'test-session-secret-0123456789abcdef',
    } as unknown as RuntimeConfig

    const routeCtx: ExternalIngestRouteContext = {
      config: dummyConfig,
      store,
      auth,
      accessGate: {} as AiAccessGateService,
      businessSyncReporter: {} as StoreBusinessSyncReporter,
      activeSseCleanups: new Set(),
      getBuildHash: () => 'test',
      externalIngest: domain,
    }
    const rateLimiter = createSubjectSlidingRateLimiter(3, 60_000)

    // Spin up a tiny HTTP wrapper exercising `tryRouteExternalIngest` end-to-end
    const apiServer = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const handled = await tryRouteExternalIngest(
          routeCtx,
          (req.method ?? 'GET').toUpperCase(),
          url.pathname,
          url,
          req,
          res,
          { rateLimiter },
        )
        if (!handled) {
          res.writeHead(404)
          res.end('not found')
        }
      } catch (err) {
        if (err instanceof HttpError) {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' }
          if (typeof err.details?.retryAfterSeconds === 'number') {
            headers['Retry-After'] = String(err.details.retryAfterSeconds)
          }
          res.writeHead(err.status, headers)
          res.end(JSON.stringify({ error: { code: err.code, message: err.message } }))
          return
        }
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'internal', message: String(err) } }))
      }
    })
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()))
    const apiPort = (apiServer.address() as AddressInfo).port
    const apiBase = `http://127.0.0.1:${apiPort}`

    try {
      // 1. Canonical POST /api/container/v1/ingest/url -> archives into project
      const r1 = await fetch(`${apiBase}/api/container/v1/ingest/url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-subject': 'usr_url_alice',
        },
        body: JSON.stringify({
          url: `http://pub.example.test:${mockPort}/article`,
          projectId: proj.id,
        }),
      })
      expect(r1.status).toBe(201)
      const body1 = (await r1.json()) as Record<string, unknown>
      expect(body1.ok).toBe(true)
      expect(body1.targetKind).toBe('project')
      expect(body1.targetProjectId).toBe(proj.id)
      expect(body1.extractionStatus).toBe('extracted')
      expect(body1.deduplicated).toBe(false)
      expect(String(body1.archivedPath)).toContain('01-原始资料/外部收件/')
      expect(body1.meshSignalId).toBe('sig_url_1')
      expect(emitted[0]!.trustLevel).toBe('untrusted_external')
      expect(JSON.stringify(emitted[0])).not.toContain('招标规范要点')

      // 2. Duplicate URL ingest -> 200 deduplicated
      const r2 = await fetch(`${apiBase}/api/container/v1/ingest/url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-subject': 'usr_url_alice',
        },
        body: JSON.stringify({
          url: `http://pub.example.test:${mockPort}/article`,
          projectId: proj.id,
        }),
      })
      expect(r2.status).toBe(200)
      const body2 = (await r2.json()) as Record<string, unknown>
      expect(body2.deduplicated).toBe(true)
      expect(body2.archivedFileId).toBe(body1.archivedFileId)

      // 3. V5 alias POST /api/ingest/url with PDF -> Personal Space fallback
      const r3 = await fetch(`${apiBase}/api/ingest/url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-subject': 'usr_url_alice',
        },
        body: JSON.stringify({
          url: `http://pub.example.test:${mockPort}/valid.pdf`,
        }),
      })
      expect(r3.status).toBe(201)
      const body3 = (await r3.json()) as Record<string, unknown>
      expect(body3.targetKind).toBe('personal_space')
      expect(body3.extractionStatus).toBe('pdf_passthrough')
      expect(String(body3.archivedPath)).toMatch(/^外部收件箱\//)

      // 4. 4th call within 60s hits per-subject sliding rate limit (3/min configured for test) -> 429 + Retry-After
      const r4 = await fetch(`${apiBase}/api/ingest/url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-subject': 'usr_url_alice',
        },
        body: JSON.stringify({ url: `http://pub.example.test:${mockPort}/gb18030` }),
      })
      expect(r4.status).toBe(429)
      expect(Number(r4.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

      // 5. Guest rejected 403
      const rGuest = await fetch(`${apiBase}/api/ingest/url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-subject': 'gst_anonymous_1',
        },
        body: JSON.stringify({ url: `http://pub.example.test:${mockPort}/article` }),
      })
      expect(rGuest.status).toBe(403)

      // 6. Endpoints & batches REST routes work cleanly & preserve tenant isolation
      const epListRes = await fetch(`${apiBase}/api/container/v1/external-endpoints`, {
        headers: { 'x-subject': 'usr_url_alice' },
      })
      expect(epListRes.status).toBe(200)
      const epList = (await epListRes.json()) as { endpoints: Array<{ id: string; kind: string }> }
      expect(epList.endpoints.some((e) => e.kind === 'url_ingest')).toBe(true)

      const batchesRes = await fetch(`${apiBase}/api/container/v1/external-ingest/batches`, {
        headers: { 'x-subject': 'usr_url_alice' },
      })
      expect(batchesRes.status).toBe(200)
      const batchesBody = (await batchesRes.json()) as { batches: unknown[] }
      expect(batchesBody.batches.length).toBeGreaterThanOrEqual(2)
    } finally {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()))
    }
  })
})
