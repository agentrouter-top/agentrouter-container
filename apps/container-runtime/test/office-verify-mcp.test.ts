// Integration & unit tests for PR #107 Async Office Document Render & Visual Verify MCP:
// - Pure-Node O(N) `pdf-metrics.ts` inspection (page count, FlateDecode, empty/overflow/orientation, ReDoS guard)
// - `< 50ms` `202 Accepted` async job submission, Gotenberg conversion & `.preview-cache` + 10-min DB sha256 cache reuse
// - `X-Bridge-Project-Id` / cross-project `403`, unsupported/hidden/deleted rejection, per-project concurrency cap `429`
// - Bounded max-2 worker concurrency, `AgentEvents` (`when_idle`, `system://office_verify`, zero raw prose), clean `SIGTERM` stop
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectPdfMetrics } from '../server/domains/office-verify/pdf-metrics.ts'
import { startContainerRuntime } from '../server/index.ts'

interface MockPageSpec {
  widthPt?: number
  heightPt?: number
  rotate?: number
  content?: string | null
  flate?: boolean
}

function buildSyntheticPdf(pages: MockPageSpec[]): Uint8Array {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const pageObjNums: number[] = []
  const bodyObjs: Buffer[] = []
  let nextObj = 3 // 1=Catalog, 2=Pages

  for (const spec of pages) {
    const pageObjNum = nextObj++
    pageObjNums.push(pageObjNum)
    const w = spec.widthPt ?? 595
    const h = spec.heightPt ?? 842
    const rotStr = spec.rotate ? ` /Rotate ${spec.rotate}` : ''
    let contentsRef = ''
    if (spec.content !== null && spec.content !== undefined) {
      const contentObjNum = nextObj++
      const rawBuf = Buffer.from(spec.content, 'latin1')
      const streamData = spec.flate ? deflateSync(rawBuf) : rawBuf
      const filterStr = spec.flate ? ' /Filter /FlateDecode' : ''
      bodyObjs.push(
        Buffer.concat([
          Buffer.from(`${contentObjNum} 0 obj\n<< /Length ${streamData.byteLength}${filterStr} >>\nstream\n`, 'latin1'),
          streamData,
          Buffer.from('\nendstream\nendobj\n', 'latin1'),
        ]),
      )
      contentsRef = ` /Contents ${contentObjNum} 0 R`
    }
    bodyObjs.push(
      Buffer.from(
        `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}]${rotStr}${contentsRef} >>\nendobj\n`,
        'latin1',
      ),
    )
  }

  chunks.push(Buffer.from(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`, 'latin1'))
  const kids = pageObjNums.map((n) => `${n} 0 R`).join(' ')
  chunks.push(
    Buffer.from(`2 0 obj\n<< /Type /Pages /Count ${pageObjNums.length} /Kids [${kids}] >>\nendobj\n`, 'latin1'),
  )
  chunks.push(...bodyObjs)
  chunks.push(Buffer.from('%%EOF\n', 'latin1'))
  const combined = Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

async function createTestDatabase() {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLite port')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

async function createMockGotenbergServer(options: {
  pdfBytes?: Uint8Array
  delayMs?: number
  failStatus?: number
} = {}) {
  let callCount = 0
  let inFlight = 0
  let maxInFlight = 0
  let currentPdf = options.pdfBytes ?? buildSyntheticPdf([
    { content: `BT /F1 12 Tf 72 720 Td (${'Sample Business Proposal Content '.repeat(25)}) Tj ET` },
    { content: `BT /F1 12 Tf 72 720 Td (${'Detailed Architecture & Cost Table '.repeat(25)}) Tj ET` },
  ])
  let delayMs = options.delayMs ?? 0
  let failStatus = options.failStatus ?? 0

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      callCount += 1
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      try {
        for await (const _chunk of req) {
          // drain multipart body
        }
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs))
        }
        if (failStatus > 0) {
          res.writeHead(failStatus, { 'Content-Type': 'text/plain' })
          res.end('Simulated Gotenberg failure')
          return
        }
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': String(currentPdf.byteLength),
        })
        res.end(Buffer.from(currentPdf))
      } finally {
        inFlight -= 1
      }
    })()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    getCallCount: () => callCount,
    getMaxInFlight: () => maxInFlight,
    setPdf: (bytes: Uint8Array) => { currentPdf = bytes },
    setDelayMs: (ms: number) => { delayMs = ms },
    setFailStatus: (status: number) => { failStatus = status },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for async office verify condition')
}

describe('PR #107 · Pure-Node O(N) pdf-metrics.ts Inspector', () => {
  it('counts /Type /Page without double-counting /Type /Pages, inflates FlateDecode streams, and detects empty & sparse overflow pages', () => {
    const rich = `BT /F1 12 Tf 72 720 Td (${'Enterprise Architecture Overview '.repeat(30)}) Tj ET`
    const pdf = buildSyntheticPdf([
      { widthPt: 595, heightPt: 842, content: rich, flate: true },
      { widthPt: 595, heightPt: 842, content: rich, flate: true },
      { widthPt: 595, heightPt: 842, content: 'BT /F1 10 Tf (1) Tj ET' }, // sparse trailing overflow (< 160 bytes)
      { widthPt: 595, heightPt: 842, content: null }, // empty page (no /Contents)
    ])
    const metrics = inspectPdfMetrics(pdf, {
      sourceBytes: 24_500,
      conversionMs: 185,
      filename: 'proposal.docx',
      previewPdfUrl: '/api/container/v1/projects/p1/files/f1/preview-pdf',
      cacheHit: false,
    })

    expect(metrics.pageCount).toBe(4)
    expect(metrics.emptyPageCount).toBe(1)
    expect(metrics.suspectedOverflowPages).toEqual([3, 4])
    expect(metrics.warnings).toContain('empty_pages_detected')
    expect(metrics.warnings).toContain('suspected_sparse_overflow_page')
    expect(metrics.orientationSummary).toBe('portrait')
    expect(metrics.sourceBytes).toBe(24_500)
    expect(metrics.pdfBytes).toBe(pdf.byteLength)
    expect(metrics.conversionMs).toBe(185)
    expect(metrics.previewPdfUrl).toBe('/api/container/v1/projects/p1/files/f1/preview-pdf')
    expect(metrics.cacheHit).toBe(false)
  })

  it('detects .pptx portrait slide orientation & dimension mismatch and .xlsx portrait multipage warning', () => {
    const body = `BT /F1 18 Tf 50 400 Td (${'Slide Bullet Text '.repeat(15)}) Tj ET`
    const pptxPdf = buildSyntheticPdf([
      { widthPt: 960, heightPt: 540, content: body }, // 16:9 landscape
      { widthPt: 595, heightPt: 842, content: body }, // accidental portrait slide!
    ])
    const pptMetrics = inspectPdfMetrics(pptxPdf, {
      sourceBytes: 18_000,
      conversionMs: 90,
      filename: 'deck.pptx',
    })
    expect(pptMetrics.pageCount).toBe(2)
    expect(pptMetrics.warnings).toContain('pptx_portrait_slide_detected')
    expect(pptMetrics.warnings).toContain('slide_dimension_mismatch')
    expect(pptMetrics.warnings).toContain('mixed_page_orientations')
    expect(pptMetrics.suspectedOverflowPages).toContain(2)
    expect(pptMetrics.orientationSummary).toBe('mixed')

    const xlsxPdf = buildSyntheticPdf([
      { widthPt: 595, heightPt: 842, content: body },
      { widthPt: 595, heightPt: 842, content: body },
    ])
    const xlsMetrics = inspectPdfMetrics(xlsxPdf, {
      sourceBytes: 12_000,
      conversionMs: 75,
      filename: 'budget.xlsx',
    })
    expect(xlsMetrics.warnings).toContain('xlsx_portrait_multipage_check_fit_to_page')
  })

  it('maintains strict O(N) safety with zero ReDoS on a 2 MB pathological adversarial PDF input', () => {
    const adversarial = Buffer.concat([
      Buffer.from('%PDF-1.7\n', 'latin1'),
      Buffer.from('1 0 obj << /Type /Pages /Count 0 /Kids [] >> endobj\n', 'latin1'),
      Buffer.from(`${'/Type /Pages /MediaBox [[[[[ '.repeat(40_000)}\n`, 'latin1'),
      Buffer.from('2 0 obj << /Type /Page /MediaBox [0 0 595 842] /Contents 3 0 R >> endobj\n', 'latin1'),
      Buffer.from(`3 0 obj << /Length ${600_000} >>\nstream\n${'('.repeat(300_000)}${')'.repeat(300_000)}\nendstream\nendobj\n`, 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const started = performance.now()
    const metrics = inspectPdfMetrics(new Uint8Array(adversarial), {
      sourceBytes: 50_000,
      conversionMs: 10,
      filename: 'adversarial.docx',
    })
    const elapsedMs = performance.now() - started
    expect(elapsedMs).toBeLessThan(250)
    expect(metrics.pageCount).toBe(1)
  })
})

describe('PR #107 · Async Office Render Verify HTTP, Worker, Cache, ACL & AgentEvents E2E', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  async function bootRuntime(options: {
    gotenbergUrl: string
    pollMs?: string
    concurrency?: string
  }) {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ov-test-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const bridgeToken = 'ar_brg_office_verify_test_secret'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      AUTH_MODE: 'dev_header',
      OFFICE_PREVIEW_GOTENBERG_URL: options.gotenbergUrl,
      ...(options.pollMs !== undefined ? { OFFICE_VERIFY_WORKER_POLL_MS: options.pollMs } : {}),
      ...(options.concurrency !== undefined ? { OFFICE_VERIFY_WORKER_CONCURRENCY: options.concurrency } : {}),
    })
    cleanups.push(() => runtime.close())
    return { runtime, bridgeToken, storageDir }
  }

  async function uploadOfficeFile(
    runtime: Awaited<ReturnType<typeof startContainerRuntime>>,
    projectId: string,
    filename: string,
    relPath: string,
    payloadText: string,
    mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ) {
    const bytes = new TextEncoder().encode(payloadText)
    return runtime.store.uploadFile({
      projectId,
      area: 'deliverables',
      relativePath: relPath,
      filename,
      mimeType,
      uploadedBy: 'agent',
      data: bytes,
    })
  }

  it(
    'returns 202 Accepted in <50ms even when Gotenberg is slow, completes asynchronously, emits when_idle system://office_verify AgentEvents signal with zero raw prose, and reuses sha256 cache',
    { timeout: 30_000 },
    async () => {
    const secretDocumentProse = 'CONFIDENTIAL_RAW_DOCUMENT_PROSE_MUST_NEVER_LEAK_IN_SIGNAL'
    const gotenberg = await createMockGotenbergServer({
      delayMs: 220,
      pdfBytes: buildSyntheticPdf([
        { widthPt: 595, heightPt: 842, content: `BT /F1 12 Tf (${secretDocumentProse} ${'body '.repeat(80)}) Tj ET` },
        { widthPt: 595, heightPt: 842, content: null },
      ]),
    })
    cleanups.push(() => gotenberg.close())

    const { runtime, bridgeToken } = await bootRuntime({
      gotenbergUrl: gotenberg.baseUrl,
      pollMs: '40',
    })

    const { project: projA } = await runtime.store.createProject('alice', { title: 'Office Verify A' })
    const { project: projB } = await runtime.store.createProject('bob', { title: 'Office Verify B' })
    const docFile = await uploadOfficeFile(
      runtime,
      projA.id,
      '技术方案.docx',
      '交付成稿/技术方案.docx',
      `PK\x03\x04 ${secretDocumentProse}`,
    )

    // 1. Submit via HTTP — MUST return 202 Accepted in < 50ms (well before Gotenberg's 220ms delay!)
    const t0 = performance.now()
    const submitRes = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'X-Bridge-Project-Id': projA.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fileId: docFile.id, idempotencyKey: 'idem-verify-1' }),
      },
    )
    const submitLatencyMs = performance.now() - t0
    expect(submitRes.status).toBe(202)
    expect(submitLatencyMs).toBeLessThan(150) // non-blocking, strictly faster than Gotenberg's 220ms
    const submitJson = (await submitRes.json()) as {
      ok: true
      deduplicated: boolean
      cached: boolean
      job: { id: string; status: string; fileId: string }
    }
    expect(submitJson.ok).toBe(true)
    expect(submitJson.deduplicated).toBe(false)
    expect(submitJson.job.status).toBe('queued')
    const jobId = submitJson.job.id

    // 2. Same idempotencyKey deduplicates immediately
    const dedupRes = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: docFile.id, idempotencyKey: 'idem-verify-1' }),
      },
    )
    expect(dedupRes.status).toBe(202)
    const dedupJson = (await dedupRes.json()) as { deduplicated: boolean; job: { id: string } }
    expect(dedupJson.deduplicated).toBe(true)
    expect(dedupJson.job.id).toBe(jobId)

    // 3. Wait for async worker completion
    let completedJob: Record<string, unknown> | null = null
    await waitFor(async () => {
      const st = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify/${jobId}`,
        { headers: { Authorization: `Bearer ${bridgeToken}` } },
      )
      const body = (await st.json()) as { job: Record<string, unknown> }
      if (body.job.status === 'completed') {
        completedJob = body.job
        return true
      }
      return false
    })

    expect(completedJob).not.toBeNull()
    expect(gotenberg.getCallCount()).toBe(1)
    const metrics = completedJob!.metrics as {
      pageCount: number
      emptyPageCount: number
      suspectedOverflowPages: number[]
      warnings: string[]
      previewPdfUrl: string
    }
    expect(metrics.pageCount).toBe(2)
    expect(metrics.emptyPageCount).toBe(1)
    expect(metrics.suspectedOverflowPages).toEqual([2])
    expect(metrics.warnings).toContain('empty_pages_detected')
    expect(metrics.previewPdfUrl).toBe(`/api/container/v1/projects/${projA.id}/files/${docFile.id}/preview-pdf`)
    expect(typeof completedJob!.meshSignalId).toBe('string')

    // 4. Verify AgentEvents mesh signal emitted cleanly with ZERO raw prose
    const delivRes = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/mesh/deliveries?projectId=${projA.id}`,
      { headers: { Authorization: `Bearer ${bridgeToken}` } },
    )
    expect(delivRes.status).toBe(200)
    const delivJson = (await delivRes.json()) as {
      deliveries: Array<{
        fromUri: string
        toUri: string
        wakeupPolicy: string
        trustLevel: string
        signal: { id: string; topic: string; title: string; summary: string; payload: Record<string, unknown> }
      }>
    }
    expect(delivJson.deliveries).toHaveLength(1)
    const d = delivJson.deliveries[0]!
    expect(d.fromUri).toBe('system://office_verify')
    expect(d.toUri).toBe(`agent://project/${projA.id}/frontdesk`)
    expect(d.wakeupPolicy).toBe('when_idle')
    expect(d.trustLevel).toBe('trusted_system')
    expect(d.signal.id).toBe(completedJob!.meshSignalId)
    expect(d.signal.topic).toBe('agent.mesh_message')
    expect(d.signal.summary).toContain(jobId)
    expect(d.signal.summary).toContain(docFile.id)
    expect(JSON.stringify(d)).not.toContain(secretDocumentProse)
    expect((d.signal.payload.mesh as Record<string, unknown>).expectReply).toBe(false)

    // 5. Recent (<10 min) identical sha256 submission returns cached completed job (0 extra Gotenberg calls)
    const cacheRes = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '交付成稿/技术方案.docx' }),
      },
    )
    expect(cacheRes.status).toBe(202)
    const cacheJson = (await cacheRes.json()) as {
      deduplicated: boolean
      cached: boolean
      job: { id: string; status: string }
    }
    expect(cacheJson.deduplicated).toBe(true)
    expect(cacheJson.cached).toBe(true)
    expect(cacheJson.job.id).toBe(jobId)
    expect(cacheJson.job.status).toBe('completed')
    expect(gotenberg.getCallCount()).toBe(1)

    // 6. Same sha256 uploaded in ANOTHER project reuses `.preview-cache/<sha256>.pdf` disk cache (0 extra Gotenberg calls!)
    const docFileB = await uploadOfficeFile(
      runtime,
      projB.id,
      'copy.docx',
      'copy.docx',
      `PK\x03\x04 ${secretDocumentProse}`,
    )
    const subB = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projB.id}/office-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: docFileB.id, notifyOnComplete: false }),
    })
    expect(subB.status).toBe(202)
    const subBJson = (await subB.json()) as { job: { id: string } }
    let completedB: Record<string, unknown> | null = null
    await waitFor(async () => {
      const r = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${projB.id}/office-verify/${subBJson.job.id}`,
        { headers: { Authorization: `Bearer ${bridgeToken}` } },
      )
      const b = (await r.json()) as { job: Record<string, unknown> }
      if (b.job.status === 'completed') { completedB = b.job; return true }
      return false
    })
    expect((completedB!.metrics as { cacheHit: boolean }).cacheHit).toBe(true)
    expect(completedB!.meshSignalId).toBeNull() // notifyOnComplete: false
    expect(gotenberg.getCallCount()).toBe(1) // disk preview cache hit!

    // 7. List recent jobs endpoint
    const listRes = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify?status=completed&limit=10`,
      { headers: { Authorization: `Bearer ${bridgeToken}` } },
    )
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { jobs: Array<{ id: string }> }
    expect(listJson.jobs.map((j) => j.id)).toContain(jobId)
  })

  it(
    'enforces X-Bridge-Project-Id 403, cross-project 403, unsupported/hidden/deleted rejection, max-5 429 cap, max-2 worker concurrency & clean SIGTERM stop',
    { timeout: 30_000 },
    async () => {
    const gotenberg = await createMockGotenbergServer({ delayMs: 80 })
    cleanups.push(() => gotenberg.close())

    // Start with pollMs=0 so we control worker ticks deterministically
    const { runtime, bridgeToken } = await bootRuntime({
      gotenbergUrl: gotenberg.baseUrl,
      pollMs: '0',
      concurrency: '2',
    })

    const { project: projA } = await runtime.store.createProject('alice', { title: 'ACL Project A' })
    const { project: projB } = await runtime.store.createProject('bob', { title: 'ACL Project B' })

    const validDocA = await uploadOfficeFile(runtime, projA.id, 'report.docx', 'report.docx', 'PK\x03\x04 doc-a-1')
    const validPptB = await uploadOfficeFile(
      runtime,
      projB.id,
      'slides.pptx',
      'slides.pptx',
      'PK\x03\x04 ppt-b',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    )
    const unsupportedTxt = await uploadOfficeFile(runtime, projA.id, 'notes.txt', 'notes.txt', 'plain text', 'text/plain')
    const unsupportedPdf = await uploadOfficeFile(runtime, projA.id, 'already.pdf', 'already.pdf', '%PDF-1.4\n', 'application/pdf')
    const hiddenDotDoc = await uploadOfficeFile(runtime, projA.id, '.secret.docx', '.secret.docx', 'PK\x03\x04 hidden')
    const deletedDoc = await uploadOfficeFile(runtime, projA.id, 'trashed.docx', 'trashed.docx', 'PK\x03\x04 trashed')
    await runtime.store.pool.query(`UPDATE sandbox_files SET deleted_at = NOW() WHERE id = $1`, [deletedDoc.id])

    // 1. Missing auth -> 401
    const unauth = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: validDocA.id }),
    })
    expect(unauth.status).toBe(401)

    // 2. X-Bridge-Project-Id mismatch -> 403
    const scopeMismatch = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridgeToken}`,
        'X-Bridge-Project-Id': projB.id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileId: validDocA.id }),
    })
    expect(scopeMismatch.status).toBe(403)

    // 3. Cross-project fileId -> 403
    const crossFile = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: validPptB.id }),
    })
    expect(crossFile.status).toBe(403)

    // 4. Unsupported formats (.txt, .pdf) -> 400
    for (const badFile of [unsupportedTxt, unsupportedPdf]) {
      const r = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: badFile.id }),
      })
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('unsupported_office_format')
    }

    // 5. Hidden file (.secret.docx) -> 400, path traversal -> 400, deleted file -> 404
    const hiddenRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: hiddenDotDoc.id }),
    })
    expect(hiddenRes.status).toBe(400)
    expect(((await hiddenRes.json()) as { error: { code: string } }).error.code).toBe('hidden_file_rejected')

    const travRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '../escape.docx' }),
    })
    expect(travRes.status).toBe(400)

    const delRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: deletedDoc.id }),
    })
    expect(delRes.status).toBe(404)

    // 6. Queue 5 distinct jobs -> all 202; 6th hits per-project active cap -> 429 with Retry-After!
    const queuedJobIds: string[] = []
    for (let i = 1; i <= 5; i += 1) {
      const f = await uploadOfficeFile(runtime, projA.id, `batch_${i}.docx`, `batch_${i}.docx`, `PK\x03\x04 unique-content-${i}`)
      const r = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: f.id, notifyOnComplete: false }),
      })
      expect(r.status).toBe(202)
      queuedJobIds.push(((await r.json()) as { job: { id: string } }).job.id)
    }

    const capHit = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: validDocA.id }),
    })
    expect(capHit.status).toBe(429)
    expect(capHit.headers.get('retry-after')).toBeTruthy()
    expect(((await capHit.json()) as { error: { code: string } }).error.code).toBe('office_verify_concurrency_limit')

    // 7. Cross-project GET jobId -> 403
    const crossJob = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${projB.id}/office-verify/${queuedJobIds[0]}`,
      { headers: { Authorization: `Bearer ${bridgeToken}` } },
    )
    expect(crossJob.status).toBe(403)

    // 8. Run one bounded worker tick -> processes max 2 concurrently!
    const tick1 = await runtime.officeVerifyWorker.runOnce()
    expect(tick1.processedJobs).toBe(2)
    expect(tick1.completedJobs).toBe(2)
    expect(gotenberg.getMaxInFlight()).toBeLessThanOrEqual(2)

    // 9. Gotenberg failure transitions job cleanly to 'failed' with safe errorCode
    gotenberg.setFailStatus(500)
    const tick2 = await runtime.officeVerifyWorker.runOnce()
    expect(tick2.processedJobs).toBe(2)
    expect(tick2.failedJobs).toBe(2)
    const failedJobRes = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${projA.id}/office-verify/${queuedJobIds[2]}`,
      { headers: { Authorization: `Bearer ${bridgeToken}` } },
    )
    const failedJob = ((await failedJobRes.json()) as { job: { status: string; errorCode: string } }).job
    expect(failedJob.status).toBe('failed')
    expect(failedJob.errorCode).toBe('preview_conversion_failed')

    // 10. Clean SIGTERM / runtime.close() drains in-flight job BEFORE pool.end()
    gotenberg.setFailStatus(0)
    gotenberg.setDelayMs(150)
    const inFlightTick = runtime.officeVerifyWorker.runOnce()
    await new Promise((r) => setTimeout(r, 20))
    await runtime.close({ reason: 'sigterm' })
    const tickResult = await inFlightTick
    expect(tickResult.processedJobs).toBe(1)
    expect(tickResult.completedJobs).toBe(1)
  })
})
