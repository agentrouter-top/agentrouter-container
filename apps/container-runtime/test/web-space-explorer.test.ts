import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  attachGlobalSpaceDropController,
  buildFileCatalog,
  buildSpaceTreeSections,
  countVisibleProjectFiles,
  createWorkspaceCanvasController,
  getFileKindBadge,
  isCanvasPreviewableFile,
  isInternalAgentFile,
  showPreExportGuardDialog,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/workspace-canvas.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderStudioProgressDrawer } from '../web/modules/studio-status.js'
import {
  normalizeMarkdownForDiff,
  registerDocumentViewers,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/doc-canvas-viewer.js'
import {
  imagePreviewViewer,
  isSupportedImageFile,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/image-preview.js'
import {
  parseCsvRows,
  textDataPreviewViewer,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/viewers/text-data-preview.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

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
  src = ''
  alt = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> = { setProperty() {} }
  disabled = false
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }
  get isConnected() {
    return true
  }
  get offsetWidth() {
    return 100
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
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
  focus() {}
  click() {
    const arr = this.listeners.get('click') ?? []
    for (const fn of arr) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this })
    }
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
  dispatchEvent(type: string, evt: Record<string, unknown> = {}) {
    const arr = this.listeners.get(type) ?? []
    for (const fn of arr) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this, ...evt })
    }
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
          if (matched) {
            out.push(child)
          }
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

function installMiniDom() {
  const prevDoc = globalThis.document
  const body = new MiniElement('body')
  const docListeners = new Map<string, Array<(e: unknown) => void>>()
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
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    getElementById: (id: string) => findById(body, id),
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(type) ?? []
      arr.push(fn)
      docListeners.set(type, arr)
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(type) ?? []
      const idx = arr.indexOf(fn)
      if (idx >= 0) arr.splice(idx, 1)
    },
  }
  return () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
  }
}

describe('Space Folder Explorer, Multi-Format Previewers, Diff Normalization & Terminology Boundaries', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('groups project and shared files into folder sections while hiding internal .ar-* and working/specialists/* scratchfiles', () => {
    const files = [
      { id: 'f_deliv', area: 'deliverables', filename: '技术方案.md', path: 'v1.0/技术方案.md', mimeType: 'text/markdown', bytes: 2048 },
      { id: 'f_input', area: 'inputs', filename: '招标文件.pdf', path: '招标文件.pdf', mimeType: 'application/pdf', bytes: 4096 },
      { id: 'f_voice', area: 'inputs', filename: 'voice.webm', path: 'voice.webm', mimeType: 'audio/webm', bytes: 1024 },
      { id: 'f_draft', area: 'working', filename: '修改草稿.md', path: 'working-drafts/修改草稿.md', mimeType: 'text/markdown', bytes: 1500 },
      { id: 'f_ar_note', area: 'working', filename: '.ar-studio-notes.md', path: '.ar-studio-notes.md', mimeType: 'text/markdown', bytes: 300 },
      { id: 'f_spec_tmp', area: 'working', filename: 'ch3.md', path: 'working/specialists/tech_writer/ch3.md', mimeType: 'text/markdown', bytes: 800 },
      { id: 'f_spec_rel', area: 'working', filename: 'qa.md', path: 'specialists/qa/qa.md', mimeType: 'text/markdown', bytes: 400 },
    ]
    const sharedSpaces = {
      customerFiles: [
        { id: 'sf_cust', filename: '企业资质清单.csv', mimeType: 'text/csv', bytes: 512 },
        { id: 'sf_ar', filename: '.ar-index.json', mimeType: 'application/json', bytes: 100 },
      ],
      studioFiles: [
        { id: 'sf_studio', filename: '评分标准参考.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: 8192 },
      ],
    }
    const uploadingFiles = [
      { localId: 'u1', name: '拓扑图.png', bytes: 2200, status: 'uploading', area: 'inputs' },
      { localId: 'u_dup', name: '招标文件.pdf', bytes: 4096, status: 'done', area: 'inputs' },
      { localId: 'u2', name: '参数表.json', bytes: 600, status: 'done', area: 'shared_customer' },
    ]

    expect(isInternalAgentFile(files[4])).toBe(true)
    expect(isInternalAgentFile(files[5])).toBe(true)
    expect(isInternalAgentFile(files[6])).toBe(true)
    expect(isInternalAgentFile(files[3])).toBe(false)

    const sections = buildSpaceTreeSections({ files, sharedSpaces, uploadingFiles })
    expect(sections.project.label).toBe('项目空间')
    expect(sections.shared.label).toBe('共享空间')

    const folderMap = new Map<string, { label: string; files: Array<{ id: string }>; uploads: Array<{ name: string }> }>([
      ...sections.project.folders.map((f: { id: string; label: string; files: Array<{ id: string }>; uploads: Array<{ name: string }> }) => [f.id, f] as const),
      ...sections.shared.folders.map((f: { id: string; label: string; files: Array<{ id: string }>; uploads: Array<{ name: string }> }) => [f.id, f] as const),
    ])

    expect(folderMap.get('deliverables')?.label).toBe('交付成稿')
    expect(folderMap.get('deliverables')?.files.map((f) => f.id)).toEqual(['f_deliv'])

    expect(folderMap.get('inputs')?.label).toBe('上传资料')
    expect(folderMap.get('inputs')?.files.map((f) => f.id)).toEqual(['f_input'])
    // Deduplicates `status === 'done'` upload row once persisted in folder files
    expect(folderMap.get('inputs')?.uploads.map((u) => u.name)).toEqual(['拓扑图.png'])

    expect(folderMap.get('working')?.label).toBe('工作草稿')
    expect(folderMap.get('working')?.files.map((f) => f.id)).toEqual(['f_draft'])

    expect(folderMap.get('shared_customer')?.label).toBe('我的共享资料')
    expect(folderMap.get('shared_customer')?.files.map((f) => f.id)).toEqual(['sf_cust'])
    expect(folderMap.get('shared_customer')?.uploads.map((u) => u.name)).toEqual(['参数表.json'])

    expect(folderMap.get('shared_studio')?.label).toBe('工作室参考')
    expect(folderMap.get('shared_studio')?.files.map((f) => f.id)).toEqual(['sf_studio'])

    const catalog = buildFileCatalog(files, [], sharedSpaces)
    const catalogIds = catalog.visibleFiles.map((f: { id: string }) => f.id)
    expect(catalogIds).not.toContain('f_ar_note')
    expect(catalogIds).not.toContain('f_spec_tmp')
    expect(catalogIds).not.toContain('f_spec_rel')
    expect(catalogIds).not.toContain('f_voice')
    expect(catalogIds).not.toContain('sf_ar')
  })

  it('allows previewing .md/.docx/.pdf/images/.csv/.json in Canvas while rejecting .svg and audio', () => {
    const previewable = [
      { filename: '方案.md', mimeType: 'text/markdown' },
      { filename: 'notes.markdown', mimeType: '' },
      { filename: 'readme.txt', mimeType: 'text/plain' },
      { filename: '投标书.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      { filename: '标书.pdf', mimeType: 'application/pdf' },
      { filename: '架构图.png', mimeType: 'image/png' },
      { filename: '现场.jpg', mimeType: 'image/jpeg' },
      { filename: 'photo.jpeg', mimeType: '' },
      { filename: 'preview.webp', mimeType: 'image/webp' },
      { filename: 'anim.gif', mimeType: 'image/gif' },
      { filename: '报价表.csv', mimeType: 'text/csv' },
      { filename: 'config.json', mimeType: 'application/json' },
    ]
    for (const f of previewable) {
      expect(isCanvasPreviewableFile(f), `${f.filename} must be previewable`).toBe(true)
    }

    const rejected = [
      { filename: 'vector.svg', mimeType: 'image/svg+xml' },
      { filename: 'evil.svg', mimeType: '' },
      { filename: 'renamed.png', mimeType: 'image/svg+xml' },
      { filename: 'voice.webm', mimeType: 'audio/webm' },
      { filename: 'archive.zip', mimeType: 'application/zip' },
    ]
    for (const f of rejected) {
      expect(isCanvasPreviewableFile(f), `${f.filename} (${f.mimeType}) must NOT be previewable`).toBe(false)
    }

    expect(getFileKindBadge('架构图.png')).toEqual({ tag: 'IMG', tone: 'pass' })
    expect(getFileKindBadge('报价表.csv')).toEqual({ tag: 'TBL', tone: 'pass' })
    expect(getFileKindBadge('config.json')).toEqual({ tag: 'JSON', tone: 'amber' })

    const registered: Array<{ id: string; match: (f: unknown) => boolean }> = []
    registerDocumentViewers((v: { id: string; match: (f: unknown) => boolean }) => registered.push(v))
    expect(registered.map((v) => v.id)).toEqual([
      'tiptap-markdown',
      'docx-preview',
      'pdfjs-preview',
      'image-preview',
      'text-data-preview',
    ])
  })

  it('mounts imagePreviewViewer with Blob URL cleanup and rejects .svg', async () => {
    const restoreDom = installMiniDom()
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-image-1')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      expect(isSupportedImageFile({ filename: 'pic.png', mimeType: 'image/png' })).toBe(true)
      expect(isSupportedImageFile({ filename: 'pic.svg', mimeType: 'image/svg+xml' })).toBe(false)

      const container = document.createElement('div') as unknown as MiniElement
      const toolbarActionsEl = document.createElement('div') as unknown as MiniElement
      const handle = await imagePreviewViewer.mount(container, {
        file: { id: 'img_1', filename: '网络拓扑.png', mimeType: 'image/png', bytes: 2048 },
        toolbarActionsEl,
        fetchFileBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
        getDownloadUrl: () => '/api/container/v1/projects/p1/files/img_1/download',
      })

      expect(createSpy).toHaveBeenCalledTimes(1)
      const img = container.querySelector('img')
      expect(img?.src).toBe('blob:mock-image-1')
      expect(toolbarActionsEl.textContent).toContain('适应窗口')
      expect(toolbarActionsEl.textContent).toContain('下载原文件')

      handle.destroy()
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-image-1')
    } finally {
      restoreDom()
    }
  })

  it('parses CSV/JSON cleanly in textDataPreviewViewer', async () => {
    const restoreDom = installMiniDom()
    try {
      expect(parseCsvRows('\uFEFF名称,报价,备注\r\n"节点,A","含""引号""值",正常\n节点B,200,完成\n')).toEqual([
        ['名称', '报价', '备注'],
        ['节点,A', '含"引号"值', '正常'],
        ['节点B', '200', '完成'],
      ])

      const csvContainer = document.createElement('div') as unknown as MiniElement
      const csvActions = document.createElement('div') as unknown as MiniElement
      await textDataPreviewViewer.mount(csvContainer, {
        file: { id: 'csv_1', filename: '清单.csv', mimeType: 'text/csv', bytes: 128 },
        toolbarActionsEl: csvActions,
        fetchFileText: async () => '项目,预算\n智慧园区,100万',
        getDownloadUrl: () => '/dl/csv_1',
      })
      expect(csvContainer.querySelectorAll('th').map((el) => el.textContent)).toEqual(['项目', '预算'])
      expect(csvContainer.querySelectorAll('td').map((el) => el.textContent)).toEqual(['智慧园区', '100万'])

      const jsonContainer = document.createElement('div') as unknown as MiniElement
      await textDataPreviewViewer.mount(jsonContainer, {
        file: { id: 'json_1', filename: 'config.json', mimeType: 'application/json', bytes: 64 },
        toolbarActionsEl: document.createElement('div'),
        fetchFileText: async () => '{"sla":99.95,"mode":"direct"}',
        getDownloadUrl: () => '/dl/json_1',
      })
      expect(jsonContainer.querySelector('.data-json-pre')?.textContent).toContain('"sla": 99.95')
    } finally {
      restoreDom()
    }
  })

  it('keeps normalizeMarkdownForDiff ## heading contract intact, cleans paired diff lines & resolved annotation pins, and enforces 0 forbidden terms & direct UI mode', async () => {
    const raw = '## 1\\. 总览\n1\\. 第一项\n2\\. 第二项\n金额 100\\.50'
    expect(normalizeMarkdownForDiff(raw)).toBe('## 1. 总览\n1. 第一项\n2. 第二项\n金额 100\\.50')

    const docViewerSrc = await readFile(
      path.join(WEB_DIR, 'modules', 'viewers', 'doc-canvas-viewer.js'),
      'utf8',
    )
    // Stage 3 Polish: paired +/- diff lines strip heading/bullet/bold/code syntax noise cleanly
    expect(docViewerSrc).toContain('stripDiffBoilerplateComments')
    expect(docViewerSrc).toContain('cover:start|cover:end|pagebreak')
    expect(docViewerSrc).toContain('cleanDiffRaw')
    expect(docViewerSrc).toContain(".replace(/^\\s*[-*]\\s+/, '')")
    expect(docViewerSrc).toContain(".replace(/`([^`\\n]+)`/g, '$1')")
    // Resolved inline annotation pins display '✓ 已解决' instead of stale action verbs
    expect(docViewerSrc).toContain("status === 'resolved'")
    expect(docViewerSrc).toContain("'✓ 已解决'")

    const appJs = await readFile(path.join(WEB_DIR, 'app.js'), 'utf8')
    expect(appJs).toContain("workflowMode: 'direct'")
    expect(appJs).not.toContain("workflowMode: 'consult'")

    // Verify all web modules remain free of forbidden internal control-plane terms
    const forbidden = ['应用项目', '中控台', '应用存储资源', '可选执行沙箱', '执行沙箱', '沙箱', '本单文件']
    const walk = async (dir: string): Promise<string[]> => {
      const out: string[] = []
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name === 'vendor' || e.name === 'assets') continue
          out.push(...(await walk(full)))
        } else if (/\.(html|js|mjs|css|ts)$/i.test(e.name)) {
          out.push(full)
        }
      }
      return out
    }
    for (const filePath of await walk(WEB_DIR)) {
      const src = await readFile(filePath, 'utf8')
      for (const term of forbidden) {
        expect(src, `${path.relative(WEB_DIR, filePath)} must not contain "${term}"`).not.toContain(term)
      }
    }
  })

  it('mounts #export-guard-dialog via showPreExportGuardDialog, invokes onConfirm on confirm, and cleans up DOM', () => {
    const restoreDom = installMiniDom()
    try {
      let confirmed = 0
      const dialog = showPreExportGuardDialog({
        placeholderCount: 4,
        filename: '智慧园区运维技术标.md',
        onConfirm: () => {
          confirmed += 1
        },
      })
      expect(dialog).toBeTruthy()
      expect(document.getElementById('export-guard-dialog')).toBeTruthy()
      const btns = (dialog as unknown as MiniElement).querySelectorAll('button')
      expect(btns.map((b) => b.textContent)).toEqual(['留在画布完善', '继续导出 Word'])

      // Clicking "留在画布完善" dismisses without confirming
      btns[0]!.click()
      expect(confirmed).toBe(0)
      expect(document.getElementById('export-guard-dialog')).toBeNull()

      // Re-open and click "继续导出 Word" -> invokes onConfirm and cleans up DOM
      const dialog2 = showPreExportGuardDialog({
        placeholderCount: 4,
        filename: '智慧园区运维技术标.md',
        onConfirm: () => {
          confirmed += 1
        },
      })
      const btns2 = (dialog2 as unknown as MiniElement).querySelectorAll('button')
      btns2[1]!.click()
      expect(confirmed).toBe(1)
      expect(document.getElementById('export-guard-dialog')).toBeNull()
    } finally {
      restoreDom()
    }
  })

  it('opens full-width Canvas with zero docked Space sidebar and triggers Slide-Over Space Drawer on demand', async () => {
    const restoreDom = installMiniDom()
    try {
      const appEl = new MiniElement('div')
      const splitEl = new MiniElement('div')
      const resizerEl = new MiniElement('div')
      const paneEl = new MiniElement('aside')
      const openedTabs: string[] = []

      const ctrl = createWorkspaceCanvasController({
        appEl,
        splitEl,
        resizerEl,
        paneEl,
        onOpenSpaceDrawer: (tab: string) => openedTabs.push(tab),
      })

      expect(
        countVisibleProjectFiles([
          { id: 'f1', filename: '方案.md', mimeType: 'text/markdown' },
          { id: 'f_voice', filename: 'v.webm', mimeType: 'audio/webm' },
          { id: 'f_ar', filename: '.ar-notes.md', path: '.ar-notes.md', mimeType: 'text/markdown' },
        ]),
      ).toBe(1)

      // 0 visible files -> badge hidden (no "(0)" noise)
      ctrl.setProjectContext({
        project: { id: 'prj_1', title: 'Test' },
        files: [],
        events: [],
      })
      await ctrl.openFile({
        id: 'f_ext',
        filename: 'brief.zip',
        mimeType: 'application/zip',
        bytes: 512,
        area: 'inputs',
      })

      // Zero docked sidebar in workspace shell -> 100% full-width Document Canvas
      expect(paneEl.querySelector('#canvas-space-explorer')).toBeNull()
      expect(paneEl.querySelector('.canvas-space-sidebar')).toBeNull()
      expect(paneEl.querySelector('.canvas-body-host')).toBeTruthy()

      const spaceBtn = paneEl.querySelector('#btn-canvas-space-tree')
      expect(spaceBtn).toBeTruthy()
      expect(spaceBtn?.textContent).toContain('文件空间')
      const countBadge = spaceBtn?.querySelector('.canvas-space-count')
      expect(countBadge?.classList.contains('hidden')).toBe(true)
      expect(countBadge?.textContent).toBe('')

      // Adding project files updates badge count cleanly without "(0)"
      ctrl.setProjectContext({
        project: { id: 'prj_1', title: 'Test' },
        files: [
          { id: 'f_ext', filename: 'brief.zip', mimeType: 'application/zip', bytes: 512, area: 'inputs' },
          { id: 'f_pdf', filename: '招标书.pdf', mimeType: 'application/pdf', bytes: 2048, area: 'inputs' },
        ],
        events: [],
      })
      expect(countBadge?.classList.contains('hidden')).toBe(false)
      expect(countBadge?.textContent).toBe('2')

      // Clicking Canvas header `项目空间` opens the Slide-Over Space Drawer on demand
      spaceBtn?.click()
      expect(openedTabs).toEqual(['project'])

      // Syncing drawer open state toggles aria-expanded & active pill state
      ctrl.setSpaceDrawerOpen(true)
      expect(spaceBtn?.classList.contains('is-active')).toBe(true)
      expect(spaceBtn?.getAttribute('aria-expanded')).toBe('true')
      ctrl.setSpaceDrawerOpen(false)
      expect(spaceBtn?.classList.contains('is-active')).toBe(false)
      expect(spaceBtn?.getAttribute('aria-expanded')).toBe('false')
    } finally {
      restoreDom()
    }
  })

  it('handles page-wide drag-and-drop with flicker-free drag-depth, closed-drawer project upload, and open shared-tab routing', () => {
    const restoreDom = installMiniDom()
    try {
      const target = new MiniElement('div')
      const overlayEl = new MiniElement('div')
      overlayEl.classList.add('hidden')
      const titleEl = new MiniElement('div')
      const subEl = new MiniElement('div')

      const projectDrops: Array<Array<{ name: string }>> = []
      const sharedDrops: Array<Array<{ name: string }>> = []
      let sharedTabActive = false

      const dropCtrl = attachGlobalSpaceDropController({
        target,
        overlayEl,
        titleEl,
        subEl,
        isEnabled: () => true,
        resolveDropScope: () => (sharedTabActive ? 'shared_customer' : 'project'),
        onDropProjectFiles: (files: Array<{ name: string }>) => projectDrops.push(files),
        onDropSharedFiles: (files: Array<{ name: string }>) => sharedDrops.push(files),
      })

      // Non-file text drag is completely ignored
      target.dispatchEvent('dragenter', { dataTransfer: { types: ['text/plain'], files: [] } })
      expect(overlayEl.classList.contains('hidden')).toBe(true)
      expect(dropCtrl.getDragDepth()).toBe(0)

      // Nested child dragenter/dragleave does NOT flicker overlay off until depth reaches 0
      const fileDt = { types: ['Files'], files: [{ name: '需求清单.pdf' }], dropEffect: '' }
      target.dispatchEvent('dragenter', { dataTransfer: fileDt })
      expect(overlayEl.classList.contains('hidden')).toBe(false)
      expect(titleEl.textContent).toContain('松开即可放入「项目空间」')
      expect(titleEl.textContent).toContain('协作团队将自动查阅')

      target.dispatchEvent('dragenter', { dataTransfer: fileDt })
      expect(dropCtrl.getDragDepth()).toBe(2)
      target.dispatchEvent('dragleave', { dataTransfer: fileDt })
      expect(dropCtrl.getDragDepth()).toBe(1)
      expect(overlayEl.classList.contains('hidden')).toBe(false)

      // Drop with Space Drawer closed -> uploads to 项目空间, hides overlay, resets depth
      target.dispatchEvent('drop', { dataTransfer: fileDt })
      expect(overlayEl.classList.contains('hidden')).toBe(true)
      expect(dropCtrl.getDragDepth()).toBe(0)
      expect(projectDrops).toHaveLength(1)
      expect(projectDrops[0]![0]!.name).toBe('需求清单.pdf')
      expect(sharedDrops).toHaveLength(0)

      // When Space Drawer is open on 共享空间 tab -> routes cleanly to 共享空间
      sharedTabActive = true
      const sharedDt = { types: ['Files'], files: [{ name: '企业资质.pdf' }], dropEffect: '' }
      target.dispatchEvent('dragenter', { dataTransfer: sharedDt })
      expect(overlayEl.classList.contains('hidden')).toBe(false)
      expect(overlayEl.dataset.dropScope).toBe('shared_customer')
      expect(titleEl.textContent).toContain('松开即可放入「共享空间」')

      target.dispatchEvent('drop', { dataTransfer: sharedDt })
      expect(overlayEl.classList.contains('hidden')).toBe(true)
      expect(sharedDrops).toHaveLength(1)
      expect(sharedDrops[0]![0]!.name).toBe('企业资质.pdf')

      dropCtrl.destroy()
    } finally {
      restoreDom()
    }
  })

  it('renders unified AgentTeam-style File Space Tree in drawer with zero shared-space tab split, collapsible folders, hover overflow download, 1-click preview & pagination', () => {
    const restoreDom = installMiniDom()
    try {
      const tabsEl = new MiniElement('div')
      const bodyEl = new MiniElement('div')
      const previewed: string[] = []

      // Empty project: legacy shared-space tabs hidden, zero "(0)" noise
      renderStudioProgressDrawer(bodyEl, {
        tabsEl,
        project: { id: 'prj_empty', title: '空白项目', status: 'in_progress', workflowMode: 'direct' },
        definition: { stages: [] },
        files: [],
        sharedSpaces: { studioFiles: [], customerFiles: [] },
      })
      expect(tabsEl.classList.contains('hidden')).toBe(true)
      expect(tabsEl.querySelectorAll('.space-tab-count')).toHaveLength(0)
      expect(tabsEl.textContent).not.toContain('(0)')

      // Populated project + shared files: unified root folders (project + 通用资料与模板), ZERO always-on download buttons!
      renderStudioProgressDrawer(bodyEl, {
        tabsEl,
        activeFileId: 'f_deliv',
        project: { id: 'prj_1', title: '南网寻源方案', status: 'in_progress', workflowMode: 'direct' },
        definition: { stages: [] },
        files: [
          { id: 'f_deliv', area: 'deliverables', path: 'v1.0/技术方案.md', filename: '技术方案.md', version: 'v1.0', mimeType: 'text/markdown', bytes: 4096 },
          { id: 'f_input', area: 'inputs', path: '招标文件.pdf', filename: '招标文件.pdf', mimeType: 'application/pdf', bytes: 8192 },
          { id: 'f_ar', area: 'working', path: '.ar-hidden.md', filename: '.ar-hidden.md', mimeType: 'text/markdown', bytes: 100 },
        ],
        sharedSpaces: {
          customerFiles: [{ id: 'sf_1', path: '资质清单.csv', filename: '资质清单.csv', mimeType: 'text/csv', sizeBytes: 512 }],
          studioFiles: [],
        },
        onOpenFileInCanvas: (f: { id: string }) => previewed.push(f.id),
      })

      const rootNames = bodyEl.querySelectorAll('.fst-root-name').map((n) => n.textContent)
      expect(rootNames).toEqual(['南网寻源方案', '通用资料与模板'])

      // `交付成稿` is auto-expanded when it is the single top-level folder; expand nested `v1.0` folder
      const folderRows = bodyEl.querySelectorAll('.fst-folder-row')
      expect(folderRows.map((f) => f.querySelector('.fst-folder-name')?.textContent)).toContain('交付成稿')
      const nestedV1 = folderRows.find((f) => f.querySelector('.fst-folder-name')?.textContent === 'v1.0')
      expect(nestedV1).toBeTruthy()
      nestedV1!.click()

      const rows = bodyEl.querySelectorAll('.fst-file-row')
      expect(rows).toHaveLength(2)
      expect(rows.some((r) => r.dataset.fileId === 'f_deliv' && r.classList.contains('is-active'))).toBe(true)

      // Download links live strictly inside hidden hover `⋯` overflow menus (ZERO permanent always-on download buttons!)
      const overflowMenus = bodyEl.querySelectorAll('.fst-overflow-menu')
      expect(overflowMenus).toHaveLength(2)
      expect(overflowMenus.every((m) => m.classList.contains('hidden'))).toBe(true)
      const downloads = overflowMenus.flatMap((m) => m.querySelectorAll('.is-download'))
      expect(downloads).toHaveLength(2)

      // 1-click preview loads file into Canvas
      const inputRow = rows.find((r) => r.dataset.fileId === 'f_input')!
      inputRow.querySelector('.fst-file-main')?.click()
      expect(previewed).toEqual(['f_input'])

      // Paginated large project (>100 root files): caps rendered DOM rows at 60 + "展开其余"
      const manyFiles = Array.from({ length: 150 }, (_, idx) => ({
        id: `f_bulk_${idx + 1}`,
        area: 'inputs',
        path: `资料-${String(idx + 1).padStart(3, '0')}.pdf`,
        filename: `资料-${String(idx + 1).padStart(3, '0')}.pdf`,
        mimeType: 'application/pdf',
        bytes: 4096,
      }))
      renderStudioProgressDrawer(bodyEl, {
        tabsEl,
        project: { id: 'prj_bulk_150', title: '150份大工程', status: 'in_progress', workflowMode: 'direct' },
        definition: { stages: [] },
        files: manyFiles,
        sharedSpaces: { studioFiles: [], customerFiles: [] },
        maxProjectStorageBytes: 20 * 1024 * 1024 * 1024,
      })
      expect(bodyEl.querySelectorAll('.fst-file-row')).toHaveLength(60)
      const loadMore1 = bodyEl.querySelector('.fst-load-more')
      expect(loadMore1?.textContent).toContain('展开其余')
      expect(loadMore1?.textContent).toContain('90')
      expect(bodyEl.querySelector('.space-storage-usage')?.textContent).toContain('20 GB')

      loadMore1?.click()
      expect(bodyEl.querySelectorAll('.fst-file-row')).toHaveLength(120)
      const loadMore2 = bodyEl.querySelector('.fst-load-more')
      expect(loadMore2?.textContent).toContain('30')

      loadMore2?.click()
      expect(bodyEl.querySelectorAll('.fst-file-row')).toHaveLength(150)
      expect(bodyEl.querySelector('.fst-load-more')).toBeNull()
    } finally {
      restoreDom()
    }
  })
})
