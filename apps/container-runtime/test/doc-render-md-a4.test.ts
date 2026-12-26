import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'

import { CONTENT_WIDTH_TWIPS, markdownToDocxBuffer } from '../server/docx-export.ts'
import {
  computeTableColumnPercents,
  mountRigidA4Viewer,
  paginateMarkdownByDomMeasurement,
  paginateMarkdownToA4Pages,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/a4-paper-viewer.js'
import {
  parseMarkdownBlocks,
  renderUniversalMarkdown,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/readme-briefing.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderEditorialMarkdown } from '../web/features/v5-stream/s2d-stream.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderSafeMarkdownBlocks } from '../web/kit/master-doc-renderer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderFormattedText } from '../web/views/workroom-view.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Layout-Aware Pure-Node DOM Harness (supports dynamic DOM-measured pagination & DOCX sizing) ----

class LayoutTextNode {
  nodeType = 3
  textContent: string
  parentNode: LayoutElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class LayoutClassList {
  private set = new Set<string>()
  sync(str: string) {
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

class LayoutFragment {
  nodeType = 11
  childNodes: Array<LayoutElement | LayoutTextNode> = []
  appendChild<T extends LayoutElement | LayoutTextNode>(node: T): T {
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<LayoutElement | LayoutTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new LayoutTextNode(n) : n)
  }
}

class LayoutElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  clientWidth = 680
  offsetWidth = 680
  clientHeight = 0
  private _forcedScrollHeight: number | null = null
  private _forcedScrollWidth: number | null = null
  private _forcedOffsetHeight: number | null = null
  private _layoutEnabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<LayoutElement | LayoutTextNode> = []
  parentNode: LayoutElement | null = null
  classList = new LayoutClassList()
  ownerDocument: unknown = null
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string, layoutEnabled = false, ownerDocument: unknown = null) {
    this.tagName = tagName.toUpperCase()
    this._layoutEnabled = layoutEnabled
    this.ownerDocument = ownerDocument
  }

  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.sync(val)
  }
  get textContent(): string {
    return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }

  setForcedDimensions(dims: { scrollHeight?: number; scrollWidth?: number; offsetHeight?: number; clientHeight?: number }) {
    if (dims.scrollHeight !== undefined) this._forcedScrollHeight = dims.scrollHeight
    if (dims.scrollWidth !== undefined) this._forcedScrollWidth = dims.scrollWidth
    if (dims.offsetHeight !== undefined) this._forcedOffsetHeight = dims.offsetHeight
    if (dims.clientHeight !== undefined) this.clientHeight = dims.clientHeight
  }

  private computeSimulatedHeight(): number {
    if (!this._layoutEnabled) return 0
    if (this.tagName === 'TR') {
      const len = this.textContent.length
      return Math.max(38, Math.ceil(len / 34) * 20 + 18)
    }
    if (this.tagName === 'THEAD' || this.tagName === 'TBODY') {
      return this.childNodes.reduce((s, c) => s + (c instanceof LayoutElement ? c.scrollHeight : 0), 0)
    }
    if (this.tagName === 'TABLE') {
      return 28 + this.childNodes.reduce((s, c) => s + (c instanceof LayoutElement ? c.scrollHeight : 0), 0)
    }
    if (this.tagName === 'LI') {
      const lines = Math.max(1, Math.ceil(this.textContent.length / 40))
      return lines * 26 + 6
    }
    if (this.tagName === 'UL' || this.tagName === 'OL') {
      return 14 + this.childNodes.reduce((s, c) => s + (c instanceof LayoutElement ? c.scrollHeight : 0), 0)
    }
    if (this.tagName === 'PRE') {
      const lineCount = Math.max(1, this.textContent.split('\n').length)
      return lineCount * 20 + 36
    }
    if (this.tagName === 'H1') return 58
    if (this.tagName === 'H2') return 56
    if (this.tagName === 'H3' || this.tagName === 'H4') return 44
    if (this.tagName === 'HR') return 32
    if (this.tagName === 'P') {
      const lines = Math.max(1, Math.ceil(this.textContent.length / 42))
      return lines * 26 + 14
    }
    if (this.classList.contains('v5-a4-running-head')) return 44
    if (this.classList.contains('v5-a4-running-foot')) return 40
    if (this.classList.contains('v5-a4-callout')) {
      const lines = Math.max(1, Math.ceil(this.textContent.length / 38))
      return lines * 24 + 34
    }
    if (this.childNodes.length === 0) return 0
    return this.childNodes.reduce((s, c) => s + (c instanceof LayoutElement ? c.scrollHeight : 0), 0)
  }

  get scrollHeight(): number {
    if (this._forcedScrollHeight !== null) return this._forcedScrollHeight
    return this.computeSimulatedHeight()
  }
  get offsetHeight(): number {
    if (this._forcedOffsetHeight !== null) return this._forcedOffsetHeight
    return this.computeSimulatedHeight()
  }
  get scrollWidth(): number {
    if (this._forcedScrollWidth !== null) return this._forcedScrollWidth
    return this.offsetWidth
  }

  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name === 'class') this.classList.sync(String(val))
    if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = String(val)
    }
  }
  getAttribute(name: string) {
    if (name === 'class') return this.className
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends LayoutElement | LayoutTextNode | LayoutFragment>(node: T): T {
    if (node instanceof LayoutFragment) {
      for (const ch of node.childNodes) this.appendChild(ch)
      node.childNodes = []
      return node
    }
    if (node instanceof LayoutElement || node instanceof LayoutTextNode) {
      node.parentNode = this
    }
    this.childNodes.push(node as LayoutElement | LayoutTextNode)
    return node
  }
  append(...nodes: Array<LayoutElement | LayoutTextNode | LayoutFragment | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new LayoutTextNode(n) : n)
  }
  removeChild(node: LayoutElement | LayoutTextNode) {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    node.parentNode = null
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }
  replaceChildren(...nodes: Array<LayoutElement | LayoutTextNode | LayoutFragment | string>) {
    for (const ch of this.childNodes) ch.parentNode = null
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
  click() {
    for (const fn of [...(this.listeners.get('click') ?? [])]) fn({ target: this, preventDefault() {}, stopPropagation() {} })
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, width: this.clientWidth, height: 600 }
  }
  private matchesCompound(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) if (!this.classList.contains(m[1]!)) return false
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const attrName = m[1] || ''
      const attrVal = m[2]
      const val = attrName.startsWith('data-')
        ? this.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())]
        : this.attributes.get(attrName)
      if (val === undefined || (attrVal !== undefined && val !== attrVal)) return false
    }
    return true
  }
  private matchesSimple(sel: string): boolean {
    const tokens = sel.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || !this.matchesCompound(tokens[tokens.length - 1]!)) return false
    let cur: LayoutElement | null = this.parentNode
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
  querySelectorAll(selector: string): LayoutElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const out: LayoutElement[] = []
    const walk = (node: LayoutElement) => {
      for (const ch of node.childNodes) {
        if (ch instanceof LayoutElement) {
          if (parts.some((p) => ch.matchesSimple(p))) out.push(ch)
          walk(ch)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): LayoutElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function installDomEnv({ layoutEnabled = false, windowWidth = 1440 } = {}) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRO = globalThis.ResizeObserver
  const docObj: Record<string, unknown> = {}
  const body = new LayoutElement('body', layoutEnabled, docObj)
  Object.assign(docObj, {
    body,
    createElement: (tag: string) => new LayoutElement(tag, layoutEnabled, docObj),
    createElementNS: (_ns: string, tag: string) => new LayoutElement(tag, layoutEnabled, docObj),
    createTextNode: (txt: string) => new LayoutTextNode(txt),
    createDocumentFragment: () => new LayoutFragment(),
    addEventListener() {},
    removeEventListener() {},
  })
  const winObj = {
    innerWidth: windowWidth,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
  }
  ;(globalThis as unknown as { document: unknown }).document = docObj
  ;(globalThis as unknown as { window: unknown }).window = winObj
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  return {
    doc: docObj,
    body,
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevRO
    },
  }
}

const GFM_SINGLE_HYPHEN_REPORT = [
  '# 验收齐套与网安合规综合诊断报告',
  '',
  '| 序号 | 检查维度 | 状态 | 风险说明 |',
  '| :-: | :--- | :-: | -: |',
  '| 1 | 源码扫描与等保复核 | 缺口 | 缺失渗透报告\\|等保测评 |',
  '| 2 | 数据分类分级 | 通过 | 已完成备案 |',
  '',
  '指标项 | 目标值 | 实测值',
  ':- | :-: | -:',
  '可用性 SLA | 99.95% | 99.99%',
  '',
  '原始 XSS 测试：<script>alert(1)</script> [坏链](javascript:alert(1)) <img src=x onerror=alert(1)>',
].join('\n')

describe('MD-GFM-02, MD-A4-03, DOCX-CLIP-01 Fallback & Canvas CSS Calibration (marked GFM Engine)', () => {
  it('1. MD-GFM-02: parses valid GFM single-hyphen `:-:` & outer-pipe-optional tables across ALL 5 Markdown renderers/exporters with zero XSS', async () => {
    const env = installDomEnv({ layoutEnabled: false })
    try {
      // 1a. readme-briefing.js (parseMarkdownBlocks + renderUniversalMarkdown)
      const blocks = parseMarkdownBlocks(GFM_SINGLE_HYPHEN_REPORT)
      const tableBlocks = blocks.filter((b: { type: string }) => b.type === 'table')
      expect(tableBlocks).toHaveLength(2)
      expect(tableBlocks[0].aligns).toEqual(['center', 'left', 'center', 'right'])
      expect(tableBlocks[0].rows[0][3]).toBe('缺失渗透报告|等保测评')
      expect(tableBlocks[1].aligns).toEqual(['left', 'center', 'right'])

      const readmeHost = new LayoutElement('div', false, env.doc)
      renderUniversalMarkdown(readmeHost, GFM_SINGLE_HYPHEN_REPORT)
      expect(readmeHost.querySelectorAll('table')).toHaveLength(2)
      expect(readmeHost.querySelectorAll('script')).toHaveLength(0)
      expect(readmeHost.querySelectorAll('img')).toHaveLength(0)
      expect(readmeHost.querySelectorAll('a')).toHaveLength(0)
      expect(readmeHost.textContent).not.toContain('| :-: |')

      // 1b. s2d-stream.js (renderEditorialMarkdown)
      const streamHost = new LayoutElement('div', false, env.doc)
      renderEditorialMarkdown(streamHost, GFM_SINGLE_HYPHEN_REPORT, env.doc)
      expect(streamHost.querySelectorAll('table.v5-open-table')).toHaveLength(2)
      expect(streamHost.querySelectorAll('script')).toHaveLength(0)
      expect(streamHost.querySelectorAll('img')).toHaveLength(0)
      expect(streamHost.textContent).not.toContain('| :-: |')

      // 1c. master-doc-renderer.js (renderSafeMarkdownBlocks)
      const masterHost = new LayoutElement('div', false, env.doc)
      renderSafeMarkdownBlocks(masterHost, GFM_SINGLE_HYPHEN_REPORT)
      expect(masterHost.querySelectorAll('table.master-doc-table')).toHaveLength(2)
      expect(masterHost.querySelectorAll('script')).toHaveLength(0)
      expect(masterHost.querySelectorAll('img')).toHaveLength(0)

      // 1d. workroom-view.js (renderFormattedText)
      const workroomHost = new LayoutElement('div', false, env.doc)
      renderFormattedText(workroomHost, GFM_SINGLE_HYPHEN_REPORT)
      expect(workroomHost.querySelectorAll('table.msg-md-table')).toHaveLength(2)
      expect(workroomHost.querySelectorAll('th.is-align-center').length).toBeGreaterThanOrEqual(2)
      expect(workroomHost.querySelectorAll('script')).toHaveLength(0)
      expect(workroomHost.querySelectorAll('img')).toHaveLength(0)

      // 1e. server/docx-export.ts (markdownToDocxBuffer -> real OOXML tables with 9026 twips!)
      const docxBuf = await markdownToDocxBuffer({
        markdown: GFM_SINGLE_HYPHEN_REPORT,
        title: '验收齐套诊断报告',
      })
      const zip = await JSZip.loadAsync(docxBuf)
      const docXml = (await zip.file('word/document.xml')?.async('string')) || ''
      const xmlTables = docXml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? []
      expect(xmlTables).toHaveLength(2)
      expect(docXml).not.toContain('| :-: |')
      for (const tbl of xmlTables) {
        const gridSum = [...tbl.matchAll(/<w:gridCol w:w="(\d+)"/g)].reduce((s, m) => s + Number(m[1]), 0)
        expect(gridSum).toBe(CONTENT_WIDTH_TWIPS)
      }
    } finally {
      env.restore()
    }
  })

  it('2. MD-A4-03: computes proportional table column widths summing to 100% with narrow meta columns & wide prose columns', () => {
    const headers = ['序号', '检查项', '合规状态', '问题描述与风险诊断', '整改措施建议', '责任主体', '时限']
    const rows = [
      [
        '1',
        '等保三级定级备案',
        '缺口',
        '生产系统尚未完成最新一轮等保三级测评与公安备案更新，存在合规验收阻断风险，需在初验前补齐全部测评报告。',
        '组织具备资质的测评机构开展渗透测试、漏洞整改复测及备案材料归档，形成签字盖章版完整闭环台账。',
        '网安合规组',
        'T+10日',
      ],
    ]
    const pcts = computeTableColumnPercents(headers, rows)
    expect(pcts).toHaveLength(7)
    const sum = pcts.reduce((a: number, b: number) => a + b, 0)
    expect(Math.abs(sum - 100)).toBeLessThan(0.05)
    // Narrow columns (`序号`, `合规状态`, `时限`) stay compact; wide prose columns get generous width
    expect(pcts[0]).toBeLessThanOrEqual(11)
    expect(pcts[2]).toBeLessThanOrEqual(12)
    expect(pcts[3]).toBeGreaterThanOrEqual(20)
    expect(pcts[4]).toBeGreaterThanOrEqual(20)
    expect(computeTableColumnPercents(['单列'], [['值']])).toEqual([100])
    expect(computeTableColumnPercents([], [])).toEqual([])
  })

  it('3. MD-A4-03: synchronous fallback paginator splits tall tables (with isContinuation), long wrapped lists (preserving start), long code blocks & prevents orphan headings', () => {
    // 3a. Tall 24-row compliance table -> splits across multiple pages with cloned headers & isContinuation
    const tableRows = Array.from({ length: 24 }, (_, idx) =>
      `| ${idx + 1} | 第 ${idx + 1} 项安全基线检查 | 缺口 | 生产环境核心中间件未启用双向 TLS 与审计日志集中归集，需在初验前完成基线加固与复测验证。 |`,
    )
    const bigTableMd = [
      '# 合规整改台账',
      '',
      '| 序号 | 检查项 | 状态 | 问题描述与整改要求 |',
      '| :-: | :--- | :-: | :--- |',
      ...tableRows,
    ].join('\n')
    const tablePages = paginateMarkdownToA4Pages(bigTableMd)
    expect(tablePages.length).toBeGreaterThanOrEqual(3)
    const tableSlices = tablePages.flatMap((p: { blocks: Array<{ type: string; rows?: unknown[][]; isContinuation?: boolean; headers?: string[] }> }) =>
      p.blocks.filter((b) => b.type === 'table'),
    )
    expect(tableSlices.length).toBeGreaterThanOrEqual(3)
    expect(tableSlices[0].isContinuation).toBe(false)
    expect(tableSlices[1].isContinuation).toBe(true)
    expect(tableSlices[1].headers).toEqual(['序号', '检查项', '状态', '问题描述与整改要求'])
    const totalRowsPreserved = tableSlices.reduce((s: number, t: { rows?: unknown[][] }) => s + (t.rows?.length || 0), 0)
    expect(totalRowsPreserved).toBe(24)

    // 3b. Long wrapped ordered list (16 multi-line items) -> splits & preserves `start` offset
    const longListMd = [
      '## 整改清单',
      '',
      ...Array.from({ length: 16 }, (_, idx) =>
        `${idx + 1}. ${'本项目需严格按照南网供应链寻源系统验收齐套规范完成全量接口联调、安全基线扫描、等保三级复核及归档移交说明材料整理。'.repeat(2)}`,
      ),
    ].join('\n')
    const listPages = paginateMarkdownToA4Pages(longListMd)
    expect(listPages.length).toBeGreaterThanOrEqual(2)
    const listSlices = listPages.flatMap((p: { blocks: Array<{ type: string; ordered?: boolean; start?: number; items?: string[] }> }) =>
      p.blocks.filter((b) => b.type === 'list'),
    )
    expect(listSlices.length).toBeGreaterThanOrEqual(2)
    expect(listSlices[0].ordered).toBe(true)
    expect(listSlices[1].start).toBe((listSlices[0].items?.length || 0) + 1)
    expect(listSlices.reduce((s: number, l: { items?: string[] }) => s + (l.items?.length || 0), 0)).toBe(16)

    // 3c. Long code block (65 lines) -> splits cleanly across pages
    const bigCodeMd = ['```sql', ...Array.from({ length: 65 }, (_, i) => `SELECT col_${i + 1} FROM compliance_ledger WHERE id = ${i + 1};`), '```'].join('\n')
    const codePages = paginateMarkdownToA4Pages(bigCodeMd)
    expect(codePages.length).toBeGreaterThanOrEqual(2)
    const codeSlices = codePages.flatMap((p: { blocks: Array<{ type: string; lines?: string[]; isContinuation?: boolean }> }) =>
      p.blocks.filter((b) => b.type === 'code'),
    )
    expect(codeSlices[0].isContinuation).toBe(false)
    expect(codeSlices[1].isContinuation).toBe(true)
    expect(codeSlices.reduce((s: number, c: { lines?: string[] }) => s + (c.lines?.length || 0), 0)).toBe(65)

    // 3d. Orphan heading keep-with-next: 9 paragraphs (~810px) leave ~54px (enough for heading alone if unguarded,
    // not enough for heading + first paragraph), so heading MUST move to page 2 with its first paragraph!
    const orphanMd = [
      ...Array.from({ length: 9 }, (_, i) => `第 ${i + 1} 段正文内容：${'系统架构与合规核验说明文字填充段落用于占满第一页可用高度空间。'.repeat(3)}`),
      '## 2.5 绝不能孤立在页底的章节标题',
      '紧随章节标题的第一段关键说明正文必须与标题保持在同一页中，并确保段落内容充足以验证分页不孤立。',
    ].join('\n\n')
    const orphanPages = paginateMarkdownToA4Pages(orphanMd)
    expect(orphanPages.length).toBeGreaterThanOrEqual(2)
    const pageWithHeading = orphanPages.find((p: { blocks: Array<{ type: string; text?: string }> }) =>
      p.blocks.some((b) => b.type === 'heading' && b.text?.includes('绝不能孤立在页底')),
    )
    expect(pageWithHeading).toBeTruthy()
    const lastBlockOnPrevPage = orphanPages[pageWithHeading.pageNumber - 2]?.blocks.at(-1)
    expect(lastBlockOnPrevPage?.type).not.toBe('heading')
    const headingIdx = pageWithHeading.blocks.findIndex((b: { type: string }) => b.type === 'heading')
    expect(pageWithHeading.blocks[headingIdx + 1]?.type).toBe('paragraph')
  })

  it('4. MD-A4-03: real offscreen DOM-measured pagination splits tables with cloned `<thead>` + `（续表）`, splits lists/code, keeps headings with next, and cleans up mirror', () => {
    const env = installDomEnv({ layoutEnabled: true })
    try {
      const md = [
        '# 综合诊断报告',
        '',
        '| 序号 | 维度 | 状态 | 说明 |',
        '| :-: | :--- | :-: | :--- |',
        ...Array.from({ length: 22 }, (_, i) =>
          `| ${i + 1} | 检查项 ${i + 1} | 缺口 | 第 ${i + 1} 项详细说明需要跨页自动续表并保留表头与列宽比例，绝不能被裁切。 |`,
        ),
        '',
        '## 整改步骤',
        '',
        ...Array.from({ length: 14 }, (_, i) =>
          `${i + 1}. 第 ${i + 1} 条详细整改措施说明，包含验收口径核验、第三方检测报告归档与最终签字确认闭环。`,
        ),
        '',
        '```json',
        ...Array.from({ length: 48 }, (_, i) => `  "rule_${i + 1}": "MUST_PASS_BEFORE_ACCEPTANCE"`),
        '```',
      ].join('\n')

      const domPages = paginateMarkdownByDomMeasurement(md, { docTitle: '综合诊断报告', budgetPx: 520 })
      expect(domPages).not.toBeNull()
      expect(domPages!.length).toBeGreaterThanOrEqual(5)
      // Mirror cleaned up from document.body
      expect(env.body.querySelector('.v5-a4-measure-mirror')).toBeNull()

      // Verify continuation table slices have cloned headers & isContinuation flag
      const tables = domPages!.flatMap((p: { blocks: Array<{ type: string; isContinuation?: boolean; rows?: unknown[][] }> }) =>
        p.blocks.filter((b) => b.type === 'table'),
      )
      expect(tables.length).toBeGreaterThanOrEqual(2)
      expect(tables[0].isContinuation).toBe(false)
      expect(tables[1].isContinuation).toBe(true)
      expect(tables.reduce((s: number, t: { rows?: unknown[][] }) => s + (t.rows?.length || 0), 0)).toBe(22)

      // Mount inside Rigid A4 Viewer -> verify rendered DOM has `<colgroup>`, cloned `<thead>`, `（续表）` badge, and `<ol start="...">`!
      const host = new LayoutElement('div', true, env.doc)
      const viewer = mountRigidA4Viewer(host, { filename: '诊断报告.md', markdown: md })
      const contTables = host.querySelectorAll('table.v5-a4-table.is-continuation')
      expect(contTables.length).toBeGreaterThanOrEqual(1)
      expect(contTables[0]?.querySelector('.v5-a4-cont-badge')?.textContent).toBe('（续表）')
      expect(contTables[0]?.querySelectorAll('colgroup col')).toHaveLength(4)
      expect(contTables[0]?.querySelectorAll('thead th').length).toBeGreaterThanOrEqual(5) // contTh + 4 header ths

      const contOl = host.querySelectorAll('ol.v5-a4-list').find((ol) => Number(ol.getAttribute('start')) > 1)
      expect(contOl).toBeTruthy()
      viewer.destroy()
    } finally {
      env.restore()
    }
  })

  it('5. MD-A4-03: renders full MD feature parity (hr, links, strikethrough, nested lists) and auto-expands height on indivisible overflow (zero-truncation invariant)', () => {
    const env = installDomEnv({ layoutEnabled: false })
    try {
      const featureMd = [
        '# 特性全量验收',
        '',
        '参考 [国家标准](https://example.com/spec) 与 [内部底稿](02 初稿/底稿.docx) 以及 ~~历史废弃口径~~ 与 [坏链](javascript:alert(1))。',
        '',
        '---',
        '',
        '- 一级条目 A',
        '  - 二级嵌套条目 A1',
        '    - 三级嵌套条目 A1a',
        '- 一级条目 B',
      ].join('\n')

      const host = new LayoutElement('div', false, env.doc)
      const viewer = mountRigidA4Viewer(host, { filename: '特性验收.md', markdown: featureMd })

      expect(host.querySelector('hr.v5-a4-hr')).toBeTruthy()
      const extLink = host.querySelector('a.v5-a4-link')
      expect(extLink?.href).toBe('https://example.com/spec')
      expect(extLink?.textContent).toBe('国家标准')
      expect(host.querySelectorAll('a')).toHaveLength(1) // javascript: NEVER rendered as <a>!
      expect(host.querySelector('.v5-a4-link-ref')?.textContent).toBe('内部底稿')
      expect(host.querySelector('del.v5-a4-del')?.textContent).toBe('历史废弃口径')

      const nestedDepth1 = host.querySelector('li[data-list-depth="1"]')
      const nestedDepth2 = host.querySelector('li[data-list-depth="2"]')
      expect(nestedDepth1?.style.marginLeft).toBe('20px')
      expect(nestedDepth2?.style.marginLeft).toBe('40px')
      viewer.destroy()

      // Zero-truncation safety invariant: when a single page's contentEl overflows clientHeight,
      // page smoothly switches to `is-auto-tall` & expands pageEl/scaleBox height!
      const overflowHost = new LayoutElement('div', false, env.doc)
      const origCreate = (env.doc.createElement as (t: string) => LayoutElement)
      env.doc.createElement = (tag: string) => {
        const node = origCreate(tag)
        if (tag === 'div') {
          const origSync = node.classList.sync.bind(node.classList)
          node.classList.sync = (str: string) => {
            origSync(str)
            if (node.classList.contains('v5-a4-content')) {
              node.setForcedDimensions({ clientHeight: 890, scrollHeight: 1340 })
            }
          }
        }
        return node
      }
      const tallViewer = mountRigidA4Viewer(overflowHost, {
        filename: 'giant-atom.md',
        markdown: '# 超长不可拆单块\n\n单段极长正文。',
      })
      const btn100 = overflowHost.querySelector('[data-zoom-action="100"]')
      btn100?.click()
      const pageEl = overflowHost.querySelector('.v5-a4-page')!
      const scaleBox = overflowHost.querySelector('.v5-a4-scale-box')!
      expect(pageEl.classList.contains('is-auto-tall')).toBe(true)
      expect(parseInt(pageEl.style.height || '0', 10)).toBeGreaterThanOrEqual(1123 + (1340 - 890))
      expect(scaleBox.style.height).toBe(pageEl.style.height)
      tallViewer.destroy()
    } finally {
      env.restore()
    }
  })

  it('6. DOCX-CLIP-01 Fallback Hardening: measures natural unscaled scrollWidth/scrollHeight for tall portrait & landscape DOCX sections with zero vertical or horizontal clip', async () => {
    const env = installDomEnv({ layoutEnabled: false })
    try {
      const host = new LayoutElement('div', false, env.doc)
      const viewer = mountRigidA4Viewer(host, {
        filename: '附录4与附录G混合.docx',
        docxArrayBuffer: new Uint8Array([80, 75, 3, 4]).buffer,
        loadDocxPreview: async () => ({
          renderAsync: async (_buf: ArrayBuffer, tempHost: LayoutElement) => {
            // Section 1: 30-page continuous WPS portrait section (794 × 14800)
            const s1 = new LayoutElement('section', false, env.doc)
            s1.className = 'ar-docx'
            s1.textContent = '长节正文'
            s1.setForcedDimensions({ scrollWidth: 794, scrollHeight: 14800 })
            // Section 2: Landscape 9-column table section (1123 × 794)
            const s2 = new LayoutElement('section', false, env.doc)
            s2.className = 'ar-docx'
            s2.textContent = '横版九列表格'
            s2.setForcedDimensions({ scrollWidth: 1123, scrollHeight: 794 })
            tempHost.append(s1, s2)
          },
        }),
      })

      await new Promise((r) => setTimeout(r, 15))
      // Switch to 100% manual zoom for deterministic exact pixel assertions
      host.querySelector('[data-zoom-action="100"]')?.click()

      const pages = host.querySelectorAll('.v5-a4-page.is-docx-page')
      const boxes = host.querySelectorAll('.v5-a4-scale-box')
      expect(pages).toHaveLength(2)

      // Tall portrait section: ZERO vertical clip (full 14800px preserved!)
      expect(pages[0]?.style.width).toBe('794px')
      expect(pages[0]?.style.height).toBe('14800px')
      expect(boxes[0]?.style.width).toBe('794px')
      expect(boxes[0]?.style.height).toBe('14800px')
      expect(pages[0]?.style.transform).toBe('scale(1)')

      // Landscape section (1123px wide): scaled cleanly into 794px width (ZERO right clip!)
      const expectedLandscapeScale = 794 / 1123
      expect(pages[1]?.style.width).toBe('1123px')
      expect(boxes[1]?.style.width).toBe('794px')
      expect(pages[1]?.style.transform).toBe(`scale(${expectedLandscapeScale})`)
      expect(boxes[1]?.style.height).toBe(`${Math.round(1123 * expectedLandscapeScale)}px`)

      viewer.destroy()
    } finally {
      env.restore()
    }
  })

  it('7. Canvas CSS Calibration: enforces <= 800 lines, 0 backdrop-filter, A4 typography, README-UI-07, CODE-UI-08 & @doc-fix-xlsx sheet CSS contract', async () => {
    const cssPath = path.join(WEB_DIR, 'styles', 'features', 'v5-canvas', 'index.css')
    const css = await readFile(cssPath, 'utf8')
    expect(css.split('\n').length).toBeLessThanOrEqual(800)
    expect(css.toLowerCase()).not.toContain('backdrop-filter')

    // Publication Chinese A4 typography & non-clipping classes
    expect(css).toContain('font-size: 14.5px')
    expect(css).toContain('line-height: 1.78')
    expect(css).toContain('font-size: 23px')
    expect(css).toContain('font-size: 17.5px')
    expect(css).toContain('font-size: 15.5px')
    expect(css).toContain('font-size: 12.5px')
    expect(css).toContain('table-layout: fixed')
    expect(css).toContain('overflow-wrap: anywhere')
    expect(css).toContain('.v5-a4-page.is-docx-page')
    expect(css).toContain('.v5-a4-page.is-auto-tall')

    // README-UI-07
    expect(css).toMatch(/\.v5-md-link,\s*\.v5-md-ext-link\s*\{[^}]*text-align:\s*left/)
    expect(css).toMatch(/\.v5-md-link,\s*\.v5-md-ext-link\s*\{[^}]*display:\s*inline/)

    // CODE-UI-08
    expect(css).toMatch(/\.v5-code-copy-btn\s*\{[^}]*white-space:\s*nowrap/)
    expect(css).toMatch(/\.v5-code-copy-btn\s*\{[^}]*flex-shrink:\s*0/)
    expect(css).toContain('max-width: min(920px, 100%)')
    expect(css).toContain('grid-template-columns: 46px minmax(0, 1fr)')

    // Shared CSS contract for @doc-fix-xlsx
    expect(css).toMatch(/\.v5-sheet-table td,\s*\.v5-sheet-table th\s*\{[^}]*max-width:\s*320px/)
    expect(css).toMatch(/\.v5-sheet-table td,\s*\.v5-sheet-table th\s*\{[^}]*white-space:\s*pre-wrap/)
    expect(css).toMatch(/\.v5-sheet-table\.is-compact td\s*\{[^}]*white-space:\s*nowrap/)
    expect(css).toContain('.v5-sheet-banner-row')
    expect(css).toContain('.v5-sheet-trunc-banner')
    expect(css).toContain('.v5-sheet-more-bar')
  })
})
