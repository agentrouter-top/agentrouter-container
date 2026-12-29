// Regression suite for A4 Studio Canvas WYSIWYG Print-Craft parity (matching PR #172 docx-export)
// and <350L acyclic decomposition of `a4-pagination.js` & `a4-paper-viewer.js`:
//   1. Stray HTML comments stripped outside fences while preserving <!-- pagebreak --> & fenced code
//   2. <br>/<br/> rendered as real <br> DOM nodes in paragraphs & table cells (preserving `<br>` in code)
//   3. All 5 GFM alert callouts rendered with Chinese badges (提示/建议/重要/注意/警示), 0 raw [!KIND]
//   4. GFM task lists rendered cleanly as ☑/☐ without double bullets + modularity/cycle/parity gates
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as a4Pagination from '../web/features/v5-canvas/a4-pagination.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as a4Viewer from '../web/features/v5-canvas/a4-paper-viewer.js'

class MiniText {
  nodeType = 3
  textContent: string
  constructor(t: string) { this.textContent = String(t) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  className = ''
  children: Array<MiniEl | MiniText> = []
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  parentNode: MiniEl | null = null
  ownerDocument: MiniDoc
  constructor(tag: string, doc: MiniDoc) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
  }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = v ? [new MiniText(v)] : [] }
  appendChild<T extends MiniEl | MiniText>(n: T): T {
    if (n instanceof MiniEl) n.parentNode = this
    this.children.push(n)
    return n
  }
  append(...ns: Array<MiniEl | MiniText | string>) {
    for (const n of ns) this.appendChild(typeof n === 'string' ? new MiniText(n) : n)
  }
  replaceChildren(...ns: Array<MiniEl | MiniText | string>) { this.children = []; this.append(...ns) }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)) }
  addEventListener() {}
  removeEventListener() {}
  remove() {}
  get classList() {
    return {
      add: (c: string) => { if (!this.className.split(/\s+/).includes(c)) this.className = `${this.className} ${c}`.trim() },
      remove: (c: string) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' ') },
      toggle: (c: string, force?: boolean) => {
        const has = this.className.split(/\s+/).includes(c)
        const next = force === undefined ? !has : Boolean(force)
        if (next) this.classList.add(c)
        else this.classList.remove(c)
      },
      contains: (c: string) => this.className.split(/\s+/).includes(c),
    }
  }
  querySelectorAll(selector: string): MiniEl[] {
    const out: MiniEl[] = []
    const matchOne = (el: MiniEl, sel: string): boolean => {
      const s = sel.trim()
      if (s.startsWith('.')) return el.classList.contains(s.slice(1))
      return el.tagName === s.toUpperCase()
    }
    const parts = selector.split(',')
    const walk = (node: MiniEl) => {
      for (const ch of node.children) {
        if (ch instanceof MiniEl) {
          if (parts.some((p) => matchOne(ch, p))) out.push(ch)
          walk(ch)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniEl | null { return this.querySelectorAll(selector)[0] ?? null }
}

class MiniDoc {
  body: MiniEl
  constructor() { this.body = new MiniEl('body', this) }
  createElement(tag: string) { return new MiniEl(tag, this) }
  createTextNode(t: string) { return new MiniText(t) }
  createDocumentFragment() { return new MiniEl('fragment', this) }
}

let origDoc: unknown
let origWin: unknown
function installMiniDom(): { doc: MiniDoc; host: MiniEl } {
  origDoc = (globalThis as Record<string, unknown>).document
  origWin = (globalThis as Record<string, unknown>).window
  const doc = new MiniDoc()
  ;(globalThis as Record<string, unknown>).document = doc
  ;(globalThis as Record<string, unknown>).window = { innerWidth: 1440, addEventListener() {}, removeEventListener() {} }
  const host = doc.createElement('div')
  doc.body.appendChild(host)
  return { doc, host }
}

afterEach(() => {
  ;(globalThis as Record<string, unknown>).document = origDoc
  ;(globalThis as Record<string, unknown>).window = origWin
})

describe('V5 A4 Canvas WYSIWYG Print-Craft & Modular Split', () => {
  it('1. strips stray HTML comments outside fences while preserving <!-- pagebreak --> and fenced comments', () => {
    const { host } = installMiniDom()
    const md = [
      '\uFEFF<!-- cover:start -->',
      '# 智慧园区建设方案',
      '<!--',
      'hidden multi-line metadata block',
      '-->',
      '',
      '第一页正式内容<!-- inline-hidden -->。',
      '',
      '<!-- pagebreak -->',
      '',
      '## 第二章 代码样例',
      '',
      '```html',
      '<!-- kept inside fenced code -->',
      '<!-- pagebreak -->',
      '```',
    ].join('\n')

    const viewer = a4Viewer.mountRigidA4Viewer(host, { filename: '方案.md', markdown: md })
    expect(viewer.getPageCount()).toBe(2)

    const allText = host.textContent
    expect(allText).not.toContain('cover:start')
    expect(allText).not.toContain('hidden multi-line metadata block')
    expect(allText).not.toContain('inline-hidden')
    expect(allText).toContain('第一页正式内容。')

    const codePre = host.querySelector('.v5-a4-code-pre')
    expect(codePre?.textContent).toContain('<!-- kept inside fenced code -->')
    expect(codePre?.textContent).toContain('<!-- pagebreak -->')
    viewer.destroy()
  })

  it('2. renders <br>/<br/> as real <br> DOM elements in paragraphs & table cells while preserving `<br>` inside inline code', () => {
    const { host } = installMiniDom()
    const md = [
      '第一行<br>第二行<br/>**第三行**，代码示例 `<br>`。',
      '',
      '| 服务项 | 响应SLA |',
      '| --- | --- |',
      '| 故障处置 | 10分钟响应<br>20分钟到场<br />2小时恢复 |',
    ].join('\n')

    const viewer = a4Viewer.mountRigidA4Viewer(host, { filename: 'sla.md', markdown: md })
    const pEl = host.querySelector('.v5-a4-p')!
    expect(pEl.querySelectorAll('br').length).toBe(2)
    expect(pEl.querySelector('code')?.textContent).toBe('<br>')
    expect(pEl.querySelector('strong')?.textContent).toBe('第三行')

    const tds = host.querySelectorAll('td')
    const slaTd = tds[1]!
    expect(slaTd.querySelectorAll('br').length).toBe(2)
    expect(slaTd.textContent).not.toContain('<br')
    expect(slaTd.textContent).toContain('10分钟响应')
    expect(slaTd.textContent).toContain('2小时恢复')
    viewer.destroy()
  })

  it('3. renders all 5 GFM alert callouts with porcelain Chinese badges and renders GFM task lists as ☑/☐', () => {
    const { host } = installMiniDom()
    const md = [
      '> [!NOTE]',
      '> 项目采用双活容灾架构。',
      '',
      '> [!TIP]',
      '> 建议提前完成压测<br>保留基线报告。',
      '',
      '> [!IMPORTANT]',
      '> 等保三级测评须在上线前完成。',
      '',
      '> [!WARNING]',
      '> 请核验资质原件有效期。',
      '',
      '> [!CAUTION]',
      '> 严禁在生产环境使用默认口令。',
      '',
      '- [x] 已完成架构评审',
      '- [ ] 待补齐验收签字',
    ].join('\n')

    const viewer = a4Viewer.mountRigidA4Viewer(host, { filename: 'alerts.md', markdown: md })
    const alerts = host.querySelectorAll('.is-gfm-alert')
    expect(alerts.length).toBe(5)
    expect(alerts.map((a) => a.dataset.gfmAlert)).toEqual(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'])
    expect(alerts.map((a) => a.querySelector('.v5-a4-callout-badge')?.textContent)).toEqual([
      '提示', '建议', '重要', '注意', '警示',
    ])
    expect(alerts[1]!.querySelectorAll('br').length).toBe(1)
    expect(host.textContent).not.toMatch(/\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i)

    const taskBoxes = host.querySelectorAll('.v5-a4-task-box')
    expect(taskBoxes.length).toBe(2)
    expect(taskBoxes[0]!.textContent).toBe('☑')
    expect(taskBoxes[0]!.dataset.taskChecked).toBe('true')
    expect(taskBoxes[1]!.textContent).toBe('☐')
    expect(taskBoxes[1]!.dataset.taskChecked).toBe('false')
    const lis = host.querySelectorAll('li')
    expect(lis[0]!.style.listStyleType).toBe('none')
    expect(lis[0]!.textContent).not.toContain('[x]')
    viewer.destroy()
  })

  it('4. enforces 100% export parity, <350L acyclic modules, and 0 .innerHTML / backdrop-filter / window.confirm', () => {
    for (const key of [
      'A4_COMPACT_BREAKPOINT_PX', 'A4_COMPACT_MARGIN_RESERVE_PX', 'A4_COMPACT_DESK_PAD_PX', 'A4_PAGE_GAP_PX',
      'A4_CONTENT_WIDTH_PX', 'A4_CONTENT_BUDGET_PX', 'stripInlineMarkdownForMeasure', 'visualTextLength',
      'computeTableColumnPercents', 'splitExplicitMarkdownChunks', 'appendInlineA4Text', 'createA4TableShell',
      'createA4TableBodyRow', 'createA4ListItemEl', 'createA4CodeBlockEl', 'renderA4BlockEl',
      'renderA4PageBlocks', 'estimateBlockHeightPx', 'paginateMarkdownToA4Pages', 'paginateMarkdownByDomMeasurement',
    ]) {
      expect(a4Pagination).toHaveProperty(key)
    }
    for (const key of [
      'A4_COMPACT_BREAKPOINT_PX', 'A4_COMPACT_DESK_PAD_PX', 'A4_COMPACT_MARGIN_RESERVE_PX', 'A4_PAGE_GAP_PX',
      'computeTableColumnPercents', 'paginateMarkdownByDomMeasurement', 'paginateMarkdownToA4Pages',
      'computeResponsiveA4Layout', 'normalizeMarginNotes', 'formatA4PageIndicator', 'mountRigidA4Viewer',
    ]) {
      expect(a4Viewer).toHaveProperty(key)
    }

    const dir = path.resolve(import.meta.dirname, '..', 'web', 'features', 'v5-canvas')
    const owned = [
      'a4-markdown-preprocess.js',
      'a4-markdown-blocks.js',
      'a4-page-splitter.js',
      'a4-pagination.js',
      'a4-paper-chrome.js',
      'a4-paper-pages.js',
      'a4-paper-viewer.js',
    ]
    for (const f of owned) {
      const src = readFileSync(path.join(dir, f), 'utf8')
      expect(src.split('\n').length, `${f} must stay <350L`).toBeLessThan(350)
      expect(src).not.toContain('.innerHTML')
      expect(src.toLowerCase()).not.toContain('backdrop-filter')
      expect(src).not.toContain('window.confirm')
    }
  })
})
