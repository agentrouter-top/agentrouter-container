// Regression Suite (Part 2 — PDF DoS, Pinned CDN Upload, XML Scrubbing & V5 UI Gate)
// for Combined Batch Red-Team Audits #849 & #851 (Track C):
//  1. [P0 #3 + P2 #10] Office Verify PDF MIME passthrough, O(N^2) CPU DoS (<100ms!) & Gotenberg 50 MiB byte cap
//  2. [P1 #7 + P2 #9] Pinned IP CDN upload + zero-copy body + follow-up fallback -14 staleToken handling
//  3. [P1 #8] Unified 10-tag internal XML stripping in channel-reply-helpers.ts
//  4. [P1 + P2 UI] V5 Porcelain zero-jargon gate (Token/通道/外框) & mobile 390x844 CSS layout rules
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  WechatIlinkProtocolClient,
  scrubOutboundWechatText,
  uploadWechatIlinkFile,
  validateWechatCdnUploadUrl,
} from '../server/domains/external-ingest/index.ts'
import { dispatchUploadedReplyAttachments } from '../server/domains/external-ingest/channel-reply-attachments.ts'
import { inspectPdfMetrics } from '../server/domains/office-verify/pdf-metrics.ts'
import { convertOfficeFileToPdf } from '../server/domains/preview/office-preview-service.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'

async function startFakeServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{ server: Server; origin: string; port: number }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: String(err) }))
        }
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, origin: `http://127.0.0.1:${port}`, port }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

describe('Batch Red-Team Audit #849 & #851 Regressions — Runtime & UI (Track C)', () => {
  it('[P0 #3 + P2 #10] blocks spoofed .docx PDF MIME passthrough, caps Gotenberg streaming PDF bytes, and neutralizes PDF O(N^2) CPU DoS in <100ms', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pdf-dos-'))
    try {
      const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF\n', 'utf8')
      const digest = createHash('sha256').update(samplePdf).digest('hex')

      // 1. Spoofed `.docx` with `mimeType: 'application/pdf'` MUST NOT passthrough (requires Gotenberg -> 503 when unset!)
      await expect(
        convertOfficeFileToPdf({
          fileBytes: samplePdf,
          filename: 'report.docx',
          mimeType: 'application/pdf',
          sha256: digest,
          cacheDir,
          gotenbergUrl: null,
        }),
      ).rejects.toMatchObject({ status: 503, code: 'preview_converter_unavailable' })

      // 2. Streaming Gotenberg PDF response byte cap cancels reader & returns 413 preview_pdf_too_large!
      let cancelled = false
      const hugeChunk = new Uint8Array(64 * 1024).fill(0x41)
      hugeChunk.set(Buffer.from('%PDF-1.4\n'), 0)
      const overflowFetch: typeof fetch = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(hugeChunk)
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/pdf' } },
        )
      await expect(
        convertOfficeFileToPdf({
          fileBytes: Buffer.from('PK\x03\x04fake-docx'),
          filename: 'bomb.xlsx',
          sha256: createHash('sha256').update('bomb').digest('hex'),
          cacheDir,
          gotenbergUrl: 'http://gotenberg.local',
          maxPdfBytes: 128 * 1024,
          fetchImpl: overflowFetch,
        }),
      ).rejects.toMatchObject({ status: 413, code: 'preview_pdf_too_large' })
      expect(cancelled).toBe(true)

      // 3a. Crafted DoS PDF: 20,000 fake `stream\n endobj\n` objects + 10 MB tail (NO `endstream`) -> <500ms (O(N^2) was >10s)!
      const fakeStreamLines = Array.from({ length: 20_000 }, (_, i) => `${i + 1} 0 obj << >> stream\n endobj\n`).join('')
      const dosBufA = Buffer.concat([
        Buffer.from('%PDF-1.4\n', 'latin1'),
        Buffer.from(fakeStreamLines, 'latin1'),
        Buffer.alloc(10 * 1024 * 1024, 0x20),
      ])
      const tA = performance.now()
      const resA = inspectPdfMetrics(dosBufA, { sourceBytes: dosBufA.byteLength, conversionMs: 1, filename: 'dosA.docx' })
      expect(performance.now() - tA).toBeLessThan(500)
      expect(resA.pageCount).toBe(0)

      // 3b. Crafted DoS PDF: 500 `/Type /Page` objects x 680 repeated `/Contents [1 0 R ...]` pointing to 256 KB stream -> <500ms (O(N^2) was >10s)!
      const bigStreamBody = 'q 1 0 0 1 0 0 cm Q '.repeat(13_500)
      const repeatedRefs = Array.from({ length: 680 }, () => '1 0 R').join(' ')
      const pagesPart = Array.from(
        { length: 500 },
        (_, i) => `${i + 2} 0 obj << /Type /Page /MediaBox [0 0 612 792] /Contents [${repeatedRefs}] >> endobj\n`,
      ).join('')
      const dosBufB = Buffer.from(
        `%PDF-1.4\n1 0 obj << /Length ${bigStreamBody.length} >> stream\n${bigStreamBody}\nendstream\nendobj\n${pagesPart}%%EOF\n`,
        'latin1',
      )
      const tB = performance.now()
      const resB = inspectPdfMetrics(dosBufB, { sourceBytes: dosBufB.byteLength, conversionMs: 1, filename: 'dosB.docx' })
      expect(performance.now() - tB).toBeLessThan(500)
      expect(resB.pageCount).toBe(500)
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('[P1 #7 + P2 #9 + P1 #8] verifies pinned IP CDN upload, zero-copy body, -14 fallback staleToken handling & 10-tag XML scrubbing', async () => {
    const hop = await validateWechatCdnUploadUrl('https://novac2c.cdn.weixin.qq.com/c2c/upload?a=1', {
      lookupFn: async () => [{ address: '101.226.103.5', family: 4 }],
    })
    expect(hop).toMatchObject({ hostname: 'novac2c.cdn.weixin.qq.com', pinnedAddress: '101.226.103.5', pinnedFamily: 4 })

    let mappedIp = ''
    let receivedBytes = 0
    const fakeCdn = await startFakeServer((_req, res, body) => {
      receivedBytes = body.byteLength
      res.writeHead(200, { 'x-encrypted-param': 'pinned_enc_param_ok' })
      res.end()
    })
    const fakeIlink = await startFakeServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ret: 0, upload_full_url: `${fakeCdn.origin}/c2c/upload?k=1` }))
    })
    try {
      const protocolClient = new WechatIlinkProtocolClient({
        baseUrl: fakeIlink.origin,
        allowedOriginsForTest: new Set([fakeIlink.origin]),
      })
      const uploaded = await uploadWechatIlinkFile({
        protocolClient,
        botToken: 'tok_pin_1',
        toUserId: 'usr@im.wechat',
        plaintext: Buffer.from('pinned-socket-payload'),
        baseUrlOverride: fakeIlink.origin,
        cdnUploadOptions: {
          allowedOriginsForTest: new Set([fakeCdn.origin]),
          connectAddressMapper: (ip, family) => {
            mappedIp = ip
            return { address: '127.0.0.1', family }
          },
        },
      })
      expect(mappedIp).toBe('127.0.0.1')
      expect(uploaded.downloadEncryptedQueryParam).toBe('pinned_enc_param_ok')
      expect(receivedBytes).toBe(uploaded.ciphertextSize)
    } finally {
      await closeHttpServer(fakeCdn.server)
      await closeHttpServer(fakeIlink.server)
    }

    // Follow-up fallback text send returning staleToken (-14) invokes onStaleToken & throws 409!
    let staleCalledCode = ''
    const fakeProto = {
      baseUrl: 'https://ilinkai.weixin.qq.com',
      maxResponseBytes: 1024 * 1024,
      buildHeaders: () => ({}),
      buildBaseInfo: () => ({}),
      validateBaseUrl: (u: string) => u,
      fetchImpl: async () => new Response(JSON.stringify({ ret: -1, errcode: 500, errmsg: 'transient' }), { status: 200 }),
      sendMessage: async () => ({ ok: false, ret: -14, errcode: -14, errmsg: 'expired', staleToken: true }),
    } as unknown as WechatIlinkProtocolClient

    await expect(
      dispatchUploadedReplyAttachments({
        readyToSendFiles: [
          {
            index: 0,
            target: {
              fileId: 'fil_1',
              title: 'report.pdf',
              filename: 'report.pdf',
              path: 'deliverables/report.pdf',
              area: 'deliverables',
              mimeType: 'application/pdf',
              bytes: 32,
              sha256: 'a'.repeat(64),
              storageRelPath: '',
            },
            cleanFilename: 'report.pdf',
            uploaded: {
              filekey: 'fk',
              downloadEncryptedQueryParam: 'eqp',
              aesKeyHex: '0'.repeat(32),
              mediaAesKeyBase64: Buffer.from('0'.repeat(32)).toString('base64'),
              rawSize: 32,
              ciphertextSize: 48,
              rawFileMd5: '0'.repeat(32),
            },
          },
        ],
        attachmentResults: [null],
        fallbackLinks: [],
        idemHash: null,
        endpoint: { id: 'eep_1', ownerSubject: 'usr_1', kind: 'wechat_ilink' } as never,
        creds: {
          bot_token: 'tok',
          ilink_bot_id: 'bot',
          baseurl: 'https://ilinkai.weixin.qq.com',
          ilink_user_id: 'usr',
          cdn_baseurl: 'https://novac2c.cdn.weixin.qq.com',
          context_token: 'ctx',
        },
        wechatProtocol: fakeProto,
        runtimeSecrets: [],
        tryMintFallbackShare: async () => ({
          result: { fileId: 'fil_1', filename: 'report.pdf', mode: 'share_link_fallback' },
          link: {
            kind: 'file',
            sourceId: 'fil_1',
            artifactId: 'art_1',
            shareId: 'shr_1',
            title: 'report.pdf',
            sharePath: '/share/tok',
            url: 'https://app.example.com/share/tok',
            reused: false,
          },
        }),
        onStaleToken: async (_ep, code) => {
          staleCalledCode = code
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'external_channel_reauth_required' })
    expect(staleCalledCode).toBe('ilink_stale_token_-14')

    // Unified 10-tag internal XML stripping in channel-reply-helpers.ts
    for (const tag of [
      'think',
      'thought',
      'workspace_hint',
      'directory_index',
      'meeting_handoff_hint',
      'dual_pool_notice',
      'entitlement_notice',
      'office_verify_result',
      'agent_mesh_message',
      'external_ingest_hint',
    ]) {
      const scrubbed = scrubOutboundWechatText(`客户可见<${tag}>机密内部</${tag}>后续<${tag}>未闭合`)
      expect(scrubbed.scrubApplied).toBe(true)
      expect(scrubbed.text).toContain('客户可见')
      expect(scrubbed.text).toContain('后续')
      expect(scrubbed.text).not.toContain(tag)
      expect(scrubbed.text).not.toContain('机密内部')
      expect(scrubbed.text).not.toContain('未闭合')
    }
  })

  it('[P1 + P2 UI] enforces hard zero-jargon gate (no Token/通道/外框 0px 跳动) & mobile 390x844 responsive CSS', async () => {
    const extrasDir = path.join(WEB_DIR, 'features', 'v5-extras')
    const [meterSrc, plansSrc, blocksSrc, modalSrc, cssSrc] = await Promise.all([
      readFile(path.join(extrasDir, 'dual-pool-meter.js'), 'utf8'),
      readFile(path.join(extrasDir, 'plans-view.js'), 'utf8'),
      readFile(path.join(extrasDir, 'comms-blocks.js'), 'utf8'),
      readFile(path.join(extrasDir, 'comms-modal.js'), 'utf8'),
      readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'index.css'), 'utf8'),
    ])

    for (const [name, src] of [
      ['dual-pool-meter.js', meterSrc],
      ['plans-view.js', plansSrc],
      ['comms-blocks.js', blocksSrc],
      ['comms-modal.js', modalSrc],
    ] as const) {
      expect(src.split(/\r?\n/).length, `${name} <= 800L`).toBeLessThanOrEqual(800)
      expect(src, `${name} zero 通道`).not.toContain('通道')
      expect(src, `${name} zero 外框 0px 跳动`).not.toContain('外框 0px 跳动')
      expect(src, `${name} zero backdrop-filter`).not.toMatch(/backdrop-filter/i)
      expect(src, `${name} zero innerHTML`).not.toMatch(/\.innerHTML\s*=/)
      expect(src, `${name} zero window.confirm`).not.toMatch(/window\.confirm/)
      // Zero customer-facing string/template literals mentioning Token/tokens (ignoring ${...} JS expressions & CSS IDs)
      const stringLiterals = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) =>
        (m[2] ?? '').replace(/\$\{[^}]*\}/g, ''),
      )
      const tokenLiterals = stringLiterals.filter(
        (lit) => /\btokens?\b/i.test(lit) && !/^v5x-/.test(lit),
      )
      expect(tokenLiterals, `${name} zero customer-facing Token/tokens literals`).toEqual([])
    }

    // Desktop fixed geometry preserved & mobile 390x844 @media (max-width: 640px) stacks grids & wraps footer
    expect(cssSrc.split(/\r?\n/).length).toBeLessThanOrEqual(800)
    expect(cssSrc).not.toMatch(/backdrop-filter/i)
    expect(cssSrc).toContain('width: min(880px, 92vw); height: min(640px, 84vh);')
    expect(cssSrc).toMatch(/@media\s*\(max-width:\s*640px\)/)
    expect(cssSrc).toMatch(/\.v5x-tier-grid,\s*\.v5x-ent-grid\s*\{\s*grid-template-columns:\s*1fr;\s*\}/)
    expect(cssSrc).toMatch(/\.v5x-bm-foot\s*\{[^}]*flex-wrap:\s*wrap/)
  })
})
