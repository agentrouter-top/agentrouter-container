import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  buildSectionMergeMap,
  buildXlsxWorkbookBuffer,
  detectSheetStructure,
  excelSerialToIsoDate,
  indexToColLetters,
  parseCsvBufferAsync,
  parseXlsxBuffer,
  zipEntries,
} from '../web/modules/sheet-ooxml.js'
import {
  DEFAULT_VISIBLE_COLS,
  SHEET_ROW_CHUNK_SIZE,
  columnIndexToExcelLetter,
  mountV5SpreadsheetViewer,
  // @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/sheet-code-viewers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')
const enc = new TextEncoder()

// ---- Lightweight Pure-Node DOM Harness (zero jsdom dependency) ----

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

class MiniFragment {
  nodeType = 11
  childNodes: Array<MiniElement | MiniTextNode> = []
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  disabled = false
  scrollTop = 0
  scrollLeft = 0
  offsetHeight = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get textContent(): string {
    return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this._text = String(val ?? '')
    this.childNodes = []
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
    if (name === 'id') this.id = String(val)
    if (name.startsWith('data-')) {
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(val)
    }
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  appendChild<T extends MiniElement | MiniTextNode | MiniFragment>(node: T): T {
    if (node instanceof MiniFragment) {
      for (const ch of node.childNodes) this.appendChild(ch)
      node.childNodes = []
      return node
    }
    if (node instanceof MiniElement || node instanceof MiniTextNode) {
      ;(node as MiniElement).parentNode = this
    }
    this.childNodes.push(node as MiniElement | MiniTextNode)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | MiniFragment | string>) {
    this.childNodes = []
    this._text = ''
    this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  click() {
    let stopped = false
    const evt = { preventDefault() {}, stopPropagation() { stopped = true }, target: this }
    let cur: MiniElement | null = this
    while (cur && !stopped) {
      for (const fn of [...(cur.listeners.get('click') ?? [])]) fn(evt)
      cur = cur.parentNode
    }
  }
  private matchesCompoundSelector(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) {
      if (!this.classList.contains(m[1]!)) return false
    }
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const attrName = m[1] || ''
      const attrVal = m[2]
      const val = attrName.startsWith('data-')
        ? this.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : this.attributes.get(attrName)
      if (val === undefined || (attrVal !== undefined && val !== attrVal)) return false
    }
    return true
  }
  private matchesSimpleSelector(sel: string): boolean {
    const tokens = sel.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0 || !this.matchesCompoundSelector(tokens[tokens.length - 1]!)) return false
    let cur: MiniElement | null = this.parentNode
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      let matched = false
      while (cur) {
        if (cur.matchesCompoundSelector(tokens[i]!)) {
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
          if (parts.some((p) => child.matchesSimpleSelector(p))) out.push(child)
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

function installDom() {
  const prevDoc = globalThis.document
  ;(globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MiniElement(tag),
    createTextNode: (txt: string) => new MiniTextNode(txt),
    createDocumentFragment: () => new MiniFragment(),
  }
  return () => {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

describe('XLSX-GRID-05: OOXML Engine (@borgar/xlsx-convert + numfmt + papaparse), <mergeCells>, Smart Header & Progressive Grid', () => {
  it('1. renders a 51-column enterprise sheet with A1:AY1 banner & 2-row merged headers (0 dropped cols, 0 fake B..AY headers, real colspan/rowspan)', async () => {
    const restore = installDom()
    try {
      const colCount = 51 // A..AY
      expect(indexToColLetters(50)).toBe('AY')
      expect(columnIndexToExcelLetter(50)).toBe('AY')

      const row0 = ['数据团队2027年年初立项清单']
      const row1 = Array.from({ length: colCount }, (_, c) => {
        if (c === 0) return '序号'
        if (c === 1) return '项目名称'
        if (c === 2) return '预算拆分（万元）'
        if (c === 3 || c === 4) return ''
        return `字段_${c + 1}`
      })
      const row2 = Array.from({ length: colCount }, (_, c) => {
        if (c === 2) return '2027年'
        if (c === 3) return '2028年'
        if (c === 4) return '合计'
        return ''
      })
      const dataRows = Array.from({ length: 10 }, (_, r) =>
        Array.from({ length: colCount }, (_, c) => {
          if (c === 0) return r + 1
          if (c === 1) return `2028年数据中心网级节点项目_${r + 1}`
          if (c === 50) return `AY末列值_${r + 1}`
          return `R${r + 1}C${c + 1}`
        }),
      )

      const merges: string[] = ['A1:AY1', 'C2:E2']
      for (let c = 0; c < colCount; c += 1) {
        if (c >= 2 && c <= 4) continue
        const col = indexToColLetters(c)
        merges.push(`${col}2:${col}3`)
      }

      const xlsxBytes = await buildXlsxWorkbookBuffer([
        { name: '27年初立项', rows: [row0, row1, row2, ...dataRows], merges },
      ])

      const parsed = await parseXlsxBuffer(xlsxBytes, { formatNumbers: true })
      expect(parsed.sheets).toHaveLength(1)
      const sh = parsed.sheets[0]!
      expect(sh.totalCols).toBe(51)
      expect(sh.totalRows).toBe(13)
      expect(sh.merges).toContainEqual({ s: { r: 0, c: 0 }, e: { r: 0, c: 50 } })
      expect(sh.merges).toContainEqual({ s: { r: 1, c: 0 }, e: { r: 2, c: 0 } })
      expect(sh.merges).toContainEqual({ s: { r: 1, c: 2 }, e: { r: 1, c: 4 } })

      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_51', filename: '2027年年初立项清单-精编定稿.xlsx' },
        fetchBuffer: async () => toArrayBuffer(xlsxBytes),
      })

      // 0 dropped columns: all 51 columns (A..AY) rendered!
      const letterThs = host.querySelectorAll('.v5-sheet-col-letters th')
      expect(letterThs).toHaveLength(52) // corner + A..AY
      expect(letterThs[1]?.textContent).toBe('A')
      expect(letterThs[41]?.textContent).toBe('AO')
      expect(letterThs[51]?.textContent).toBe('AY')

      // Row 0 rendered cleanly as full-width porcelain banner row (colspan="51"), ZERO fake B..AY headers!
      const bannerRow = host.querySelector('tr.v5-sheet-banner-row')
      expect(bannerRow).toBeTruthy()
      const bannerCell = bannerRow?.querySelector('td')
      expect(bannerCell?.getAttribute('colspan')).toBe('51')
      expect(bannerCell?.textContent).toBe('数据团队2027年年初立项清单')

      // Both Row 2 & Row 3 promoted to sticky <thead> with real rowspan/colspan
      const headerRows = host.querySelectorAll('thead tr.v5-sheet-col-headers')
      expect(headerRows).toHaveLength(2)
      const firstHeaderThs = headerRows[0]!.querySelectorAll('th')
      // 1 corner + (51 - 2 covered by C2:E2) = 50 <th> elements
      expect(firstHeaderThs).toHaveLength(50)
      expect(firstHeaderThs[1]?.textContent).toBe('序号')
      expect(firstHeaderThs[1]?.getAttribute('rowspan')).toBe('2')
      expect(firstHeaderThs[3]?.textContent).toBe('预算拆分（万元）')
      expect(firstHeaderThs[3]?.getAttribute('colspan')).toBe('3')

      // Second header row skips all 48 vertically covered cells -> 1 corner + 3 sub-headers (2027年, 2028年, 合计)
      const secondHeaderThs = headerRows[1]!.querySelectorAll('th')
      expect(secondHeaderThs.map((t) => t.textContent)).toEqual(['3', '2027年', '2028年', '合计'])

      // ZERO fake B..AY column letters in header rows!
      const allHeaderTexts = headerRows.flatMap((tr) => tr.querySelectorAll('th').slice(1).map((th) => th.textContent))
      expect(allHeaderTexts).not.toContain('B')
      expect(allHeaderTexts).not.toContain('AN')
      expect(allHeaderTexts).not.toContain('AY')

      // Column 51 (AY) data is intact and visible!
      expect(host.textContent).toContain('AY末列值_1')
      expect(host.textContent).toContain('AY末列值_10')

      // Top bar displays true totals and no truncation banner
      expect(host.querySelector('.v5-vb-ind')?.textContent).toBe('共 13 行 × 51 列')
      expect(host.querySelector('.v5-sheet-trunc-banner')).toBeNull()
      expect(handle.getStats()).toEqual({ totalRows: 13, totalCols: 51, visibleRows: 13, visibleCols: 51 })

      // Clicking body row 0 col 0 references Excel cell A4 (Row 1 banner + Row 2-3 headers -> data starts at Row 4)
      host.querySelector('td[data-cell-row="0"][data-cell-col="0"]')?.click()
      expect(host.querySelector('.v5-sheet-tabs-r')?.textContent).toContain('已选 A4')

      handle.destroy()
    } finally {
      restore()
    }
  })

  it('2. renders <mergeCells> rowspan/colspan intact in <tbody> (grouped-body sheet like 附录E) and handles unmerged sparse title banners', async () => {
    const restore = installDom()
    try {
      // 2a. Grouped body sheet (A1:I1 banner + A2:A14 13-row vertical merge + B5:C5 horizontal merge)
      const groupedRows: string[][] = [['南方电网公司应用架构管控审查点']]
      for (let i = 0; i < 13; i += 1) {
        const row = Array.from({ length: 9 }, (_, c) => (c === 0 ? (i === 0 ? '项目需求阶段' : '') : `R${i + 2}C${c + 1}`))
        if (i === 3) {
          row[1] = '横向合并说明'
          row[2] = ''
        }
        groupedRows.push(row)
      }
      const groupedBytes = await buildXlsxWorkbookBuffer([
        { name: '应用架构审查点', rows: groupedRows, merges: ['A1:I1', 'A2:A14', 'B5:C5'] },
      ])
      const hostA = new MiniElement('div')
      const handleA = await mountV5SpreadsheetViewer(hostA, {
        file: { id: 'f_e', filename: '附录E.xlsx' },
        fetchBuffer: async () => toArrayBuffer(groupedBytes),
      })

      expect(hostA.querySelector('tr.v5-sheet-banner-row td')?.getAttribute('colspan')).toBe('9')
      expect(hostA.querySelectorAll('thead tr.v5-sheet-col-headers')).toHaveLength(0) // keeps A2:A14 intact in tbody!
      const mergedStageCell = hostA.querySelector('tbody td[rowspan="13"]')
      expect(mergedStageCell?.textContent).toBe('项目需求阶段')
      const mergedHorizCell = hostA.querySelector('tbody td[colspan="2"]')
      expect(mergedHorizCell?.textContent).toBe('横向合并说明')

      // Verify covered slave cells were skipped: Row 2 (index 0) has 9 data cells, Row 3 (index 1) has 8 data cells!
      const bodyTrs = hostA.querySelectorAll('tbody tr')
      expect(bodyTrs).toHaveLength(13)
      expect(bodyTrs[0]!.querySelectorAll('td[data-cell-col]')).toHaveLength(9)
      expect(bodyTrs[1]!.querySelectorAll('td[data-cell-col]')).toHaveLength(8)
      // Row 5 (index 3) skips col 0 (covered by A2:A14) AND col 2 (covered by B5:C5) -> 7 data cells
      expect(bodyTrs[3]!.querySelectorAll('td[data-cell-col]')).toHaveLength(7)
      handleA.destroy()

      // 2b. Unmerged sparse Row 0 banner + blank Row 1 + dense Row 2 headers
      const sparseStruct = detectSheetStructure(
        [
          ['应用架构管控审查点清单'],
          [],
          ['编号', '审查域', '管控要求', '审查方式'],
          ['01', '应用域', '遵循蓝图', '人工审查'],
        ],
        [],
        4,
      )
      expect(sparseStruct).toEqual({
        bannerEntries: [{ startRow: 0, endRow: 0 }],
        headerStart: 2,
        headerEnd: 2,
        bodyStart: 3,
      })

      // 2c. Clamped merge map ignores overlapping duplicates and clamps to visible columns
      const secMap = buildSectionMergeMap(
        [
          { s: { r: 0, c: 0 }, e: { r: 0, c: 120 } },
          { s: { r: 0, c: 2 }, e: { r: 1, c: 4 } }, // overlaps -> safely ignored
        ],
        0,
        5,
        100,
      )
      expect(secMap.masters.get('0,0')).toMatchObject({ rowspan: 1, colspan: 100 })
      expect(secMap.masters.size).toBe(1)
    } finally {
      restore()
    }
  })

  it('3. formats percentages (%), currency/thousands (#,##0), fractional dates (YYYY-MM-DD HH:mm), and formula cached <v> with = fallback', async () => {
    const restore = installDom()
    try {
      expect(excelSerialToIsoDate(45292)).toBe('2024-01-01')
      expect(excelSerialToIsoDate(45292.625)).toBe('2024-01-01 15:00')
      expect(excelSerialToIsoDate(45292.395833333336)).toBe('2024-01-01 09:30')
      expect(excelSerialToIsoDate(0.375)).toBe('09:00')

      const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="4">
    <numFmt numFmtId="164" formatCode="0.0%"/>
    <numFmt numFmtId="165" formatCode="[$¥-804]#,##0.00"/>
    <numFmt numFmtId="166" formatCode="yyyy-mm-dd hh:mm"/>
    <numFmt numFmtId="167" formatCode="h:mm"/>
  </numFmts>
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="9">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>`

      const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>百分比1</t></is></c>
      <c r="B1" t="inlineStr"><is><t>百分比2</t></is></c>
      <c r="C1" t="inlineStr"><is><t>百分比3</t></is></c>
      <c r="D1" t="inlineStr"><is><t>金额</t></is></c>
      <c r="E1" t="inlineStr"><is><t>千分位</t></is></c>
      <c r="F1" t="inlineStr"><is><t>日期</t></is></c>
      <c r="G1" t="inlineStr"><is><t>时间</t></is></c>
      <c r="H1" t="inlineStr"><is><t>纯时分</t></is></c>
      <c r="I1" t="inlineStr"><is><t>公式缓存值</t></is></c>
      <c r="J1" t="inlineStr"><is><t>无缓存公式</t></is></c>
      <c r="K1" t="inlineStr"><is><t>布尔</t></is></c>
    </row>
    <row r="2">
      <c r="A2" s="1"><v>0.85</v></c>
      <c r="B2" s="2"><v>0.1234</v></c>
      <c r="C2" s="3"><v>0.125</v></c>
      <c r="D2" s="4"><v>12345.6</v></c>
      <c r="E2" s="5"><v>98765</v></c>
      <c r="F2" s="6"><v>45292</v></c>
      <c r="G2" s="7"><v>45292.625</v></c>
      <c r="H2" s="8"><v>0.375</v></c>
      <c r="I2" s="5"><f>SUM(E2:E2)</f><v>98765</v></c>
      <c r="J2"><f>A2+B2</f></c>
      <c r="K2" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>`

      const rawZip = await zipEntries([
        {
          name: '[Content_Types].xml',
          data: enc.encode(
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
              '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
              '<Default Extension="xml" ContentType="application/xml"/>' +
              '</Types>',
          ),
        },
        {
          name: '_rels/.rels',
          data: enc.encode(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
              '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
              '</Relationships>',
          ),
        },
        {
          name: 'xl/workbook.xml',
          data: enc.encode(
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
              '<sheets><sheet name="格式验证" sheetId="1" r:id="rId1"/></sheets>' +
              '</workbook>',
          ),
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: enc.encode(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
              '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
              '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
              '</Relationships>',
          ),
        },
        { name: 'xl/styles.xml', data: enc.encode(stylesXml) },
        { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheetXml) },
      ])

      const parsedDisplay = await parseXlsxBuffer(rawZip, { formatNumbers: true })
      expect(parsedDisplay.sheets[0]!.rows[1]).toEqual([
        '85%',
        '12.34%',
        '12.5%',
        '¥12,345.60',
        '98,765',
        '2024-01-01',
        '2024-01-01 15:00',
        '09:00',
        '98,765',
        '=A2+B2',
        'TRUE',
      ])

      // Default mode preserves raw ungrouped numbers for reconciliation round-trips while still formatting %/currency/dates
      const parsedRaw = await parseXlsxBuffer(rawZip)
      expect(parsedRaw.sheets[0]!.rows[1]![0]).toBe('85%')
      expect(parsedRaw.sheets[0]!.rows[1]![3]).toBe('¥12,345.60')
      expect(parsedRaw.sheets[0]!.rows[1]![4]).toBe('98765')
      expect(parsedRaw.sheets[0]!.rows[1]![6]).toBe('2024-01-01 15:00')
      expect(parsedRaw.sheets[0]!.rows[1]![9]).toBe('=A2+B2')

      // Viewer automatically displays formatted values
      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_fmt', filename: '财务核价.xlsx' },
        fetchBuffer: async () => toArrayBuffer(rawZip),
      })
      expect(host.textContent).toContain('85%')
      expect(host.textContent).toContain('¥12,345.60')
      expect(host.textContent).toContain('98,765')
      expect(host.textContent).toContain('2024-01-01 15:00')
      expect(host.textContent).toContain('=A2+B2')
      handle.destroy()
    } finally {
      restore()
    }
  })

  it('4. supports 1,500-row progressive loading (+1,000 button), >100-col expansion banner, and wrap/compact toggle', async () => {
    const restore = installDom()
    try {
      expect(DEFAULT_VISIBLE_COLS).toBe(100)
      expect(SHEET_ROW_CHUNK_SIZE).toBe(1000)

      // 4a. 1,500 data rows (+ 1 header = 1,501 total rows)
      const bigRows: string[][] = [['序号', '条目', '金额', '状态']]
      for (let i = 1; i <= 1500; i += 1) {
        bigRows.push([String(i), `明细项_${i}`, String(i * 10), '正常'])
      }
      const wideHeader = Array.from({ length: 120 }, (_, c) => `超宽列_${c + 1}`)
      const wideRow1 = Array.from({ length: 120 }, (_, c) => `W1_${c + 1}`)
      const wideRow2 = Array.from({ length: 120 }, (_, c) => `W2_${c + 1}`)

      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_big', filename: '超大台账.xlsx' },
        sheets: [
          { name: '千行明细', rows: bigRows, merges: [], totalRows: 1501, totalCols: 4 },
          { name: '120列宽表', rows: [wideHeader, wideRow1, wideRow2], merges: [], totalRows: 3, totalCols: 120 },
        ],
      })

      // Initially shows 1,000 body rows + true totals + .v5-sheet-trunc-banner + .v5-sheet-more-bar
      expect(host.querySelectorAll('tbody tr[data-sheet-row]')).toHaveLength(1000)
      expect(host.querySelector('.v5-vb-ind')?.textContent).toBe('已显示 1,001 / 1,501 行 × 4 列')
      expect(host.querySelector('.v5-sheet-trunc-banner')).toBeTruthy()
      const moreBar = host.querySelector('.v5-sheet-more-bar')
      expect(moreBar).toBeTruthy()
      const loadMoreBtn = moreBar?.querySelector('[data-sheet-action="load-more-rows"]')
      expect(loadMoreBtn?.textContent).toContain('加载更多行')

      // Wrap mode active by default; clicking `单行紧凑` toggles `.is-compact` on `.v5-sheet-table`
      expect(handle.getWrapMode()).toBe('wrap')
      expect(host.querySelector('.v5-sheet-table')?.classList.contains('is-compact')).toBe(false)
      const wrapBtn = host.querySelector('[data-sheet-wrap-mode="wrap"]')
      const compactBtn = host.querySelector('[data-sheet-wrap-mode="compact"]')
      expect(wrapBtn?.classList.contains('is-active')).toBe(true)
      expect(compactBtn?.classList.contains('is-active')).toBe(false)

      compactBtn?.click()
      expect(handle.getWrapMode()).toBe('compact')
      expect(host.querySelector('.v5-sheet-table')?.classList.contains('is-compact')).toBe(true)
      expect(compactBtn?.classList.contains('is-active')).toBe(true)
      expect(wrapBtn?.classList.contains('is-active')).toBe(false)

      // Click `+ 加载更多行` -> loads remaining 500 rows (1,500 body rows total) & preserves compact mode
      loadMoreBtn?.click()
      expect(host.querySelectorAll('tbody tr[data-sheet-row]')).toHaveLength(1500)
      expect(host.querySelector('.v5-sheet-more-bar')).toBeNull()
      expect(host.querySelector('.v5-sheet-trunc-banner')).toBeNull()
      expect(host.querySelector('.v5-vb-ind')?.textContent).toBe('共 1,501 行 × 4 列')
      expect(host.querySelector('.v5-sheet-table')?.classList.contains('is-compact')).toBe(true)
      expect(host.textContent).toContain('明细项_1500')

      // Switch back to `自动换行`
      wrapBtn?.click()
      expect(handle.getWrapMode()).toBe('wrap')
      expect(host.querySelector('.v5-sheet-table')?.classList.contains('is-compact')).toBe(false)

      // 4b. Switch to 120-column sheet -> capped at 100 initially with explicit `.v5-sheet-trunc-banner` + `展开全部列`
      host.querySelector('[data-sheet-idx="1"]')?.click()
      expect(host.querySelectorAll('.v5-sheet-col-letters th')).toHaveLength(101) // corner + 100
      expect(host.querySelector('.v5-vb-ind')?.textContent).toBe('共 3 行 × 已显示 100 / 120 列')
      const expandColsBtn = host.querySelector('[data-sheet-action="expand-cols"]')
      expect(expandColsBtn?.textContent).toContain('展开全部列')

      expandColsBtn?.click()
      expect(host.querySelectorAll('.v5-sheet-col-letters th')).toHaveLength(121) // corner + 120
      expect(host.querySelector('.v5-vb-ind')?.textContent).toBe('共 3 行 × 120 列')
      expect(host.querySelector('.v5-sheet-trunc-banner')).toBeNull()
      expect(host.textContent).toContain('W2_120')

      handle.destroy()
    } finally {
      restore()
    }
  })

  it('5. parses CSV/TSV via papaparse safely (zero XSS) and keeps sheet-code-viewers.js <= 800 lines', async () => {
    const restore = installDom()
    try {
      const csvBytes = enc.encode('\uFEFF序号,名称,备注\r\n1,"测试,项目","<img src=x onerror=alert(1)>\n第二行"\r\n')
      const rows = await parseCsvBufferAsync(csvBytes)
      expect(rows).toEqual([
        ['序号', '名称', '备注'],
        ['1', '测试,项目', '<img src=x onerror=alert(1)>\n第二行'],
      ])

      const host = new MiniElement('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_csv', filename: '报价清单.csv' },
        fetchBuffer: async () => toArrayBuffer(csvBytes),
      })
      expect(host.querySelectorAll('img')).toHaveLength(0)
      expect(host.querySelectorAll('script')).toHaveLength(0)
      expect(host.textContent).toContain('测试,项目')
      expect(host.querySelector('.v5-vb-ind')?.textContent).toBe('共 2 行 × 3 列')
      handle.destroy()

      const tsvHost = new MiniElement('div')
      const tsvHandle = await mountV5SpreadsheetViewer(tsvHost, {
        file: { id: 'f_tsv', filename: '指标.tsv' },
        fetchText: async () => '指标\t数值\n覆盖率\t98%\n',
      })
      expect(tsvHost.querySelectorAll('.v5-sheet-col-letters th')).toHaveLength(3)
      expect(tsvHost.textContent).toContain('98%')
      tsvHandle.destroy()

      const viewerSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-canvas', 'sheet-code-viewers.js'), 'utf8')
      const lineCount = viewerSrc.split('\n').length
      expect(lineCount, `sheet-code-viewers.js (${lineCount} lines) must stay <= 800 lines`).toBeLessThanOrEqual(800)
      expect(viewerSrc).not.toMatch(/\.innerHTML\s*=/)
      expect(viewerSrc.toLowerCase()).not.toContain('backdrop-filter')
    } finally {
      restore()
    }
  })
})
