import http from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { markdownToDocxBuffer } from '../server/docx-export.ts'
import { startContainerRuntime } from '../server/index.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }

  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

const SAMPLE_ZH_MARKDOWN = `# 智慧园区综合运维技术方案

## 1. 项目概述与目标

本项目面向**千万级智慧园区综合运维服务**，覆盖网络核心、服务器集群、楼宇自控与安防子系统。

> 核心服务承诺：7×24 小时本地驻场，故障接报后 15 分钟内响应，核心业务 SLA ≥ 99.95%。

## 2. 服务响应等级与 SLA 矩阵

| 故障级别 | 响应时限 | 到场时限 | 恢复目标 |
| --- | :---: | :---: | --- |
| P1 重大故障 | 15 分钟 | 30 分钟 | 2 小时内 |
| P2 一般故障 | 30 分钟 | 2 小时 | 4 小时内 |
| P3 日常巡检 | 2 小时 | 1 工作日 | 当日闭环 |

## 3. 驻场团队与交付清单

- 项目经理 1 名（持有 \`PMP\` 认证与大型园区运维经验）
- 高级网络与安全工程师 6 名
- [x] 已完成评分点逐条响应自检
- [ ] 终稿签章与归档

1. 每日巡检台账归档
2. 月度 SLA 达成率复盘报告

---

*本文档由序章多 Agent 协同生成。*
`

describe('Document Canvas Backend: DOCX Export, Quota-Exempt Export, Quote Messages & Self-Hosted Vendor Serving', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('converts Chinese Markdown with headings, bold, lists and GFM tables into a valid .docx archive', async () => {
    const buf = await markdownToDocxBuffer({
      markdown: SAMPLE_ZH_MARKDOWN,
      title: '智慧园区综合运维技术方案',
      version: 'v1.0',
    })

    // Verify ZIP PK magic signature 50 4B 03 04
    expect(buf.byteLength).toBeGreaterThan(2000)
    expect(buf[0]).toBe(0x50)
    expect(buf[1]).toBe(0x4b)
    expect(buf[2]).toBe(0x03)
    expect(buf[3]).toBe(0x04)

    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')?.async('string')
    expect(docXml).toBeTruthy()
    expect(docXml).toContain('智慧园区综合运维技术方案')
    expect(docXml).toContain('千万级智慧园区综合运维服务')
    expect(docXml).toContain('P1 重大故障')
    expect(docXml).toContain('EFEBF7') // GFM table shaded header
    expect(docXml).toContain('Microsoft YaHei')
  })

  it(
    'exports Markdown and native .docx via /export?format=docx, stays accessible when blocked_hard_cap, supports quote messages, and serves/guards /vendor/* assets',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-doc-canvas-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_doc_canvas_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '50000',
        USAGE_QUOTA_OVERAGE_MODE: 'hard_stop',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const subject = 'doc_canvas_customer'
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-doc1' })

      // 1. Static self-hosted vendor routes + path traversal guard
      const vendorChecks = [
        '/vendor/tiptap-doc-bundle.min.js',
        '/vendor/docx-preview-bundle.min.js',
        '/vendor/pdfjs/pdf.min.mjs',
        '/vendor/pdfjs/pdf.worker.min.mjs',
      ]
      for (const route of vendorChecks) {
        const res = await fetch(`${baseUrl}${route}`)
        expect(res.status, `Expected 200 for ${route}`).toBe(200)
        expect(res.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
        expect(res.headers.get('cache-control')).toContain('max-age=86400')
        const text = await res.text()
        expect(text.length).toBeGreaterThan(1000)
      }

      const traversalPaths = [
        '/vendor/%2e%2e%2f%2e%2e%2fpackage.json',
        '/vendor/..%5c..%5cpackage.json',
        '/vendor/%2e%2e%2fserver/http.ts',
      ]
      for (const badPath of traversalPaths) {
        const res = await fetch(`${baseUrl}${badPath}`)
        expect(res.status, `Expected 403 for ${badPath}`).toBe(403)
      }

      // Raw HTTP request with unnormalized `..` segments also returns 403
      const rawStatus = await new Promise<number>((resolve, reject) => {
        const u = new URL(baseUrl)
        const req = http.request(
          { hostname: u.hostname, port: u.port, path: '/vendor/../../package.json', method: 'GET' },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on('error', reject)
        req.end()
      })
      expect(rawStatus).toBe(403)

      // 2. Create project & upload Markdown + native DOCX deliverables via bridge
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: '智慧园区运维技术标', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const mdUpload = await bridge.uploadFile(project.id, {
        area: 'deliverables',
        path: 'v1.0/智慧园区技术方案_v1.0.md',
        filename: '智慧园区技术方案_v1.0.md',
        mimeType: 'text/markdown; charset=utf-8',
        version: 'v1.0',
        data: Buffer.from(SAMPLE_ZH_MARKDOWN, 'utf8'),
      })

      const nativeDocxBytes = await markdownToDocxBuffer({
        markdown: '# 原生 Word 成稿\n\n这是原生 `.docx` 文件测试内容。',
        title: '原生 Word 成稿',
        version: 'v1.0',
      })
      const docxUpload = await bridge.uploadFile(project.id, {
        area: 'deliverables',
        path: 'v1.0/原生方案_v1.0.docx',
        filename: '原生方案_v1.0.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        version: 'v1.0',
        data: nativeDocxBytes,
      })

      // 3. Test quote-augmented customer revision message
      const quoteMsgRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          body: '请把响应时限从 4 小时改为 15 分钟内',
          quote: {
            fileId: mdUpload.file.id,
            filename: '智慧园区技术方案_v1.0.md',
            sectionTitle: '2. 服务响应等级与 SLA 矩阵',
            selectedText: 'P2 一般故障 4 小时内恢复',
          },
        }),
      })
      expect(quoteMsgRes.status).toBe(201)
      const quoteEvt = (await quoteMsgRes.json()) as { event: { payload: { kind: string; body: string } } }
      expect(quoteEvt.event.payload.body).toContain('【引用修订】')
      expect(quoteEvt.event.payload.body).toContain('智慧园区技术方案_v1.0.md')
      expect(quoteEvt.event.payload.body).toContain('2. 服务响应等级与 SLA 矩阵')
      expect(quoteEvt.event.payload.body).toContain('请把响应时限从 4 小时改为 15 分钟内')

      // 4. Hit hard cap (`blocked_hard_cap`) so messaging is blocked (403)
      const usageRep = await bridge.reportUsage(project.id, {
        idempotencyKey: 'doc_canvas_hard_cap',
        lane: 'worker',
        runner: 'agy',
        conversationId: 'conv_doc_1',
        steps: [{ stepIndex: 1, inputTokens: 60_000, outputTokens: 0 }],
      })
      expect(usageRep.usageSummary.quotaStatus).toBe('blocked_hard_cap')

      const blockedMsgRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Quota blocked check' }),
      })
      expect(blockedMsgRes.status).toBe(403)

      // 5. Verify GET /export?format=docx STILL returns 200 OK with real .docx ZIP even when blocked_hard_cap!
      const exportMdRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${mdUpload.file.id}/export?format=docx`,
        { headers: { 'X-Subject': subject } },
      )
      expect(exportMdRes.status).toBe(200)
      expect(exportMdRes.headers.get('content-type')).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      )
      expect(exportMdRes.headers.get('content-disposition')).toContain(
        encodeURIComponent('智慧园区技术方案_v1.0.docx'),
      )
      const exportedBuf = Buffer.from(await exportMdRes.arrayBuffer())
      expect(exportedBuf[0]).toBe(0x50)
      expect(exportedBuf[1]).toBe(0x4b)
      expect(exportedBuf[2]).toBe(0x03)
      expect(exportedBuf[3]).toBe(0x04)

      const exportedZip = await JSZip.loadAsync(exportedBuf)
      const exportedXml = await exportedZip.file('word/document.xml')?.async('string')
      expect(exportedXml).toContain('智慧园区综合运维技术方案')
      expect(exportedXml).toContain('服务响应等级与 SLA 矩阵')
      expect(exportedXml).toContain('P1 重大故障')

      // 6. Native .docx export streams original bytes directly
      const exportDocxRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${docxUpload.file.id}/export?format=docx`,
        { headers: { 'X-Subject': subject } },
      )
      expect(exportDocxRes.status).toBe(200)
      expect(exportDocxRes.headers.get('x-content-sha256')).toBe(docxUpload.file.sha256)
      const streamedDocx = Buffer.from(await exportDocxRes.arrayBuffer())
      expect(streamedDocx.equals(nativeDocxBytes)).toBe(true)

      // 7. Subject ownership guard on export
      const wrongSubjectRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${mdUpload.file.id}/export?format=docx`,
        { headers: { 'X-Subject': 'intruder_user' } },
      )
      expect(wrongSubjectRes.status).toBe(403)

      // 8. Invalid export format returns 400
      const badFormatRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${mdUpload.file.id}/export?format=odt`,
        { headers: { 'X-Subject': subject } },
      )
      expect(badFormatRes.status).toBe(400)
    },
  )

  it('vendors the browser-compatible pdfjs-dist legacy build with ES2025/ES2026 polyfills for Chrome <145 / Safari <26.2', async () => {
    const webVendorPdfDir = path.resolve(import.meta.dirname, '..', 'web', 'vendor', 'pdfjs')
    for (const filename of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
      const code = await readFile(path.join(webVendorPdfDir, filename), 'utf8')
      expect(code.length, `${filename} should be non-empty`).toBeGreaterThan(200_000)
      // pdfjs-dist@6.x calls Map/WeakMap.prototype.getOrInsertComputed, Math.sumPrecise, and
      // Uint8Array.fromBase64 during page.render(); non-legacy builds omit core-js polyfills
      // and crash with `TypeError: ...getOrInsertComputed is not a function` on Chrome < 145.
      expect(code, `${filename} must polyfill Map.prototype.getOrInsertComputed`).toContain('target:"Map"')
      expect(code, `${filename} must polyfill WeakMap.prototype.getOrInsertComputed`).toContain('target:"WeakMap"')
      expect(code, `${filename} must include getOrInsertComputed polyfill`).toContain('getOrInsertComputed')
      expect(code, `${filename} must include sumPrecise polyfill`).toContain('sumPrecise')
      expect(code, `${filename} must include fromBase64 polyfill`).toContain('fromBase64')
    }
  })
})
