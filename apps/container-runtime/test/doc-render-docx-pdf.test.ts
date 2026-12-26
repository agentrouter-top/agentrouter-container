import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { isGotenbergConvertibleFile } from '../server/domains/personal-space/preview-classifier.ts'
import {
  DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS,
  convertOfficeFileToPdf,
  hasPdfMagicHeader,
} from '../server/domains/preview/office-preview-service.ts'
import { startContainerRuntime } from '../server/index.ts'
import {
  state,
  syncChatAndPreviewProject,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/state.js'
import {
  buildSelectablePdfTextLayer,
  computeLogicalPageDimensions,
  hasPdfMagicBytes,
  isGotenbergDocxEligible,
  isOfficePdfConvertible,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/dom-utils.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountV5PdfViewer } from '../web/features/v5-canvas/pdf-image-viewers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5CanvasController } from '../web/features/v5-canvas/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderSafeMarkdownInto } from '../web/features/v5-extras/dom-utils.js'
import {
  buildPublicSharePreviewPdfUrl,
  createShareGuestViewController,
  isShareOfficePdfConvertible,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-extras/share-guest-view.js'

const SAMPLE_PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n')

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

// ---- Lightweight Pure-Node DOM Harness ----

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) {
    return this.set.has(token)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

type MiniStyle = Record<string, unknown> & {
  setProperty(name: string, val: string): void
  getPropertyValue(name: string): string
}

function createMiniStyle(): MiniStyle {
  const props = new Map<string, string>()
  return {
    setProperty(name: string, val: string) {
      props.set(name, String(val))
    },
    getPropertyValue(name: string) {
      return props.get(name) ?? ''
    },
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  src = ''
  alt = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  value = ''
  download = ''
  disabled = false
  clientWidth = 760
  offsetWidth = 794
  offsetHeight = 1123
  scrollWidth = 0
  scrollHeight = 0
  width = 0
  height = 0
  scrolledIntoView = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: MiniStyle = createMiniStyle()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1)
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.childNodes[0] ?? null
  }
  get textContent(): string {
    return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase()
    const s = String(val)
    this.attributes.set(k, s)
    if (k === 'id') this.id = s
    else if (k === 'class') this.className = s
    else if (k === 'href') this.href = s
    else if (k.startsWith('data-')) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = s
    }
  }
  getAttribute(name: string) {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      if (this.dataset[camel] !== undefined) return this.dataset[camel]
    }
    return this.attributes.get(k) ?? null
  }
  removeAttribute(name: string) {
    this.attributes.delete(name.toLowerCase())
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  removeChild(node: MiniElement | MiniTextNode) {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      node.parentNode = null
    }
    return node
  }
  remove() {
    this.parentNode?.removeChild(this)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type)
    if (!arr) return
    this.listeners.set(type, arr.filter((x) => x !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const eventObj = { preventDefault() {}, stopPropagation() {}, target: this, currentTarget: this, ...evt }
    for (const fn of [...(this.listeners.get(String(evt.type || '')) ?? [])]) fn(eventObj)
    return true
  }
  click() {
    if (!this.disabled) this.dispatchEvent({ type: 'click', target: this, currentTarget: this })
  }
  scrollIntoView() {
    this.scrolledIntoView = true
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, width: this.clientWidth, height: 600 }
  }
  getContext() {
    return {}
  }
  private matchesCompound(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    const idMatch = rest.match(/#([a-z0-9_-]+)/i)
    if (idMatch) {
      if (this.id !== idMatch[1]) return false
      rest = rest.replace(idMatch[0], '')
    }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) {
      if (!this.classList.contains(m[1]!)) return false
    }
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const val = this.getAttribute(m[1]!)
      if (val === null || (m[2] !== undefined && val !== m[2])) return false
    }
    return true
  }
  private matchesSimple(sel: string): boolean {
    const tokens = sel.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || !this.matchesCompound(tokens[tokens.length - 1]!)) return false
    let cur: MiniElement | null = this.parentNode
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      let matched = false
      while (cur) {
        if (cur.matchesCompound(tokens[i]!)) {
          matched = true
          cur = cur.parentNode
          break
        }
        cur = cur.parentNode
      }
      if (!matched) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const out: MiniElement[] = []
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (parts.some((p) => child.matchesSimple(p))) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function installDomEnv(width = 1440) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRO = globalThis.ResizeObserver
  const body = new MiniElement('BODY')
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const win = {
    innerWidth: width,
    innerHeight: 900,
    devicePixelRatio: 1,
    location: { pathname: '/share/test_tok', origin: 'https://xuzhang.example.com' },
    getSelection: () => null,
    addEventListener(type: string, fn: (e: unknown) => void) {
      const a = winListeners.get(type) ?? []
      a.push(fn)
      winListeners.set(type, a)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const a = winListeners.get(type) ?? []
      winListeners.set(type, a.filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  ;(globalThis as unknown as { document: unknown }).document = doc
  ;(globalThis as unknown as { window: unknown }).window = win
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  return {
    doc,
    win,
    body,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevRO
    },
  }
}

async function createPgliteDb() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function startMockGotenberg(
  handler: (reqInfo: { url: string; traceHeader: string; bodyText: string }) => { status: number; body: Uint8Array | string },
) {
  const calls: Array<{ url: string; traceHeader: string; bodyText: string }> = []
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    const info = {
      url: req.url || '/',
      traceHeader: String(req.headers['gotenberg-trace'] || ''),
      bodyText: Buffer.concat(chunks).toString('utf8'),
    }
    calls.push(info)
    const reply = handler(info)
    res.writeHead(reply.status, { 'Content-Type': reply.status === 200 ? 'application/pdf' : 'text/plain' })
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

function makeMockPdfJs({
  numPages = 3,
  getDims = ((_p: number) => ({ width: 595, height: 842 })) as (p: number) => { width: number; height: number },
  getText = (p: number) => ({
    items: [{ str: `第${p}页正文内容`, transform: [12, 0, 0, 12, 72, 740], width: 120, hasEOL: true }],
    styles: { f1: { fontFamily: 'sans-serif', ascent: 0.88 } },
  }),
  onGetPage = null as null | ((p: number) => void),
  onRender = null as null | ((p: number) => void),
} = {}) {
  return async () => ({
    getDocument: () => ({
      destroy: () => Promise.resolve(),
      promise: Promise.resolve({
        numPages,
        getPage: async (p: number) => {
          onGetPage?.(p)
          const dims = getDims(p)
          return {
            getViewport: ({ scale }: { scale: number }) => ({
              scale,
              width: dims.width * scale,
              height: dims.height * scale,
              transform: [scale, 0, 0, -scale, 0, dims.height * scale],
            }),
            render: () => {
              onRender?.(p)
              return { promise: Promise.resolve() }
            },
            getTextContent: async () => getText(p),
          }
        },
      }),
    }),
  })
}

// ==========================================================================================================

describe('DOC-GOT-04: Office Preview Service Trace Header, Transient 502/503 Retry, 60s Default & Structured Logging', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('defaults timeout to 60s, sends Gotenberg-Trace, retries once on transient 503 with fresh FormData, and logs structured telemetry on errors', async () => {
    expect(DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS).toBe(60_000)
    for (const ext of ['.docx', '.doc', '.docm', '.ppt', '.pptx', '.pptm', '.xls', '.xlsx', '.xlsm', '.ods', '.odt', '.odp', '.rtf', '.wps']) {
      expect(isGotenbergConvertibleFile(`sample${ext}`), `expected ${ext} convertible`).toBe(true)
    }

    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ar-doc-got-04-'))
    tempDirs.push(cacheDir)

    // 1. Transient 503 on attempt 1 -> retries cleanly on attempt 2 with same Gotenberg-Trace & fresh FormData
    const src1 = new TextEncoder().encode('legacy-ole2-doc-retry-test')
    const logs1: Array<{ event: string; meta: Record<string, unknown> }> = []
    const traces: string[] = []
    const uploadNames: string[] = []
    let calls1 = 0
    const res1 = await convertOfficeFileToPdf({
      fileBytes: src1,
      filename: '附录F-5.doc',
      mimeType: 'application/msword',
      sha256: sha256Hex(src1),
      cacheDir,
      gotenbergUrl: 'http://gotenberg.dev.local',
      retryDelayMs: 5,
      logger: { warn: (event, meta) => logs1.push({ event, meta }) },
      fetchImpl: async (_url, init) => {
        calls1 += 1
        const hdrs = init?.headers as Record<string, string>
        traces.push(hdrs?.['Gotenberg-Trace'] || '')
        const form = init?.body as FormData
        const filePart = form.get('files') as File
        uploadNames.push(filePart?.name || '')
        if (calls1 === 1) {
          return new Response('LibreOffice restarting', { status: 503 })
        }
        return new Response(SAMPLE_PDF_BYTES, { status: 200, headers: { 'Content-Type': 'application/pdf' } })
      },
    })

    expect(calls1).toBe(2)
    expect(traces[0]).toMatch(/^ar-prev-[a-f0-9-]+$/)
    expect(traces[1]).toBe(traces[0])
    expect(uploadNames).toEqual(['document.doc', 'document.doc'])
    expect(hasPdfMagicHeader(res1.pdfBytes)).toBe(true)
    expect(logs1).toHaveLength(1)
    expect(logs1[0]?.event).toBe('conversion_transient_retry')
    expect(logs1[0]?.meta).toMatchObject({ ext: '.doc', status: 503, attempt: 1 })

    // 2. Upstream Gotenberg 504 -> maps cleanly to 504 preview_conversion_timeout (0 retries) with structured error log
    const src2 = new TextEncoder().encode('slow-doc-504-test')
    const logs2: Array<{ event: string; meta: Record<string, unknown> }> = []
    let calls2 = 0
    await expect(
      convertOfficeFileToPdf({
        fileBytes: src2,
        filename: '巨型旧档.doc',
        sha256: sha256Hex(src2),
        cacheDir,
        gotenbergUrl: 'http://gotenberg.dev.local',
        retryDelayMs: 5,
        logger: { warn: (event, meta) => logs2.push({ event, meta }) },
        fetchImpl: async () => {
          calls2 += 1
          return new Response('context deadline exceeded', { status: 504 })
        },
      }),
    ).rejects.toMatchObject({ status: 504, code: 'preview_conversion_timeout' })
    expect(calls2).toBe(1)
    expect(logs2[0]?.event).toBe('conversion_http_error')
    expect(logs2[0]?.meta).toMatchObject({ status: 504, ext: '.doc' })
  })
})

describe('DOCX-CLIP-01: Public Share GET|HEAD /api/shares/:token/preview-pdf Route', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('serves /api/shares/:token/preview-pdf for .docx with token+passcode protection, CSP sandbox, private no-store, cache HIT/MISS, and revoke 404', async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-share-pdf-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const db = await createPgliteDb()
    cleanups.push(() => db.close())
    const gotenberg = await startMockGotenberg(() => ({ status: 200, body: SAMPLE_PDF_BYTES }))
    cleanups.push(() => gotenberg.close())

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_share_pdf_test',
      AUTH_MODE: 'dev_header',
      OFFICE_PREVIEW_GOTENBERG_URL: gotenberg.url,
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => runtime.close())

    const base = runtime.baseUrl
    const ownerHdr = { 'X-Subject': 'cust_share_pdf' }
    const projRes = await fetch(`${base}/api/projects`, {
      method: 'POST',
      headers: { ...ownerHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'DOCX 分享转 PDF 测试' }),
    })
    const { project } = (await projRes.json()) as { project: { id: string } }

    const upDocx = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer brg_share_pdf_test',
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': encodeURIComponent('附录G：技术架构指引.docx'),
        'X-Sandbox-Filename': encodeURIComponent('附录G：技术架构指引.docx'),
        'X-Sandbox-Mime-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
      body: Buffer.from('PK\x03\x04mock-docx-bytes-for-gotenberg', 'utf8'),
    })
    expect(upDocx.status).toBe(201)
    const { file: docxFile } = (await upDocx.json()) as { file: { id: string } }

    // Create passcode-protected share link for .docx
    const shareRes = await fetch(`${base}/api/projects/${project.id}/shares`, {
      method: 'POST',
      headers: { ...ownerHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'doc', fileId: docxFile.id, passcode: '9527', includeMarginNotes: true }),
    })
    expect(shareRes.status).toBe(201)
    const { share, token } = (await shareRes.json()) as { share: { id: string }; token: string }

    // Locked without passcode -> 403
    expect((await fetch(`${base}/api/shares/${token}/preview-pdf`)).status).toBe(403)

    // Unlock -> gets shareAccessToken + HttpOnly cookie
    const unlockRes = await fetch(`${base}/api/shares/${token}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '9527' }),
    })
    expect(unlockRes.status).toBe(200)
    const { shareAccessToken } = (await unlockRes.json()) as { shareAccessToken: string }

    // First GET /preview-pdf -> 200 MISS with strict security headers & Gotenberg-Trace
    const pdf1 = await fetch(`${base}/api/shares/${token}/preview-pdf`, {
      headers: { 'X-Share-Access-Token': shareAccessToken },
    })
    expect(pdf1.status).toBe(200)
    expect(pdf1.headers.get('content-type')).toBe('application/pdf')
    expect(pdf1.headers.get('cache-control')).toBe('private, no-store')
    expect(pdf1.headers.get('content-security-policy')).toBe('sandbox')
    expect(pdf1.headers.get('x-content-type-options')).toBe('nosniff')
    expect(pdf1.headers.get('x-preview-cache')).toBe('MISS')
    expect(hasPdfMagicHeader(new Uint8Array(await pdf1.arrayBuffer()))).toBe(true)
    expect(gotenberg.calls).toHaveLength(1)
    expect(gotenberg.calls[0]?.traceHeader).toMatch(/^ar-prev-/)

    // Second GET via query accessToken -> 200 HIT (0 extra Gotenberg calls)
    const pdf2 = await fetch(`${base}/api/shares/${token}/preview-pdf?accessToken=${encodeURIComponent(shareAccessToken)}`)
    expect(pdf2.status).toBe(200)
    expect(pdf2.headers.get('x-preview-cache')).toBe('HIT')
    expect(gotenberg.calls).toHaveLength(1)

    // HEAD works cleanly
    const headRes = await fetch(`${base}/api/shares/${token}/preview-pdf`, {
      method: 'HEAD',
      headers: { 'X-Share-Access-Token': shareAccessToken },
    })
    expect(headRes.status).toBe(200)
    expect(Number(headRes.headers.get('content-length'))).toBe(SAMPLE_PDF_BYTES.byteLength)

    // Revoking share immediately returns 404 even with valid accessToken
    await fetch(`${base}/api/projects/${project.id}/shares/${share.id}`, { method: 'DELETE', headers: ownerHdr })
    expect(
      (await fetch(`${base}/api/shares/${token}/preview-pdf`, { headers: { 'X-Share-Access-Token': shareAccessToken } })).status,
    ).toBe(404)
  }, 30_000)
})

describe('DOCX-CLIP-01: Workroom Gotenberg PDF-First for .docx (with Margin Notes & Version Parity), Seamless Fallback & Legacy .xls/.ods Routing', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    state.activeReadme = null
    state.activeSpace = 'repo'
    state.activeLeftTab = 'brief'
    state.railCollapsed = false
  })

  it('routes .docx to Gotenberg /preview-pdf FIRST with versionLabel + Margin Notes + addAnnotation parity, falls back to docx-preview on 503, and routes .xls/.ods to Gotenberg', async () => {
    expect(isGotenbergDocxEligible({ filename: '附录G.docx' })).toBe(true)
    expect(isOfficePdfConvertible({ filename: '旧版台账.xls' })).toBe(true)
    expect(isOfficePdfConvertible({ filename: '开放表格.ods' })).toBe(true)
    expect(isOfficePdfConvertible({ filename: '新版表格.xlsx' })).toBe(false)
    expect(hasPdfMagicBytes(SAMPLE_PDF_BYTES)).toBe(true)
    expect(hasPdfMagicBytes(new TextEncoder().encode('<html>err</html>'))).toBe(false)

    const env = installDomEnv(1440)
    try {
      const rootEl = new MiniElement('div')
      const subbarEl = new MiniElement('div')
      const viewportEl = new MiniElement('div')
      const toastEl = new MiniElement('div')

      syncChatAndPreviewProject({
        project: { id: 'prj_docx_pdf', title: '南网技术规范', latestVersion: 'v2.4' },
        files: [
          { id: 'fil_g', area: 'deliverables', filename: '附录G：技术架构指引.docx', version: 'v2.4', bytes: 295_824 },
          { id: 'fil_xls', area: 'inputs', filename: '历史报价.xls', bytes: 42_000 },
          { id: 'fil_ods', area: 'inputs', filename: '审批清单.ods', bytes: 18_000 },
        ],
        annotations: [
          {
            id: 'ann_p2',
            presetLabel: '待核实',
            intent: 'verify',
            comment: '核验第 2 页架构图指标',
            anchor: { targetId: 'fil_g', locator: { page: 2, sectionTitle: '§2.1 总体架构' } },
          },
        ],
      })

      const pdfBytesBuf = SAMPLE_PDF_BYTES.buffer.slice(SAMPLE_PDF_BYTES.byteOffset, SAMPLE_PDF_BYTES.byteOffset + SAMPLE_PDF_BYTES.byteLength)
      let failGotenberg = false
      const previewPdfCalls: string[] = []
      const rawBufCalls: string[] = []
      const versionRequests: string[] = []

      const ctrl = createV5CanvasController({
        rootEl,
        subbarEl,
        viewportEl,
        toastEl,
        loadPdfJs: makeMockPdfJs({ numPages: 5 }),
        apiClient: {
          fetchFilePreviewPdfArrayBuffer: async (_pid: string, fid: string) => {
            previewPdfCalls.push(fid)
            if (failGotenberg) throw Object.assign(new Error('503'), { status: 503 })
            return pdfBytesBuf
          },
          fetchFileArrayBuffer: async (_pid: string, fid: string) => {
            rawBufCalls.push(fid)
            return new Uint8Array([80, 75, 3, 4]).buffer
          },
          buildFileDownloadUrl: (_pid: string, fid: string) => `/dl/${fid}`,
          getProjectVersions: async (pid: string) => {
            versionRequests.push(pid)
            return { projectId: pid, currentVersion: 'v2.4', versions: [] }
          },
        },
      })

      // 1. Primary path: `.docx` in `主文档` mounts Gotenberg PDF viewer with version button & Margin Notes!
      const handle = await ctrl.openRigidA4Doc(null, { projectId: 'prj_docx_pdf' })
      expect(previewPdfCalls).toEqual(['fil_g'])
      expect(rawBufCalls).toEqual([])
      expect(viewportEl.querySelector('[data-v5-viewer="pdf"]')).toBeTruthy()
      expect(handle?.getPageCount()).toBe(5)
      expect(subbarEl.textContent).toContain('精准版式预览 · 共 5 页')

      // Version button preserved in PDF toolbar
      const verBtn = viewportEl.querySelector('.v5-a4-zb-ver-btn')
      expect(verBtn?.textContent).toBe('v2.4 · 版本')

      // Synchronized Margin Note rendered on PDF page 2 + live addAnnotation works!
      expect(viewportEl.querySelectorAll('.v5-mn-card')).toHaveLength(1)
      expect(viewportEl.querySelector('.v5-mn-card')?.textContent).toContain('核验第 2 页架构图指标')
      handle?.addAnnotation?.({
        id: 'ann_live_p3',
        presetLabel: '已确认',
        intent: 'approve',
        comment: '第 3 页指标已复核',
        anchor: { targetId: 'fil_g', locator: { page: 3 } },
      })
      expect(viewportEl.querySelectorAll('.v5-mn-card')).toHaveLength(2)

      // 2. Fallback path: Gotenberg 503 -> seamlessly falls back to docx-preview (mountRigidA4Viewer)
      failGotenberg = true
      await ctrl.openRigidA4Doc(null, { projectId: 'prj_docx_pdf' })
      expect(rawBufCalls).toEqual(['fil_g'])
      expect(viewportEl.querySelector('.v5-a4-shell')).toBeTruthy()

      // 3. Legacy `.xls` & `.ods` route straight through Gotenberg `/preview-pdf` -> PDF.js!
      failGotenberg = false
      await ctrl.openFile({ id: 'fil_xls', filename: '历史报价.xls', bytes: 42_000 }, { space: 'repo', projectId: 'prj_docx_pdf' })
      expect(previewPdfCalls).toContain('fil_xls')
      expect(viewportEl.querySelector('[data-v5-viewer="pdf"]')).toBeTruthy()

      await ctrl.openFile({ id: 'fil_ods', filename: '审批清单.ods', bytes: 18_000 }, { space: 'repo', projectId: 'prj_docx_pdf' })
      expect(previewPdfCalls).toContain('fil_ods')
      expect(viewportEl.querySelector('[data-v5-viewer="pdf"]')).toBeTruthy()

      ctrl.destroy()
    } finally {
      env.restore()
    }
  })
})

describe('DOCX-CLIP-01 & GFM Fix: /share/:token Guest PDF-First, Multi-Section Auto-Height Fallback & v5-extras GFM :-:', () => {
  it('uses /preview-pdf first for shared .docx, falls back to multi-section auto-height sheets on 503, and parses GFM :-: tables cleanly', async () => {
    expect(buildPublicSharePreviewPdfUrl('tok_1')).toBe('/api/shares/tok_1/preview-pdf')
    expect(isShareOfficePdfConvertible({ filename: '附录4.docx' })).toBe(true)
    expect(isShareOfficePdfConvertible({ filename: '报表.xls' })).toBe(true)
    expect(isShareOfficePdfConvertible({ filename: '说明.md' })).toBe(false)

    const env = installDomEnv(1440)
    try {
      // A. v5-extras/dom-utils.js GFM single-hyphen `:-:` table separator validation
      const mdHost = new MiniElement('div')
      renderSafeMarkdownInto(
        mdHost,
        [
          '| 序号 | 项目 | 状态 |',
          '| :-: | :--- | ---: |',
          '| 1 | 网络安全审查 | 已通过 |',
          '',
          '| ::: | ::: |',
          '| 不是表头 | 普通管道行 |',
        ].join('\n'),
        { doc: env.doc, style: 'doc' },
      )
      expect(mdHost.querySelectorAll('table.v5x-md-table')).toHaveLength(1)
      expect(mdHost.querySelectorAll('table.v5x-md-table th').map((t) => t.textContent)).toEqual(['序号', '项目', '状态'])
      expect(mdHost.querySelectorAll('table.v5x-md-table td').map((t) => t.textContent)).toEqual(['1', '网络安全审查', '已通过'])

      // B. Share Guest Viewer PDF-First for `.docx`
      const pdfGuestHost = new MiniElement('div')
      const seenUrls: string[] = []
      const pdfBytesBuf = SAMPLE_PDF_BYTES.buffer.slice(SAMPLE_PDF_BYTES.byteOffset, SAMPLE_PDF_BYTES.byteOffset + SAMPLE_PDF_BYTES.byteLength)
      const guestPdfCtrl = createShareGuestViewController({
        token: 'tok_docx_pdf',
        hostEl: pdfGuestHost,
        doc: env.doc,
        win: env.win,
        loadPdfJs: makeMockPdfJs({ numPages: 11 }),
        fetchImpl: async (url: string) => {
          seenUrls.push(url)
          if (url === '/api/shares/tok_docx_pdf') {
            return {
              ok: true,
              status: 200,
              headers: { get: () => 'application/json' },
              json: async () => ({
                title: '附录4：并网协议.docx',
                scope: 'doc',
                requiresPasscode: false,
                unlocked: true,
                expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                document: {
                  fileId: 'fil_4',
                  filename: '附录4：并网协议.docx',
                  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  previewKind: 'a4_doc',
                  bytes: 36_528,
                  version: 'v1.0',
                },
                marginNotes: [{ id: 'mn_1', presetLabel: '合规核验', intent: 'citation', comment: '第11页横版表完整', anchor: { page: 11 } }],
              }),
            }
          }
          if (url === '/api/shares/tok_docx_pdf/preview-pdf') {
            return { ok: true, status: 200, headers: { get: () => 'application/pdf' }, arrayBuffer: async () => pdfBytesBuf }
          }
          return { ok: false, status: 404, headers: { get: () => 'text/plain' }, text: async () => 'not found' }
        },
      })
      await guestPdfCtrl.mount(pdfGuestHost)
      expect(seenUrls).toContain('/api/shares/tok_docx_pdf/preview-pdf')
      expect(seenUrls.some((u) => u.includes('/content'))).toBe(false)
      expect(pdfGuestHost.querySelector('#v5x-guest-pdf-host')).toBeTruthy()
      expect(guestPdfCtrl.getPdfHandle()?.getPageCount()).toBe(11)
      expect(pdfGuestHost.querySelectorAll('.v5-mn-card')).toHaveLength(1)

      // Toggling 隐藏边注 hides margin column without destroying PDF viewer
      pdfGuestHost.querySelector('#v5x-btn-guest-notes')?.click()
      expect(guestPdfCtrl.isNotesVisible()).toBe(false)
      expect(pdfGuestHost.querySelector('.v5-a4-margin-col')?.classList.contains('is-folded')).toBe(true)
      guestPdfCtrl.destroy()

      // C. Share Guest Viewer Multi-Section Auto-Height Fallback when /preview-pdf returns 503
      const fbHost = new MiniElement('div')
      const fbCtrl = createShareGuestViewController({
        token: 'tok_docx_fb',
        hostEl: fbHost,
        doc: env.doc,
        win: env.win,
        loadDocxPreview: async () => ({
          renderAsync: async (_buf: ArrayBuffer, stagingHost: MiniElement) => {
            const s1 = new MiniElement('section')
            s1.className = 'ar-docx'
            s1.scrollWidth = 794
            s1.scrollHeight = 1123
            s1.textContent = '第一节封面'
            const s2 = new MiniElement('section')
            s2.className = 'ar-docx'
            s2.scrollWidth = 794
            s2.scrollHeight = 2640 // tall multi-page section -> MUST NOT be clipped to 1123!
            s2.textContent = '第二节超长正文'
            const s3 = new MiniElement('section')
            s3.className = 'ar-docx'
            s3.scrollWidth = 1123 // landscape section -> MUST scale width proportionally!
            s3.scrollHeight = 794
            s3.textContent = '第三节横版宽表'
            stagingHost.append(s1, s2, s3)
          },
        }),
        fetchImpl: async (url: string) => {
          if (url === '/api/shares/tok_docx_fb') {
            return {
              ok: true,
              status: 200,
              headers: { get: () => 'application/json' },
              json: async () => ({
                title: '回退多节测试.docx',
                scope: 'doc',
                requiresPasscode: false,
                unlocked: true,
                expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
                document: { fileId: 'fil_fb', filename: '回退多节测试.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', previewKind: 'a4_doc' },
                marginNotes: [],
              }),
            }
          }
          if (url === '/api/shares/tok_docx_fb/preview-pdf') {
            return { ok: false, status: 503, headers: { get: () => 'application/json' }, text: async () => '{}' }
          }
          if (url.startsWith('/api/shares/tok_docx_fb/content')) {
            return { ok: true, status: 200, headers: { get: () => 'application/octet-stream' }, arrayBuffer: async () => new Uint8Array([80, 75, 3, 4]).buffer }
          }
          return { ok: false, status: 404, headers: { get: () => 'text/plain' }, text: async () => '' }
        },
      })
      await fbCtrl.mount(fbHost)
      const boxes = fbHost.querySelectorAll('.v5x-a4-scale-box')
      expect(boxes).toHaveLength(3) // NEVER stuffed into 1 794x1123 box!
      expect(boxes[1]?.dataset.logicalHeight).toBe('2640')
      expect(boxes[2]?.dataset.logicalWidth).toBe('1123')
      expect(fbHost.querySelector('.v5x-a4-page-ind')?.textContent).toBe('第 1 / 3 页')
      fbCtrl.destroy()
    } finally {
      env.restore()
    }
  })
})

describe('PDF-UX-06: True Page Aspect Placeholders, Landscape/Widescreen Width, Official TextLayer + scaleX & ±6 Virtualization', () => {
  it('initializes 16:9 PPTX placeholders at 960x540 (zero -445px jump), lazily probes mixed landscape pages, renders official TextLayer & scaleX fallback, and evicts canvases outside ±6 window', async () => {
    // 1. Geometry calculation checks
    expect(computeLogicalPageDimensions({ width: 595, height: 842 })).toMatchObject({ logicalWidth: 794, logicalHeight: 1124, isLandscape: false })
    expect(computeLogicalPageDimensions({ width: 842, height: 595 })).toMatchObject({ logicalWidth: 842, logicalHeight: 595, isLandscape: true })
    expect(computeLogicalPageDimensions({ width: 1280, height: 720 })).toMatchObject({ logicalWidth: 960, logicalHeight: 540, isLandscape: true })

    const env = installDomEnv(1440)
    try {
      // 2. 16:9 PPTX -> Page 1 read BEFORE creating placeholders -> ALL 8 placeholders initialize to 960x540!
      const deckHost = new MiniElement('div')
      const deckHandle = await mountV5PdfViewer(deckHost, {
        file: { id: 'f_pptx', filename: '项目路演_16x9.pptx', bytes: 1_500_000 },
        fetchBuffer: async () => SAMPLE_PDF_BYTES.buffer,
        loadPdfJs: makeMockPdfJs({ numPages: 8, getDims: () => ({ width: 1280, height: 720 }) }),
      })
      const deckPages = deckHost.querySelectorAll('.v5-pdf-page')
      expect(deckPages).toHaveLength(8)
      // Even unrendered page 8 starts at exact 960x540 (NOT 794x1123!)
      expect(deckPages[7]?.style.width).toBe('960px')
      expect(deckPages[7]?.style.height).toBe('540px')
      deckHandle.destroy()

      // 3. Mixed Portrait + Landscape (Page 4 is 842x595) -> lazily probed BEFORE Page 4 renders
      const mixedHost = new MiniElement('div')
      const mixedHandle = await mountV5PdfViewer(mixedHost, {
        file: { id: 'f_mix', filename: '附录4_混排.pdf', bytes: 200_000 },
        fetchBuffer: async () => SAMPLE_PDF_BYTES.buffer,
        loadPdfJs: makeMockPdfJs({
          numPages: 6,
          getDims: (p: number) => (p === 4 ? { width: 842, height: 595 } : { width: 595, height: 842 }),
        }),
      })
      await new Promise((r) => setTimeout(r, 25))
      const mixedPages = mixedHost.querySelectorAll('.v5-pdf-page')
      expect(mixedPages[0]?.style.width).toBe('794px')
      expect(mixedPages[3]?.style.width).toBe('842px')
      expect(mixedPages[3]?.style.height).toBe('595px')
      mixedHandle.destroy()

      // 4. Official pdfjsLib.TextLayer path materializes --font-height / --scale-x / --rotate onto .v5-pdf-text-span
      let officialCalled = false
      const mockOfficialPdfJs = {
        TextLayer: class {
          container: MiniElement
          textDivs: MiniElement[] = []
          constructor({ container }: { container: MiniElement }) {
            this.container = container
          }
          async render() {
            officialCalled = true
            const sp = new MiniElement('span')
            sp.textContent = 'Mixed 2026 文本'
            sp.style.setProperty('--font-height', '12px')
            sp.style.setProperty('--scale-x', '1.145')
            sp.style.setProperty('--rotate', '0deg')
            this.textDivs.push(sp)
            this.container.appendChild(sp)
          }
        },
      }
      const officialLayer = await buildSelectablePdfTextLayer(
        { getTextContent: async () => ({ items: [{ str: 'Mixed 2026 文本' }], styles: { f1: { fontFamily: 'sans-serif' } } }) },
        { scale: 1.33, width: 794, height: 1123, rawDims: { pageWidth: 595, pageHeight: 842, pageX: 0, pageY: 0 } },
        mockOfficialPdfJs,
      )
      expect(officialCalled).toBe(true)
      const officialSpan = officialLayer?.querySelector('.v5-pdf-text-span')
      expect(officialSpan?.style.fontSize).toBe('15.96px')
      expect(officialSpan?.style.transform).toContain('scaleX(1.145)')

      // 5. Fallback measureText scaleX alignment when pdfjsLib.TextLayer is unavailable
      const fallbackLayer = await buildSelectablePdfTextLayer(
        {
          getTextContent: async () => ({
            items: [{ str: 'ABC-123', transform: [12, 0, 0, 12, 50, 700], width: 100, fontName: 'f1', hasEOL: false }],
            styles: { f1: { fontFamily: 'sans-serif', ascent: 0.85 } },
          }),
        },
        { scale: 1.5, width: 794, height: 1123, transform: [1.5, 0, 0, -1.5, 0, 1123] },
        null,
        { font: '', measureText: () => ({ width: 100 }) },
      )
      const fbSpan = fallbackLayer?.querySelector('.v5-pdf-text-span')
      expect(fbSpan?.style.transform).toBe('scaleX(1.5000)')
      expect(fbSpan?.style.transformOrigin).toBe('0% 0%')

      // 6. Sliding-Window Canvas Virtualization (±6 pages): 20-page PDF evicts distant canvases cleanly
      const virtHost = new MiniElement('div')
      const virtHandle = await mountV5PdfViewer(virtHost, {
        file: { id: 'f_big', filename: '150页规格书.pdf', bytes: 9_000_000 },
        fetchBuffer: async () => SAMPLE_PDF_BYTES.buffer,
        loadPdfJs: makeMockPdfJs({ numPages: 20 }),
        virtualWindowRadius: 6,
      })
      await new Promise((r) => setTimeout(r, 25))
      // Initial render near Page 1 -> Pages 1..3 rendered
      expect(virtHost.querySelector('[data-pdf-page="1"] canvas.v5-pdf-canvas')).toBeTruthy()
      expect(virtHandle.getRenderedPageCount()).toBeLessThanOrEqual(4)

      // Jump to Page 15 -> Pages 1..8 are outside ±6 of 15 and MUST be evicted back to placeholders!
      virtHandle.focusTarget({ page: 15 })
      await new Promise((r) => setTimeout(r, 25))
      expect(virtHost.querySelector('[data-pdf-page="15"] canvas.v5-pdf-canvas')).toBeTruthy()
      expect(virtHost.querySelector('[data-pdf-page="1"] canvas.v5-pdf-canvas')).toBeNull()
      expect(virtHost.querySelector('[data-pdf-page="1"] .v5-pdf-page-placeholder')).toBeTruthy()
      // Exact box dimensions preserved after eviction (0px scroll jump)
      expect(virtHost.querySelector('article.v5-pdf-page[data-pdf-page="1"]')?.style.width).toBe('794px')
      expect(virtHost.querySelector('[data-pdf-page="1"] .v5-pdf-scale-box')?.style.width).toMatch(/^\d+px$/)
      expect(virtHandle.getRenderedPageCount()).toBeLessThanOrEqual(4)

      virtHandle.destroy()
    } finally {
      env.restore()
    }
  })
})
