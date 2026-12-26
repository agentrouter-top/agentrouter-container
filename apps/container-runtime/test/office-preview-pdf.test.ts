import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyPreviewKind,
  isGotenbergConvertibleFile,
  withPreviewKind,
} from '../server/domains/personal-space/preview-classifier.ts'
import {
  convertOfficeFileToPdf,
  hasPdfMagicHeader,
} from '../server/domains/preview/office-preview-service.ts'
import { startContainerRuntime } from '../server/index.ts'

const SAMPLE_PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n')

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

async function createPgliteDb() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function startMockGotenberg(handler: (reqInfo: { url: string; contentType: string; bodyText: string }) => { status: number; body: Uint8Array | string }) {
  const calls: Array<{ url: string; contentType: string; bodyText: string }> = []
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const reqInfo = {
      url: req.url || '/',
      contentType: String(req.headers['content-type'] || ''),
      bodyText,
    }
    calls.push(reqInfo)
    const reply = handler(reqInfo)
    res.writeHead(reply.status, {
      'Content-Type': reply.status === 200 ? 'application/pdf' : 'text/plain',
    })
    res.end(typeof reply.body === 'string' ? reply.body : Buffer.from(reply.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Universal Office Preview-PDF Service & Classifier', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('recognizes all Office/WPS convertible formats without breaking canonical PREVIEW_KINDS', () => {
    const convertible = [
      'legacy.doc', 'modern.docx', 'memo.rtf', 'draft.odt', 'report.wps',
      'slides.ppt', 'deck.pptx', 'deck.odp', 'deck.dps',
      'sheet.xls', 'sheet.xlsx', 'sheet.ods', 'sheet.et',
    ]
    for (const name of convertible) {
      expect(isGotenbergConvertibleFile(name), `${name} should be convertible`).toBe(true)
    }
    expect(isGotenbergConvertibleFile('archive.zip')).toBe(false)
    expect(isGotenbergConvertibleFile('scan.png')).toBe(false)
    expect(isGotenbergConvertibleFile('vector.svg', 'image/svg+xml')).toBe(false)

    // Existing PREVIEW_KINDS contract remains untouched
    expect(classifyPreviewKind('deck.pptx')).toBe('binary')
    expect(withPreviewKind({ filename: 'deck.pptx', mimeType: 'application/octet-stream' })).toMatchObject({
      previewKind: 'binary',
      previewConvertible: true,
    })
  })

  it('converts via Gotenberg multipart, validates %PDF-, caches by sha256, deduplicates concurrent calls, and handles 503/invalid responses', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ar-office-preview-unit-'))
    tempDirs.push(cacheDir)

    const srcBytes = new TextEncoder().encode('legacy-word-binary-payload')
    const digest = sha256Hex(srcBytes)

    // 1. Unconfigured Gotenberg -> 503 preview_converter_unavailable
    await expect(
      convertOfficeFileToPdf({
        fileBytes: srcBytes,
        filename: '旧版标书.doc',
        sha256: digest,
        cacheDir,
        gotenbergUrl: null,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'preview_converter_unavailable' })

    // 2. Invalid sha256 traversal rejected with 400
    await expect(
      convertOfficeFileToPdf({
        fileBytes: srcBytes,
        filename: '旧版标书.doc',
        sha256: '../etc/passwd',
        cacheDir,
        gotenbergUrl: 'http://127.0.0.1:3000',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_sha256' })

    // 3. Invalid non-PDF upstream response rejected with 502
    await expect(
      convertOfficeFileToPdf({
        fileBytes: srcBytes,
        filename: '旧版标书.doc',
        sha256: digest,
        cacheDir,
        gotenbergUrl: 'http://gotenberg.local',
        fetchImpl: async () => new Response('<html>not a pdf</html>', { status: 200 }),
      }),
    ).rejects.toMatchObject({ status: 502, code: 'invalid_preview_pdf' })

    // 4. Valid Gotenberg multipart conversion + concurrent in-flight dedup + disk cache HIT
    let fetchCalls = 0
    let seenUrl = ''
    let seenFilename = ''
    const mockFetch: typeof fetch = async (input, init) => {
      fetchCalls += 1
      seenUrl = String(input)
      const form = init?.body as FormData
      const filePart = form.get('files') as File
      seenFilename = filePart?.name || ''
      await new Promise((r) => setTimeout(r, 25))
      return new Response(SAMPLE_PDF_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      })
    }

    const [r1, r2] = await Promise.all([
      convertOfficeFileToPdf({
        fileBytes: srcBytes,
        filename: '季度汇报.pptx',
        sha256: digest,
        cacheDir,
        gotenbergUrl: 'http://gotenberg.local/',
        fetchImpl: mockFetch,
      }),
      convertOfficeFileToPdf({
        fileBytes: srcBytes,
        filename: '季度汇报.pptx',
        sha256: digest,
        cacheDir,
        gotenbergUrl: 'http://gotenberg.local/',
        fetchImpl: mockFetch,
      }),
    ])

    expect(fetchCalls).toBe(1)
    expect(seenUrl).toBe('http://gotenberg.local/forms/libreoffice/convert')
    expect(seenFilename).toBe('document.pptx')
    expect(hasPdfMagicHeader(r1.pdfBytes)).toBe(true)
    expect(hasPdfMagicHeader(r2.pdfBytes)).toBe(true)
    expect([r1.cacheStatus, r2.cacheStatus].sort()).toEqual(['HIT', 'MISS'])

    // Verify cached PDF persisted on disk at .preview-cache/<sha256>.pdf
    const cachedStat = await stat(path.join(cacheDir, '.preview-cache', `${digest}.pdf`))
    expect(cachedStat.size).toBe(SAMPLE_PDF_BYTES.byteLength)

    // Subsequent call hits disk cache immediately with ZERO fetch calls
    const r3 = await convertOfficeFileToPdf({
      fileBytes: srcBytes,
      filename: '季度汇报.pptx',
      sha256: digest,
      cacheDir,
      gotenbergUrl: null, // even without Gotenberg URL, cache HIT still serves!
    })
    expect(r3.cacheStatus).toBe('HIT')
    expect(fetchCalls).toBe(1)
  })
})

describe('Office Preview-PDF HTTP Endpoints (Project, Personal Space, 503 & manual_release Guard)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('serves /preview-pdf for project & personal-space files with sha256 cache HIT/MISS and enforces manual_release working-area guard', async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-office-http-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const db = await createPgliteDb()
    cleanups.push(() => db.close())

    const gotenberg = await startMockGotenberg(() => ({
      status: 200,
      body: SAMPLE_PDF_BYTES,
    }))
    cleanups.push(() => gotenberg.close())

    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'bridge-secret-preview',
      AUTH_MODE: 'dev_header',
      OPERATOR_SUBJECTS: 'ops_admin',
      DELIVERY_RELEASE_MODE: 'manual_release',
      OFFICE_PREVIEW_GOTENBERG_URL: gotenberg.url,
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => runtime.close())

    const base = runtime.baseUrl
    const custHeaders = { 'X-Subject': 'cust_preview_1', 'X-Name': 'Preview Customer' }
    const opsHeaders = { 'X-Subject': 'ops_admin', 'X-Name': 'Ops Admin' }

    // 1. Create a project as customer
    const projRes = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST',
      headers: { ...custHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'PPT 与旧版 DOC 预览测试' }),
    })
    expect(projRes.status).toBe(201)
    const { project } = (await projRes.json()) as { project: { id: string } }

    // 2. Upload a .pptx into project inputs
    const pptBytes = new TextEncoder().encode('fake-pptx-zip-bytes-123')
    const upRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        ...custHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': encodeURIComponent('slides/项目汇报.pptx'),
        'X-Sandbox-Filename': encodeURIComponent('项目汇报.pptx'),
        'X-Sandbox-Mime-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      },
      body: pptBytes,
    })
    expect(upRes.status).toBe(201)
    const { file: inputFile } = (await upRes.json()) as { file: { id: string } }

    // 3. First GET /api/container/v1/projects/:id/files/:fileId/preview-pdf -> MISS
    const p1 = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${inputFile.id}/preview-pdf`, {
      headers: custHeaders,
    })
    expect(p1.status).toBe(200)
    expect(p1.headers.get('content-type')).toBe('application/pdf')
    expect(p1.headers.get('x-preview-cache')).toBe('MISS')
    expect(p1.headers.get('cache-control')).toBe('private, max-age=3600')
    expect(p1.headers.get('x-content-type-options')).toBe('nosniff')
    expect(p1.headers.get('content-disposition')).toContain('inline;')
    expect(hasPdfMagicHeader(new Uint8Array(await p1.arrayBuffer()))).toBe(true)
    expect(gotenberg.calls).toHaveLength(1)
    expect(gotenberg.calls[0]?.url).toBe('/forms/libreoffice/convert')
    expect(gotenberg.calls[0]?.bodyText).toContain('filename="document.pptx"')

    // 4. Second GET (via V5 alias `/api/projects/:id/files/:fileId/preview-pdf`) -> HIT (0 extra Gotenberg calls!)
    const p2 = await fetch(`${base}/api/projects/${project.id}/files/${inputFile.id}/preview-pdf`, {
      headers: custHeaders,
    })
    expect(p2.status).toBe(200)
    expect(p2.headers.get('x-preview-cache')).toBe('HIT')
    expect(gotenberg.calls).toHaveLength(1)

    // 5. Upload a working-area .doc file as operator -> customer MUST get 404 under manual_release, operator gets 200!
    const docBytes = new TextEncoder().encode('internal-working-doc-bytes')
    const workUp = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        ...opsHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Area': 'working',
        'X-Sandbox-Path': encodeURIComponent('drafts/内部底稿.doc'),
        'X-Sandbox-Filename': encodeURIComponent('内部底稿.doc'),
        'X-Sandbox-Mime-Type': 'application/msword',
      },
      body: docBytes,
    })
    expect(workUp.status).toBe(201)
    const { file: workingFile } = (await workUp.json()) as { file: { id: string } }

    const custWorkAttempt = await fetch(
      `${base}/api/container/v1/projects/${project.id}/files/${workingFile.id}/preview-pdf`,
      { headers: custHeaders },
    )
    expect(custWorkAttempt.status).toBe(404)

    const opsWorkAttempt = await fetch(
      `${base}/api/container/v1/projects/${project.id}/files/${workingFile.id}/preview-pdf`,
      { headers: opsHeaders },
    )
    expect(opsWorkAttempt.status).toBe(200)
    expect(opsWorkAttempt.headers.get('x-preview-cache')).toBe('MISS')

    // 6. Personal Space .wps preview-pdf route
    const wpsBytes = new TextEncoder().encode('personal-wps-doc-bytes')
    const psUp = await fetch(`${base}/api/personal-space/upload`, {
      method: 'POST',
      headers: {
        ...custHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Space-Path': encodeURIComponent('合同模板/服务协议.wps'),
        'X-Space-Filename': encodeURIComponent('服务协议.wps'),
        'X-Space-Mime-Type': 'application/kswps',
      },
      body: wpsBytes,
    })
    expect(psUp.status).toBe(201)
    const psBody = (await psUp.json()) as { uploaded: Array<{ id: string }> }
    const psFileId = psBody.uploaded[0]!.id

    const psPreview1 = await fetch(`${base}/api/personal-space/files/${psFileId}/preview-pdf`, {
      headers: custHeaders,
    })
    expect(psPreview1.status).toBe(200)
    expect(psPreview1.headers.get('content-type')).toBe('application/pdf')
    expect(psPreview1.headers.get('x-preview-cache')).toBe('MISS')

    const psPreview2 = await fetch(`${base}/api/personal-space/files/${psFileId}/preview-pdf`, {
      headers: custHeaders,
    })
    expect(psPreview2.status).toBe(200)
    expect(psPreview2.headers.get('x-preview-cache')).toBe('HIT')

    // Another customer cannot access cust_preview_1's personal-space file
    const foreignAttempt = await fetch(`${base}/api/personal-space/files/${psFileId}/preview-pdf`, {
      headers: { 'X-Subject': 'cust_other' },
    })
    expect(foreignAttempt.status).toBe(404)
  }, 30_000)

  it('returns clean 503 preview_converter_unavailable when OFFICE_PREVIEW_GOTENBERG_URL is not configured', async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-office-503-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const db = await createPgliteDb()
    cleanups.push(() => db.close())

    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'bridge-secret-503',
      AUTH_MODE: 'dev_header',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => runtime.close())

    const base = runtime.baseUrl
    const custHeaders = { 'X-Subject': 'cust_503' }
    const psUp = await fetch(`${base}/api/personal-space/upload`, {
      method: 'POST',
      headers: {
        ...custHeaders,
        'Content-Type': 'application/octet-stream',
        'X-Space-Path': encodeURIComponent('方案演示.pptx'),
        'X-Space-Filename': encodeURIComponent('方案演示.pptx'),
      },
      body: new TextEncoder().encode('pptx-without-gotenberg'),
    })
    const { uploaded } = (await psUp.json()) as { uploaded: Array<{ id: string }> }
    const res = await fetch(`${base}/api/personal-space/files/${uploaded[0]!.id}/preview-pdf`, {
      headers: custHeaders,
    })
    expect(res.status).toBe(503)
    const errJson = (await res.json()) as { error: { code: string; message: string } }
    expect(errJson.error.code).toBe('preview_converter_unavailable')
    expect(errJson.error.message).toContain('文档在线转换服务暂未启用')
  }, 30_000)
})
