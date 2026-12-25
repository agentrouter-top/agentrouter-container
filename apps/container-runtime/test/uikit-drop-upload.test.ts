import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_UPLOAD_CONCURRENCY,
  bindDropUploadZone,
  buildFileDedupeKey,
  createDropUploadController,
  createPresignTransportAdapter,
  createThrottledProgressEmitter,
  formatFileBatchLabel,
  formatScanFeedback,
  formatUploadBatchFeedback,
  renderUploadFileList,
  summarizeFileSelection,
// @ts-expect-error Untyped browser ESM kit module tested in Node
} from '../web/kit/drop-upload-kit.js'
import {
  completePresignedProjectFile,
  notifyProjectIntake,
  presignProjectFile,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/api.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM view module tested in Node
import { createDropIntakeView } from '../web/views/drop-intake-view.js'
// @ts-expect-error Untyped browser ESM view module tested in Node
import { createQuickUploadView } from '../web/views/quick-upload-view.js'
// @ts-expect-error Untyped browser ESM view module tested in Node
import { createComposerController } from '../web/views/composer-controller.js'
// @ts-expect-error Untyped browser ESM view module tested in Node
import { createProjectActions } from '../web/views/project-actions.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Minimal XSS-verifying DOM harness for Node tests ----

class MiniTextNode {
  nodeType = 3
  textContent: string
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
    const has = this.set.has(token)
    const next = force !== undefined ? Boolean(force) : !has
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

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  title = ''
  value = ''
  checked = false
  disabled = false
  files: File[] = []
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  clickCount = 0
  resetCount = 0
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string, id = '') {
    this.tagName = tagName.toUpperCase()
    this.id = id
  }

  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    if (this.childNodes.length === 0) return this._text
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node instanceof MiniElement) {
      node.parentNode = this
    }
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const child of this.childNodes) {
      if (child instanceof MiniElement && child.contains(target)) return true
    }
    return false
  }
  closest(selector: string): MiniElement | null {
    const token = selector.toUpperCase()
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.tagName === token) return cur
      cur = cur.parentNode
    }
    return null
  }
  reset() {
    this.resetCount += 1
  }
  click() {
    this.clickCount += 1
    this.dispatchEvent('click', { target: this })
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    const idx = arr.indexOf(fn)
    if (idx >= 0) arr.splice(idx, 1)
  }
  listenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length
  }
  dispatchEvent(type: string, evt: Record<string, unknown> = {}) {
    const arr = (this.listeners.get(type) ?? []).slice()
    const eventObj = {
      preventDefault() {},
      stopPropagation() {},
      target: this,
      ...evt,
    }
    for (const fn of arr) {
      fn(eventObj)
    }
    return eventObj
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const isId = selector.startsWith('#')
    const isClass = selector.startsWith('.')
    const token = isId || isClass ? selector.slice(1) : selector
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          const matched = isId
            ? child.id === token
            : isClass
              ? child.classList.contains(token)
              : child.tagName.toLowerCase() === token
          if (matched) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
}

function installMiniDom(elementsById: Record<string, MiniElement> = {}) {
  const prevDoc = globalThis.document
  const prevWin = (globalThis as Record<string, unknown>).window
  const body = new MiniElement('body')
  const map = new Map<string, MiniElement>()
  for (const [id, node] of Object.entries(elementsById)) {
    node.id = id
    map.set(id, node)
    body.appendChild(node)
  }
  const findById = (node: MiniElement, id: string): MiniElement | null => {
    if (node.id === id) return node
    for (const child of node.childNodes) {
      if (child instanceof MiniElement) {
        const hit = findById(child, id)
        if (hit) return hit
      }
    }
    return null
  }
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => map.get(id) ?? findById(body, id),
  }
  ;(globalThis as unknown as { window: unknown }).window = {
    innerWidth: 1280,
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    dispatchEvent: () => {},
  }
  return () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
    ;(globalThis as unknown as { window: unknown }).window = prevWin
  }
}

interface MockFileEntry {
  isFile: true
  isDirectory: false
  name: string
  file: (ok: (f: File) => void, err?: (e: Error) => void) => void
}

interface MockDirEntry {
  isFile: false
  isDirectory: true
  name: string
  createReader: () => {
    readEntries: (ok: (entries: MockFsEntry[]) => void, err?: (e: Error) => void) => void
  }
}

type MockFsEntry = MockFileEntry | MockDirEntry

function mockFile(name: string, content = 'payload', type = 'application/octet-stream', lastModified = 1700000000000): File {
  return new File([content], name, { type, lastModified })
}

function makeFileEntry(name: string, content = 'content', type = 'application/pdf'): MockFileEntry {
  return {
    isFile: true,
    isDirectory: false,
    name,
    file: (ok) => queueMicrotask(() => ok(mockFile(name, content, type))),
  }
}

function makeDirEntry(name: string, children: MockFsEntry[]): MockDirEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let sent = false
      return {
        readEntries: (ok) => {
          queueMicrotask(() => {
            if (sent) {
              ok([])
              return
            }
            sent = true
            ok(children)
          })
        },
      }
    },
  }
}

function makeEntryDataTransfer(entries: MockFsEntry[]) {
  return {
    types: ['Files'],
    dropEffect: 'none',
    files: entries.map((e) => mockFile(e.name, e.isDirectory ? '' : 'stub', '')),
    items: entries.map((entry) => ({
      kind: 'file',
      webkitGetAsEntry: () => entry,
      getAsFile: () => (entry.isDirectory ? mockFile(entry.name, '', '') : mockFile(entry.name, 'stub')),
    })),
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Wave U1 — Unified Reusable Drop & Resumable Upload UI Kit', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
    vi.restoreAllMocks()
    state.me = null
    state.definition = null
    state.projects = []
    state.operatorProjects = []
    state.activeProjectId = null
    state.activeProject = null
    state.activeFiles = []
    state.uploadingFiles = []
    state.events = []
    state.annotations = []
    state.composerPendingFiles = []
    state.failedMessages = []
    state.stagedFilesByProject = {}
  })

  describe('1. Reusability, Security & Consolidation Static Contracts', () => {
    it('keeps drop-upload-kit.js 100% recipe-agnostic with zero vertical copy, zero forbidden terms, and zero innerHTML', async () => {
      const kitSource = await readFile(path.join(WEB_DIR, 'kit', 'drop-upload-kit.js'), 'utf8')

      const forbiddenVerticalOrUnsafe = [
        'bid-delivery',
        'finance-copilot',
        'supply-ops',
        '标书',
        '招标',
        '财务',
        '对账',
        '告警',
        '工单',
        '序章',
        '供应商',
        'innerHTML',
        'outerHTML',
        'insertAdjacentHTML',
        '沙箱',
        '中控台',
        '应用项目',
        '本单文件',
      ]
      for (const token of forbiddenVerticalOrUnsafe) {
        expect(kitSource, `unexpected token "${token}" in drop-upload-kit.js`).not.toContain(token)
      }

      expect(kitSource).toContain('export function createDropUploadController')
      expect(kitSource).toContain('export function bindDropUploadZone')
      expect(kitSource).toContain('export function formatUploadBatchFeedback')
      expect(kitSource).toContain('export function createPresignTransportAdapter')
    })

    it('consolidates all 4 upload views onto web/kit/drop-upload-kit.js while preserving #drop-intake-resume-strip & DOM hooks', async () => {
      const [dropIntakeSrc, quickUploadSrc, composerCtrlSrc, projectActionsSrc] = await Promise.all([
        readFile(path.join(WEB_DIR, 'views', 'drop-intake-view.js'), 'utf8'),
        readFile(path.join(WEB_DIR, 'views', 'quick-upload-view.js'), 'utf8'),
        readFile(path.join(WEB_DIR, 'views', 'composer-controller.js'), 'utf8'),
        readFile(path.join(WEB_DIR, 'views', 'project-actions.js'), 'utf8'),
      ])

      for (const [name, src] of [
        ['drop-intake-view.js', dropIntakeSrc],
        ['quick-upload-view.js', quickUploadSrc],
        ['composer-controller.js', composerCtrlSrc],
        ['project-actions.js', projectActionsSrc],
      ] as const) {
        expect(src, `${name} should import drop-upload-kit.js`).toContain('../kit/drop-upload-kit.js')
      }

      // Preserve 48h resume strip DOM IDs & behavior in drop-intake-view.js
      expect(dropIntakeSrc).toContain('drop-intake-resume-strip')
      expect(dropIntakeSrc).toContain('drop-intake-resume-checkbox')
      expect(dropIntakeSrc).toContain('btn-drop-intake-switch-new')
      expect(dropIntakeSrc).toContain('bindDropUploadZone')
      expect(dropIntakeSrc).toContain('renderUploadFileList')

      // Eliminated manual sequential file upload loops in composer-controller.js
      expect(composerCtrlSrc).not.toContain('for (let i = 0; i < pending.length; i += 1)')
      expect(composerCtrlSrc).not.toContain('for (let i = 0; i < entry.pendingFiles.length; i += 1)')
    })
  })

  describe('2. Headless Controller: Recursive Drop, Queue Dedup, 4-Concurrent Streaming + 2-Pass Instant Resume/Dedup', () => {
    it('extracts nested folders, filters junk, disambiguates duplicate names, deduplicates queue, and tracks quota cleanly without DOM', async () => {
      const states: Array<{ count: number; scanning: boolean; overProjectQuota: boolean }> = []
      const controller = createDropUploadController({
        maxProjectStorageBytes: 50,
        uploadFile: async () => ({ file: { id: 'f_1', filename: 'a.pdf', bytes: 1 } }),
      })
      const unsub = controller.subscribe((snap: { count: number; scanning: boolean; overProjectQuota: boolean }) => {
        states.push({
          count: snap.count,
          scanning: snap.scanning,
          overProjectQuota: snap.overProjectQuota,
        })
      })

      const tree = makeDirEntry('客户资料', [
        makeFileEntry('.DS_Store', 'junk'),
        makeDirEntry('A组', [makeFileEntry('报价.xlsx', '12345678901234567890')]),
        makeDirEntry('B组', [makeFileEntry('报价.xlsx', '12345678901234567890123456789012345')]),
      ])

      const extracted = await controller.extractFromDataTransfer(makeEntryDataTransfer([tree]))
      expect(extracted.files).toHaveLength(2)
      expect(extracted.skippedJunkCount).toBe(1)
      expect(extracted.folderCount).toBe(3)
      expect(extracted.feedback.text).toContain('已读取 2 份资料')
      expect(extracted.feedback.text).toContain('已自动忽略 1 个系统临时文件')

      const names = controller.getExistingNames().sort()
      expect(names).toEqual(['A组__报价.xlsx', 'B组__报价.xlsx'])

      // Re-adding identical files is deduplicated
      const dupAdd = controller.addFiles(extracted.files)
      expect(dupAdd.added).toBe(0)
      expect(controller.getFiles()).toHaveLength(2)

      // Quota warning triggered (20 + 35 = 55 > 50)
      const summary = controller.getSelectionSummary()
      expect(summary.totalBytes).toBe(55)
      expect(summary.folderCount).toBe(2)
      expect(summary.overProjectQuota).toBe(true)

      // Removing one file drops below quota
      expect(controller.removeFileAt(1)).toBe(true)
      expect(controller.getSelectionSummary().overProjectQuota).toBe(false)
      expect(states.some((s) => s.scanning)).toBe(true)

      controller.clearFiles()
      expect(controller.getFiles()).toHaveLength(0)
      unsub()
      controller.destroy()
    })

    it('runs 4-concurrent streaming + Pass 1 resume skip + Pass 2 SHA-256 instant dedup + throttled Chinese progress', async () => {
      let inFlight = 0
      let maxInFlight = 0
      const uploadedNames: string[] = []
      const instantCalls: Array<{ hasSha256: boolean; count: number }> = []
      const progressTexts: string[] = []

      const bigContent = 'A'.repeat(2048)
      const files = [
        mockFile('already-uploaded.pdf', 'existing-10b'),
        mockFile('dup-by-hash.pdf', bigContent),
        mockFile('new-1.pdf', 'n1'),
        mockFile('new-2.pdf', 'n2'),
        mockFile('new-3.pdf', 'n3'),
        mockFile('new-4.pdf', 'n4'),
        mockFile('new-5.pdf', 'n5'),
      ]

      let fakeClock = 1000
      const controller = createDropUploadController({
        concurrency: DEFAULT_UPLOAD_CONCURRENCY,
        hashMinBytes: 1024,
        hashMaxBytes: 64 * 1024 * 1024,
        progressThrottleMs: 120,
        nowFn: () => {
          fakeClock += 200
          return fakeClock
        },
        instantCheck: async (_projectId: string, items: Array<{ clientKey: string; filename: string; bytes: number; sha256?: string }>) => {
          const hasSha256 = items.some((i) => Boolean(i.sha256))
          instantCalls.push({ hasSha256, count: items.length })
          return {
            results: items.map((item) => {
              if (!hasSha256 && item.filename === 'already-uploaded.pdf') {
                return {
                  clientKey: item.clientKey,
                  status: 'already_exists',
                  file: { id: 'fil_skip', filename: item.filename, bytes: item.bytes },
                }
              }
              if (hasSha256 && item.filename === 'dup-by-hash.pdf' && item.sha256) {
                return {
                  clientKey: item.clientKey,
                  status: 'instant_deduped',
                  file: { id: 'fil_dedup', filename: item.filename, bytes: item.bytes },
                }
              }
              return { clientKey: item.clientKey, status: 'upload_required' }
            }),
          }
        },
        uploadFile: async (_projectId: string, file: File) => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 15))
          uploadedNames.push(file.name)
          inFlight -= 1
          return {
            file: {
              id: `fil_${file.name}`,
              filename: file.name,
              bytes: file.size,
              mimeType: file.type,
            },
          }
        },
      })

      controller.addFiles(files)
      const res = await controller.uploadQueue({
        projectId: 'prj_resumable_1',
        resumed: true,
        onProgress: (_p: unknown, fb: { text: string }) => {
          progressTexts.push(fb.text)
        },
      })

      expect(res.uploaded).toHaveLength(7)
      expect(res.errors).toHaveLength(0)
      expect(res.skippedExistingCount).toBe(1)
      expect(res.instantDedupedCount).toBe(1)
      expect(res.uploadedNewCount).toBe(5)
      expect(uploadedNames.sort()).toEqual(['new-1.pdf', 'new-2.pdf', 'new-3.pdf', 'new-4.pdf', 'new-5.pdf'])
      expect(maxInFlight).toBe(4)
      expect(instantCalls).toHaveLength(2)
      expect(instantCalls[0]?.hasSha256).toBe(false)
      expect(instantCalls[1]?.hasSha256).toBe(true)

      expect(progressTexts.some((t) => t.includes('正在核对已传文件'))).toBe(true)
      expect(progressTexts.some((t) => t.includes('已秒跳过 1 份已传文件'))).toBe(true)
      expect(res.feedback.tone).toBe('ok')
      expect(res.feedback.hasInstant).toBe(true)
      expect(res.feedback.text).toContain('新上传 5 份')
      expect(res.feedback.text).toContain('已秒跳过 1 份')
      expect(res.feedback.text).toContain('秒传复用 1 份')
    })

    it('throttles burst progress updates while immediately dispatching phase transitions and 100% completion', () => {
      let now = 1000
      const emitted: Array<{ phase: string; completed: number }> = []
      const emitter = createThrottledProgressEmitter(
        (p: { phase: string; completed: number }) => emitted.push({ phase: p.phase, completed: p.completed }),
        { intervalMs: 150, nowFn: () => now },
      )

      // First frame emits immediately
      emitter.emit({ phase: 'checking', completed: 0, total: 10 })
      // Phase transition emits immediately even at same timestamp
      emitter.emit({ phase: 'uploading', completed: 1, total: 10 })
      // Burst within 150ms is coalesced
      now += 20
      emitter.emit({ phase: 'uploading', completed: 2, total: 10 })
      now += 20
      emitter.emit({ phase: 'uploading', completed: 3, total: 10 })
      expect(emitted).toEqual([
        { phase: 'checking', completed: 0 },
        { phase: 'uploading', completed: 1 },
      ])

      // 100% completion frame emits immediately
      now += 20
      emitter.emit({ phase: 'uploading', completed: 10, total: 10 })
      expect(emitted).toEqual([
        { phase: 'checking', completed: 0 },
        { phase: 'uploading', completed: 1 },
        { phase: 'uploading', completed: 10 },
      ])
      emitter.cancel()
    })
  })

  describe('3. Presign Direct Upload Transport Hook & Graceful 501 Fallback', () => {
    it('executes presign -> direct PUT -> completePresignedFile when uploadMode is presign/auto', async () => {
      const steps: string[] = []
      const streamFallback = vi.fn(async () => {
        steps.push('stream_fallback')
        return { file: { id: 'fallback', filename: 'x', bytes: 1 } }
      })
      const mockDirectFetch = vi.fn(async (url: string, init?: RequestInit) => {
        steps.push(`put:${url}:${init?.method}`)
        expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/pdf')
        return new Response('', { status: 200 })
      })

      const controller = createDropUploadController({
        uploadMode: 'auto',
        uploadFile: streamFallback,
        presignFile: async (projectId: string, file: File) => {
          steps.push(`presign:${projectId}:${file.name}`)
          return {
            uploadToken: 'tok_signed_abc',
            fileId: 'fil_cos_1',
            key: 'proj/fil_cos_1',
            uploadUrl: 'https://cos.example.test/bucket/proj/fil_cos_1?X-Amz-Signature=deadbeef',
            method: 'PUT',
            headers: { 'Content-Type': 'application/pdf' },
          }
        },
        completePresignedFile: async (projectId: string, body: { uploadToken: string }) => {
          steps.push(`complete:${projectId}:${body.uploadToken}`)
          return {
            file: { id: 'fil_cos_1', filename: 'design.pdf', bytes: 9, mimeType: 'application/pdf' },
            deduplicated: false,
          }
        },
        fetchImpl: mockDirectFetch,
      })

      const res = await controller.uploadFiles([mockFile('design.pdf', '123456789', 'application/pdf')], {
        projectId: 'prj_cos_1',
      })

      expect(res.errors).toHaveLength(0)
      expect(res.uploaded).toHaveLength(1)
      expect(res.uploaded[0]?.id).toBe('fil_cos_1')
      expect(streamFallback).not.toHaveBeenCalled()
      expect(steps).toEqual([
        'presign:prj_cos_1:design.pdf',
        'put:https://cos.example.test/bucket/proj/fil_cos_1?X-Amz-Signature=deadbeef:PUT',
        'complete:prj_cos_1:tok_signed_abc',
      ])
    })

    it('falls back cleanly to streaming on 501 direct_upload_not_configured and caches unavailability for subsequent files', async () => {
      const presignCalls: string[] = []
      const streamCalls: string[] = []
      const fallbackEvents: string[] = []

      const adapter = createPresignTransportAdapter({
        presignFile: async (_projectId: string, file: File) => {
          presignCalls.push(file.name)
          const err = new Error('Presigned direct object upload is not enabled when STORAGE_PROVIDER=local') as Error & {
            status?: number
            code?: string
          }
          err.status = 501
          err.code = 'direct_upload_not_configured'
          throw err
        },
        completePresignedFile: async () => {
          throw new Error('should not be called')
        },
        fallbackUploadFile: async (_projectId: string, file: File) => {
          streamCalls.push(file.name)
          return { file: { id: `fil_${file.name}`, filename: file.name, bytes: file.size } }
        },
        onFallback: (_err: unknown, file: File) => fallbackEvents.push(file.name),
      })

      const controller = createDropUploadController({
        uploadMode: 'auto',
        concurrency: 1,
        presignTransport: adapter,
      })

      const res = await controller.uploadFiles(
        [mockFile('one.pdf', '111'), mockFile('two.pdf', '222'), mockFile('three.pdf', '333')],
        { projectId: 'prj_local_1' },
      )

      expect(res.errors).toHaveLength(0)
      expect(res.uploaded).toHaveLength(3)
      // Presign attempted only once; subsequent files skipped 501 probe and streamed directly
      expect(presignCalls).toEqual(['one.pdf'])
      expect(fallbackEvents).toEqual(['one.pdf'])
      expect(streamCalls).toEqual(['one.pdf', 'two.pdf', 'three.pdf'])
      expect(adapter.isDirectUploadUnavailable()).toBe(true)
    })

    it('retries transient 503 PUT errors on presigned direct upload without falling back', async () => {
      let putAttempts = 0
      const controller = createDropUploadController({
        uploadMode: 'presign',
        maxRetries: 2,
        retryDelaysMs: [1, 1],
        sleepFn: async () => {},
        presignFile: async () => ({
          uploadToken: 'tok_retry',
          uploadUrl: 'https://oss.example.test/obj',
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
        completePresignedFile: async () => ({
          file: { id: 'fil_retried', filename: 'retry.bin', bytes: 4 },
        }),
        fetchImpl: async () => {
          putAttempts += 1
          if (putAttempts === 1) return new Response('busy', { status: 503 })
          return new Response('', { status: 200 })
        },
      })

      const res = await controller.uploadFiles([mockFile('retry.bin', '1234')], {
        projectId: 'prj_retry',
      })
      expect(putAttempts).toBe(2)
      expect(res.errors).toHaveLength(0)
      expect(res.uploaded[0]?.id).toBe('fil_retried')
    })
  })

  describe('4. Automatic Non-Blocking Customer Intake Notify (`notifyProjectIntake`)', () => {
    it('triggers notifyProjectIntake with safe batchId, accurate fileCount & totalBytes on completion without blocking', async () => {
      const notified: Array<{ projectId: string; payload: Record<string, unknown> }> = []
      const controller = createDropUploadController({
        intakeNotifyEnabled: true,
        intakeNotifyEntry: 'concierge_drop',
        generateBatchId: () => 'intake_batch_001',
        uploadFile: async (_projectId: string, file: File) => ({
          file: { id: `fil_${file.name}`, filename: file.name, bytes: file.size },
        }),
        notifyIntake: async (projectId: string, payload: Record<string, unknown>) => {
          notified.push({ projectId, payload })
          return { accepted: true, deduplicated: false, batchId: payload.batchId }
        },
      })

      const res = await controller.uploadFiles(
        [mockFile('a.pdf', '12345'), mockFile('b.pdf', '1234567890')],
        { projectId: 'prj_intake_1' },
      )
      expect(res.intakeNotifyPromise).toBeTruthy()
      const notifyOutcome = await res.intakeNotifyPromise
      expect(notifyOutcome.ok).toBe(true)
      expect(notified).toEqual([
        {
          projectId: 'prj_intake_1',
          payload: {
            batchId: 'intake_batch_001',
            fileCount: 2,
            totalBytes: 15,
            entry: 'concierge_drop',
          },
        },
      ])
    })

    it('swallows 429/503/network errors from notifyIntake so customer drop upload NEVER fails or blocks', async () => {
      const observations: Array<{ ok: boolean; error?: unknown }> = []
      const controller = createDropUploadController({
        intakeNotifyEnabled: true,
        uploadFile: async (_projectId: string, file: File) => ({
          file: { id: 'fil_ok', filename: file.name, bytes: file.size },
        }),
        notifyIntake: async () => {
          const err = new Error('Too many intake notifications') as Error & { status?: number; code?: string }
          err.status = 429
          err.code = 'rate_limited'
          throw err
        },
        onIntakeNotified: (evt: { ok: boolean; error?: unknown }) => observations.push(evt),
      })

      const res = await controller.uploadFiles([mockFile('ok.pdf', 'hello')], {
        projectId: 'prj_rate_limited',
      })
      expect(res.uploaded).toHaveLength(1)
      expect(res.errors).toHaveLength(0)
      expect(res.feedback.tone).toBe('ok')

      const outcome = await res.intakeNotifyPromise
      expect(outcome.ok).toBe(false)
      expect(observations).toHaveLength(1)
      expect(observations[0]?.ok).toBe(false)
    })

    it('does not trigger notifyIntake when all files fail or when disabled', async () => {
      const notifySpy = vi.fn(async () => ({ accepted: true }))
      const controller = createDropUploadController({
        intakeNotifyEnabled: true,
        maxRetries: 0,
        uploadFile: async () => {
          const err = new Error('too big') as Error & { status?: number; code?: string }
          err.status = 413
          err.code = 'file_too_large'
          throw err
        },
        notifyIntake: notifySpy,
      })

      const failedRes = await controller.uploadFiles([mockFile('bad.pdf', 'x')], {
        projectId: 'prj_fail',
      })
      expect(failedRes.feedback.allFailed).toBe(true)
      expect(failedRes.intakeNotifyPromise).toBeNull()
      expect(notifySpy).not.toHaveBeenCalled()
    })

    it('wires api.notifyProjectIntake, api.presignProjectFile, and api.completePresignedProjectFile to exact server endpoints', async () => {
      const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        const method = String(init?.method || 'GET')
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        calls.push({ url, method, body })
        return jsonResponse({ ok: true }, 200)
      })

      await notifyProjectIntake('prj_abc/1', {
        batchId: 'batch_42',
        fileCount: 3.9,
        totalBytes: 4096.7,
        entry: 'workspace',
      })
      await presignProjectFile('prj_abc/1', mockFile('spec.pdf', 'abcdef', 'application/pdf'), 'docs', {
        sha256: 'A'.repeat(64),
      })
      await completePresignedProjectFile('prj_abc/1', {
        uploadToken: 'tok_xyz',
        sha256: 'B'.repeat(64),
      })

      expect(fetchSpy).toHaveBeenCalledTimes(3)
      expect(calls[0]).toEqual({
        url: '/api/container/v1/projects/prj_abc%2F1/intake-notify',
        method: 'POST',
        body: {
          batchId: 'batch_42',
          fileCount: 3,
          totalBytes: 4096,
          entry: 'workspace',
        },
      })
      expect(calls[1]).toEqual({
        url: '/api/container/v1/projects/prj_abc%2F1/files/presign',
        method: 'POST',
        body: {
          filename: 'spec.pdf',
          relativePath: 'docs/spec.pdf',
          mimeType: 'application/pdf',
          bytes: 6,
          sha256: 'a'.repeat(64),
        },
      })
      expect(calls[2]).toEqual({
        url: '/api/container/v1/projects/prj_abc%2F1/files/presign/complete',
        method: 'POST',
        body: {
          uploadToken: 'tok_xyz',
          sha256: 'b'.repeat(64),
        },
      })
    })
  })

  describe('5. DOM Binder (`bindDropUploadZone`) & XSS-Safe File List Renderer (`renderUploadFileList`)', () => {
    it('binds drag/drop, page shield, keyboard & pickers cleanly and detaches all listeners on destroy()', async () => {
      const dropZoneEl = new MiniElement('div', 'zone')
      const pageDropEl = new MiniElement('section', 'page')
      const fileInputEl = new MiniElement('input', 'file-in')
      const folderInputEl = new MiniElement('input', 'folder-in')
      const pickFileBtnEl = new MiniElement('button', 'pick-file')
      const pickFolderBtnEl = new MiniElement('button', 'pick-folder')
      dropZoneEl.appendChild(pickFileBtnEl)
      dropZoneEl.appendChild(pickFolderBtnEl)
      pageDropEl.appendChild(dropZoneEl)

      const controller = createDropUploadController({
        uploadFile: async () => ({ file: { id: 'f1', filename: 'a', bytes: 1 } }),
      })

      const extractedBatches: Array<{ count: number }> = []
      let resolveDrop!: () => void
      const dropDone = new Promise<void>((resolve) => {
        resolveDrop = resolve
      })

      const binding = bindDropUploadZone({
        controller,
        dropZoneEl,
        pageDropEl,
        fileInputEl,
        folderInputEl,
        pickFileBtnEl,
        pickFolderBtnEl,
        onFilesExtracted: (extracted: { files: File[] }) => {
          extractedBatches.push({ count: extracted.files.length })
          if (extractedBatches.length === 1) resolveDrop()
        },
      })

      // Button clicks trigger respective inputs; clicking dropZoneEl background opens file picker
      pickFileBtnEl.click()
      expect(fileInputEl.clickCount).toBe(1)
      pickFolderBtnEl.click()
      expect(folderInputEl.clickCount).toBe(1)
      dropZoneEl.dispatchEvent('keydown', { key: 'Enter', target: dropZoneEl })
      expect(fileInputEl.clickCount).toBe(2)

      // Drag enter/over adds .is-drag-over, drop removes it and extracts nested folder
      const dt = makeEntryDataTransfer([makeDirEntry('dirA', [makeFileEntry('doc1.pdf', 'abc')])])
      dropZoneEl.dispatchEvent('dragover', { dataTransfer: dt })
      expect(dropZoneEl.classList.contains('is-drag-over')).toBe(true)
      expect(dt.dropEffect).toBe('copy')

      dropZoneEl.dispatchEvent('drop', { dataTransfer: dt })
      expect(dropZoneEl.classList.contains('is-drag-over')).toBe(false)
      await dropDone
      expect(extractedBatches[0]?.count).toBe(1)
      expect(controller.getFiles()).toHaveLength(1)

      // Input change extracts files and resets value
      fileInputEl.value = 'C:\\fakepath\\extra.pdf'
      fileInputEl.files = [mockFile('extra.pdf', 'xyz')]
      fileInputEl.dispatchEvent('change', { target: fileInputEl })
      expect(fileInputEl.value).toBe('')
      expect(controller.getFiles()).toHaveLength(2)

      // Destroy detaches every listener
      binding.destroy()
      expect(dropZoneEl.listenerCount('drop')).toBe(0)
      expect(pageDropEl.listenerCount('drop')).toBe(0)
      expect(fileInputEl.listenerCount('change')).toBe(0)
      expect(pickFileBtnEl.listenerCount('click')).toBe(0)
    })

    it('renders untrusted filenames safely via textContent (zero XSS), supports quota warnings and >50 expand/collapse', () => {
      cleanups.push(installMiniDom())
      const listEl = new MiniElement('div', 'drop-intake-file-list')
      const xssName = '<img src=x onerror=alert(1)>.pdf'
      const files: File[] = [mockFile(xssName, '0123456789')]
      for (let i = 1; i < 53; i += 1) {
        files.push(mockFile(`file-${i}.pdf`, '0123456789'))
      }

      let removedIdx = -1
      let expandedState = false
      let cleared = false

      const res = renderUploadFileList(listEl, {
        files,
        maxProjectStorageBytes: 200,
        previewLimit: 50,
        expanded: false,
        onRemove: (idx: number) => {
          removedIdx = idx
        },
        onClear: () => {
          cleared = true
        },
        onToggleExpand: (next: boolean) => {
          expandedState = next
        },
      })

      expect(res.summary.overProjectQuota).toBe(true)
      expect(listEl.querySelectorAll('.drop-intake-quota-warn')).toHaveLength(1)
      expect(listEl.querySelectorAll('.drop-intake-file-row')).toHaveLength(50)
      // Untrusted filename is placed strictly as textContent (zero parsed <img> element!)
      expect(listEl.querySelectorAll('img')).toHaveLength(0)
      expect(listEl.querySelectorAll('.drop-intake-file-name')[0]?.textContent).toBe(xssName)

      // Expand toggle button exists with preserved ID
      const toggleBtns = listEl.querySelectorAll('#btn-drop-intake-toggle-list')
      expect(toggleBtns).toHaveLength(1)
      expect(toggleBtns[0]?.textContent).toBe('展开查看其余 3 份')
      toggleBtns[0]?.click()
      expect(expandedState).toBe(true)

      // Remove and Clear buttons wire callbacks
      listEl.querySelectorAll('.drop-intake-file-remove')[0]?.click()
      expect(removedIdx).toBe(0)
      listEl.querySelectorAll('.link-btn')[0]?.click()
      expect(cleared).toBe(true)
    })
  })

  describe('6. Consolidated Views Integration (drop-intake, quick-upload, composer-controller, project-actions)', () => {
    it('drop-intake-view preserves #drop-intake-resume-strip 48h resume toggle and fires non-blocking intake-notify', async () => {
      const elements: Record<string, MiniElement> = {
        'view-drop-intake': new MiniElement('section'),
        'drop-intake-zone': new MiniElement('div'),
        'drop-intake-file-input': new MiniElement('input'),
        'drop-intake-folder-input': new MiniElement('input'),
        'btn-drop-intake-pick': new MiniElement('button'),
        'btn-drop-intake-pick-folder': new MiniElement('button'),
        'drop-intake-file-list': new MiniElement('div'),
        'drop-intake-scan-status': new MiniElement('div'),
        'drop-intake-resume-strip': new MiniElement('div'),
        'drop-intake-resume-checkbox': new MiniElement('input'),
        'drop-intake-resume-title': new MiniElement('span'),
        'drop-intake-resume-meta': new MiniElement('span'),
        'btn-drop-intake-switch-new': new MiniElement('button'),
        'drop-intake-title-field': new MiniElement('label'),
        'drop-intake-title': new MiniElement('input'),
        'drop-intake-notes': new MiniElement('textarea'),
        'drop-intake-error': new MiniElement('p'),
        'drop-intake-status': new MiniElement('span'),
        'btn-drop-intake-submit': new MiniElement('button'),
        'drop-intake-form': new MiniElement('form'),
        'drop-intake-invite-pill': new MiniElement('div'),
        'btn-drop-my-projects': new MiniElement('button'),
        'btn-drop-operator-inbox': new MiniElement('button'),
        'btn-drop-full-workroom': new MiniElement('button'),
      }
      cleanups.push(installMiniDom(elements))

      state.me = { authenticated: true, isExplicitOperator: false, maxUploadBytes: 10 * 1024 * 1024 }
      state.projects = [
        {
          id: 'prj_recent_1',
          title: '近期客户项目',
          status: 'open',
          deliveryReleaseMode: 'manual_release',
          updatedAt: new Date().toISOString(),
        },
      ]
      state.viewMode = 'drop-intake'

      const apiCalls: Array<{ url: string; method: string; body?: unknown }> = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        const method = String(init?.method || 'GET')
        apiCalls.push({ url, method })
        if (url.endsWith('/projects/prj_recent_1/files') && method === 'GET') {
          return jsonResponse({
            files: [{ id: 'f_old', area: 'inputs', filename: 'old.pdf', bytes: 1024 }],
          })
        }
        if (url.endsWith('/files/instant-check')) {
          return jsonResponse({ results: [] })
        }
        if (url.endsWith('/projects/prj_recent_1/files') && method === 'POST') {
          return jsonResponse({
            file: { id: 'f_new', filename: 'new.pdf', bytes: 5, mimeType: 'application/pdf' },
          }, 201)
        }
        if (url.endsWith('/projects/prj_recent_1/intake-notify')) {
          return jsonResponse({ accepted: true, deduplicated: false, batchId: 'intake_x' }, 202)
        }
        return jsonResponse({})
      })

      const toasts: Array<{ msg: string; tone?: string }> = []
      const openedProjects: string[] = []
      const view = createDropIntakeView({
        pendingInviteCode: '',
        ensureAiAccessBeforeAction: async () => true,
        ensureGuestAuthenticated: async () => {},
        renderComposerAttachments: () => {},
        showBanner: () => {},
        enterWorkroomLayer: () => {},
        setViewMode: (m: string) => {
          state.viewMode = m
        },
        syncBrowserUrl: () => {},
        refreshFrontdeskIndicator: () => {},
        refreshAccountAndProjectDrawers: () => {},
        refreshSessionData: async () => {},
        openProject: async (id: string) => {
          openedProjects.push(id)
        },
        showToast: (msg: string, tone?: string) => toasts.push({ msg, tone }),
      })

      view.bindDropIntakeListeners()
      await view.openDropIntakeView()
      // Let background resume probe finish
      await new Promise((r) => setTimeout(r, 20))

      expect(elements['drop-intake-resume-strip']!.classList.contains('hidden')).toBe(false)
      expect(elements['drop-intake-resume-title']!.textContent).toContain('继续补传到《近期客户项目》')
      expect(elements['drop-intake-title-field']!.classList.contains('hidden')).toBe(true)

      // Toggle off to "new independent project", then toggle back on
      elements['btn-drop-intake-switch-new']!.click()
      expect(elements['drop-intake-resume-strip']!.classList.contains('is-new-project')).toBe(true)
      expect(elements['drop-intake-title-field']!.classList.contains('hidden')).toBe(false)
      elements['btn-drop-intake-switch-new']!.click()
      expect(elements['drop-intake-resume-strip']!.classList.contains('is-new-project')).toBe(false)

      // Add a file and submit -> resumes into prj_recent_1 and triggers /intake-notify
      expect(view.addDropIntakeFiles([mockFile('new.pdf', '12345', 'application/pdf')])).toBe(1)
      await view.handleDropIntakeSubmit({ preventDefault() {} })
      await new Promise((r) => setTimeout(r, 20))

      expect(openedProjects).toEqual(['prj_recent_1'])
      expect(apiCalls.some((c) => c.url.endsWith('/projects/prj_recent_1/intake-notify'))).toBe(true)
      expect(toasts.some((t) => t.tone === 'ok')).toBe(true)
    })

    it('composer-controller uploads multiple attachments via kit and preserves remainingPending on partial failure', async () => {
      cleanups.push(
        installMiniDom({
          'btn-chat-send': new MiniElement('button'),
          'chat-input': new MiniElement('textarea'),
        }),
      )

      state.activeProjectId = 'prj_comp_1'
      state.activeProject = { id: 'prj_comp_1', status: 'open' }
      state.composerPendingFiles = [mockFile('ok.pdf', '1234'), mockFile('fail.pdf', '5678')]

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        if (url.endsWith('/files/instant-check')) {
          return jsonResponse({ results: [] })
        }
        if (url.endsWith('/projects/prj_comp_1/files')) {
          const fname = decodeURIComponent(
            String((init?.headers as Record<string, string>)['X-Sandbox-Filename'] || ''),
          )
          if (fname === 'fail.pdf') {
            return jsonResponse(
              { error: { code: 'file_too_large', message: 'File exceeds limit' } },
              413,
            )
          }
          return jsonResponse({
            file: { id: 'fil_ok_1', filename: fname, mimeType: 'application/pdf', bytes: 4 },
          }, 201)
        }
        return jsonResponse({})
      })

      const failedRecorded: Array<{ attachments: unknown[]; pendingFiles: File[] }> = []
      const ctrl = createComposerController({
        sendingMessage: false,
        ensureAiAccessBeforeAction: async () => true,
        createOrGetConsultProject: async () => ({
          project: { id: 'prj_comp_1' },
          isNewlyCreated: false,
        }),
        renderComposerStagedBar: () => {},
        refreshFrontdeskIndicator: () => {},
        syncL1InlineStatusInPlace: () => {},
        renderComposerAttachments: () => {},
        clearComposerQuote: () => {},
        recordFailedMessage: (entry: { attachments: unknown[]; pendingFiles: File[] }) =>
          failedRecorded.push(entry),
        updateComposerLockAndDisabled: () => {},
        ensureFallbackPolling: () => {},
        showToast: () => {},
      })

      await ctrl.handleSendTextMessage('请查看附件')
      expect(failedRecorded).toHaveLength(1)
      expect(failedRecorded[0]?.attachments).toHaveLength(1)
      expect(failedRecorded[0]?.pendingFiles.map((f) => f.name)).toEqual(['fail.pdf'])
    })

    it('quick-upload-view & project-actions upload cleanly via drop-upload-kit and fire workspace intake-notify in manual_release', async () => {
      const quickFileInput = new MiniElement('input', 'quick-files-input')
      quickFileInput.files = [mockFile('bundle.pdf', 'hello', 'application/pdf')]
      const elements: Record<string, MiniElement> = {
        'quick-files-input': quickFileInput,
        'quick-files-preview': new MiniElement('div'),
        'quick-title-input': new MiniElement('input'),
        'quick-notes-input': new MiniElement('textarea'),
        'quick-optional-fields': new MiniElement('div'),
        'quick-vault-container': new MiniElement('div'),
        'quick-upload-error': new MiniElement('p'),
        'quick-upload-status': new MiniElement('span'),
        'btn-quick-submit': new MiniElement('button'),
        'quick-upload-form': new MiniElement('form'),
        'studio-drawer-body': new MiniElement('div'),
        'studio-drawer-tabs': new MiniElement('div'),
        'studio-quota-section': new MiniElement('div'),
      }
      cleanups.push(installMiniDom(elements))

      const notifiedEndpoints: Array<{ url: string; entry?: string }> = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        const method = String(init?.method || 'GET')
        if (url.endsWith('/api/container/v1/projects') && method === 'POST') {
          return jsonResponse({
            project: {
              id: 'prj_quick_1',
              title: 'bundle',
              status: 'open',
              deliveryReleaseMode: 'manual_release',
            },
          }, 201)
        }
        if (url.endsWith('/files/instant-check')) {
          return jsonResponse({ results: [] })
        }
        if (url.endsWith('/files') && method === 'POST') {
          return jsonResponse({
            file: { id: 'fil_q1', filename: 'bundle.pdf', bytes: 5, mimeType: 'application/pdf' },
          }, 201)
        }
        if (url.endsWith('/intake-notify')) {
          const parsed = JSON.parse(String(init?.body || '{}')) as { entry?: string }
          notifiedEndpoints.push({ url, entry: parsed.entry })
          return jsonResponse({ accepted: true }, 202)
        }
        if (url.endsWith('/spaces/shared/files') && method === 'POST') {
          return jsonResponse({
            file: { id: 'sf_1', filename: 'shared.pdf', bytes: 4 },
          }, 201)
        }
        if (url.endsWith('/spaces/shared') && method === 'GET') {
          return jsonResponse({ studioFiles: [], customerFiles: [{ id: 'sf_1', filename: 'shared.pdf', bytes: 4 }] })
        }
        return jsonResponse({})
      })

      state.me = { authenticated: true, isExplicitOperator: false }
      const toasts: string[] = []
      const quickView = createQuickUploadView({
        ensureGuestAuthenticated: async () => {},
        refreshSessionData: async () => {},
        openProject: async () => {},
        showToast: (msg: string) => toasts.push(msg),
      })

      await quickView.handleQuickUploadSubmit({ preventDefault() {} })
      await new Promise((r) => setTimeout(r, 20))
      expect(toasts[0]).toContain('材料已上传')
      expect(notifiedEndpoints.some((n) => n.url.includes('prj_quick_1') && n.entry === 'drop')).toBe(true)

      // Now test project-actions handleUploadProjectFiles + handleUploadSharedFiles
      state.activeProjectId = 'prj_ws_1'
      state.activeProject = {
        id: 'prj_ws_1',
        title: 'WS',
        status: 'open',
        deliveryReleaseMode: 'manual_release',
        uploadUnlocked: true,
      }
      const notices: Array<{ text: string; tone?: string }> = []
      const actions = createProjectActions({
        isStudioDrawerOpen: () => false,
        showSpaceUploadNotice: (text: string, opts?: { tone?: string }) =>
          notices.push({ text, tone: opts?.tone }),
        showToast: (msg: string) => toasts.push(msg),
        refreshActiveProjectMeta: async () => {},
        updateSpaceTriggerBadges: () => {},
        pulseSpaceTriggerBadges: () => {},
        renderComposerStagedBar: () => {},
        renderTimeline: () => {},
        ensureGuestAuthenticated: async () => {},
        refreshAccountAndProjectDrawers: () => {},
        updateOpenCanvasButton: () => {},
      })

      await actions.handleUploadProjectFiles([mockFile('ws-doc.pdf', '12345', 'application/pdf')])
      await new Promise((r) => setTimeout(r, 20))
      expect(notifiedEndpoints.some((n) => n.url.includes('prj_ws_1') && n.entry === 'workspace')).toBe(true)
      expect(notices.some((n) => n.tone === 'ok' && n.text.includes('项目空间'))).toBe(true)

      await actions.handleUploadSharedFiles([mockFile('shared.pdf', '1234', 'application/pdf')])
      expect(notices.some((n) => n.tone === 'ok' && n.text.includes('共享空间'))).toBe(true)
    })

    it('covers formatUploadBatchFeedback, formatScanFeedback, formatFileBatchLabel, buildFileDedupeKey, and summarizeFileSelection edge cases', () => {
      expect(formatFileBatchLabel([])).toBe('')
      expect(formatFileBatchLabel(['only.pdf'])).toBe('only.pdf')
      expect(formatFileBatchLabel(['a.pdf', 'b.pdf', 'c.pdf'])).toBe('a.pdf 等 3 个文件')

      expect(formatScanFeedback({ files: [], skippedJunkCount: 3, folderCount: 1 }).text).toContain(
        '仅包含系统临时文件',
      )
      expect(formatScanFeedback({ files: [], skippedJunkCount: 0, folderCount: 2 }).text).toContain('为空')

      const progFb = formatUploadBatchFeedback(
        { phase: 'uploading', completed: 2, total: 4, percent: 50, skippedExistingCount: 0, instantDedupedCount: 0 },
        { targetLabel: '共享空间' },
      )
      expect(progFb.kind).toBe('progress')
      expect(progFb.text).toContain('到「共享空间」')

      const errFb = formatUploadBatchFeedback({
        uploaded: [{ id: 'f1', filename: 'a.pdf', bytes: 10 }],
        errors: [{ file: mockFile('b.pdf', 'x'), message: '网络失败' }],
      })
      expect(errFb.tone).toBe('warn')
      expect(errFb.hasErrors).toBe(true)
      expect(errFb.allFailed).toBe(false)

      const k1 = buildFileDedupeKey(mockFile('a.pdf', '123', 'application/pdf', 100))
      const k2 = buildFileDedupeKey(mockFile('a.pdf', '123', 'application/pdf', 100))
      expect(k1).toBe(k2)
      expect(summarizeFileSelection([], { maxProjectStorageBytes: 100 }).overProjectQuota).toBe(false)
    })
  })
})
