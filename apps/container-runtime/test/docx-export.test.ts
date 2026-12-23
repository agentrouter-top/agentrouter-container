import path from 'node:path'
import { pathToFileURL } from 'node:url'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  CONTENT_WIDTH_TWIPS,
  computeProportionalColumnWidths,
  extractMarkdownTitle,
  markdownToDocxBuffer,
} from '../server/docx-export.ts'

interface StarterTemplateItem {
  id: string
  title: string
  filename: string
  versionLabel: string
  contentMarkdown: string
  openingMessage: string
}

async function loadStarterTemplates(): Promise<{
  STARTER_TEMPLATES: StarterTemplateItem[]
  countTemplatePlaceholders: (markdown: string) => number
}> {
  const url = pathToFileURL(path.resolve(import.meta.dirname, '../web/modules/templates.js')).href
  return (await import(url)) as {
    STARTER_TEMPLATES: StarterTemplateItem[]
    countTemplatePlaceholders: (markdown: string) => number
  }
}

const FORBIDDEN_CUSTOMER_TERMS = [
  '应用项目',
  '中控台',
  '应用存储资源',
  '可选执行沙箱',
  '执行沙箱',
]

function extractTablesFromXml(docXml: string): string[] {
  return docXml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? []
}

function assertAllTablesProportional9026(docXml: string, label: string): void {
  const tables = extractTablesFromXml(docXml)
  expect(tables.length, `${label}: expected tables in document.xml`).toBeGreaterThan(0)

  for (let i = 0; i < tables.length; i += 1) {
    const tbl = tables[i]!
    const gridCols = [...tbl.matchAll(/<w:gridCol w:w="(\d+)"/g)].map((m) => Number(m[1]))
    expect(gridCols.length, `${label} table[${i}] gridCols`).toBeGreaterThan(0)
    const gridSum = gridCols.reduce((a, b) => a + b, 0)
    expect(gridSum, `${label} table[${i}] gridCol sum must equal ${CONTENT_WIDTH_TWIPS}`).toBe(
      CONTENT_WIDTH_TWIPS,
    )

    const rows = tbl.match(/<w:tr>[\s\S]*?<\/w:tr>/g) ?? []
    expect(rows.length, `${label} table[${i}] rows`).toBeGreaterThan(0)
    for (let r = 0; r < rows.length; r += 1) {
      const tcWidths = [...rows[r]!.matchAll(/<w:tcW\b[^>]*w:w="(\d+)"/g)].map((m) => Number(m[1]))
      expect(tcWidths.length, `${label} table[${i}] row[${r}] tcW count`).toBe(gridCols.length)
      const rowSum = tcWidths.reduce((a, b) => a + b, 0)
      expect(rowSum, `${label} table[${i}] row[${r}] tcW sum must equal ${CONTENT_WIDTH_TWIPS}`).toBe(
        CONTENT_WIDTH_TWIPS,
      )
    }
  }
}

describe('Publication-Grade Multi-Page Tender Templates & DOCX Export Engine (M4)', () => {
  it('exports case-smart-park as a multi-page publication .docx with isolated cover, doc control, rendered TOC, 8 chapters, matrices, proportional 9026 twips & >= 30KB size', async () => {
    const { STARTER_TEMPLATES } = await loadStarterTemplates()
    const tpl = STARTER_TEMPLATES.find((t) => t.id === 'case-smart-park')
    expect(tpl).toBeTruthy()

    const buf = await markdownToDocxBuffer({
      markdown: tpl!.contentMarkdown,
      title: extractMarkdownTitle(tpl!.contentMarkdown, tpl!.filename),
      version: tpl!.versionLabel,
    })

    expect(buf[0]).toBe(0x50)
    expect(buf[1]).toBe(0x4b)
    expect(buf.byteLength).toBeGreaterThanOrEqual(30 * 1024)

    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')?.async('string')
    expect(docXml).toBeTruthy()

    // 1. Page 1 cover isolation: w:titlePg enabled and explicit first-page empty header/footer
    expect(docXml).toContain('<w:titlePg')
    expect(docXml).toContain('w:type="first"')

    // 2. Formal cover metadata, Document Control & rendered TOC (no empty TOC field)
    for (const token of [
      '智慧园区综合运维服务技术方案',
      '项目名称',
      '招标编号',
      '标段/包号',
      '投标人全称',
      '法定代表人或授权委托人',
      '编制日期',
      '密级',
      '文档控制与修订记录',
      '目录',
      '附表与附件清单',
    ]) {
      expect(docXml, `Missing expected token "${token}"`).toContain(token)
    }
    expect(docXml).not.toContain('TOC \\o')

    // 3. All 8 numbered chapters
    for (let ch = 1; ch <= 8; ch += 1) {
      expect(docXml).toContain(`第${ch}章`)
    }

    // 4. Required tender tables & matrices
    for (const marker of [
      '拟投入核心人员配置表',
      '拟投入主要设备、工具与备品备件配置表',
      '评分响应矩阵',
      '评分条款编号',
      '评审维度与分值',
      '自评得分',
      '技术规格偏离表',
      '商务条款偏离表',
      '偏离状态',
      '无偏离',
      '正偏离',
    ]) {
      expect(docXml, `Missing matrix marker "${marker}"`).toContain(marker)
    }

    // 5. Explicit page breaks (cover -> doc control -> TOC -> Ch1..Ch8 = >= 10 breaks)
    const pbMatches = docXml!.match(/<w:pageBreakBefore\b/g) ?? []
    expect(pbMatches.length).toBeGreaterThanOrEqual(10)

    // 6. Table styling compatibility + strict 9026 twips column widths
    expect(docXml).toContain('EFEBF7')
    expect(docXml).toContain('Microsoft YaHei')
    assertAllTablesProportional9026(docXml!, 'case-smart-park')
  })

  it('exports case-hospital-xinchuang with full tender rigor, proportional column widths & >= 30KB size', async () => {
    const { STARTER_TEMPLATES } = await loadStarterTemplates()
    const tpl = STARTER_TEMPLATES.find((t) => t.id === 'case-hospital-xinchuang')
    expect(tpl).toBeTruthy()

    const buf = await markdownToDocxBuffer({
      markdown: tpl!.contentMarkdown,
      title: extractMarkdownTitle(tpl!.contentMarkdown, tpl!.filename),
      version: tpl!.versionLabel,
    })

    expect(buf.byteLength).toBeGreaterThanOrEqual(30 * 1024)
    const zip = await JSZip.loadAsync(buf)
    const docXml = await zip.file('word/document.xml')?.async('string')
    expect(docXml).toBeTruthy()

    expect(docXml).toContain('<w:titlePg')
    expect(docXml).toContain('EFEBF7')
    expect(docXml).toContain('三甲医院全栈信创基础平台建设技术方案')
    for (let ch = 1; ch <= 8; ch += 1) {
      expect(docXml).toContain(`第${ch}章`)
    }
    expect(docXml).toContain('评分响应矩阵')
    expect(docXml).toContain('技术规格偏离表')
    expect(docXml).toContain('商务条款偏离表')
    expect(docXml).toContain('拟投入核心人员配置表')
    expect(docXml).toContain('拟投入主要测试验证设备')
    assertAllTablesProportional9026(docXml!, 'case-hospital-xinchuang')
  })

  it('validates all 8 STARTER_TEMPLATES for customer-safe terminology, 8-chapter depth, placeholders & valid >= 30KB .docx export', async () => {
    const { STARTER_TEMPLATES, countTemplatePlaceholders } = await loadStarterTemplates()
    expect(STARTER_TEMPLATES).toHaveLength(8)

    for (const tpl of STARTER_TEMPLATES) {
      for (const badTerm of FORBIDDEN_CUSTOMER_TERMS) {
        expect(tpl.contentMarkdown, `${tpl.id} contentMarkdown`).not.toContain(badTerm)
        expect(tpl.openingMessage, `${tpl.id} openingMessage`).not.toContain(badTerm)
      }
      expect(countTemplatePlaceholders(tpl.contentMarkdown), `${tpl.id} placeholders`).toBeGreaterThanOrEqual(30)
      expect(tpl.contentMarkdown).toContain('<!-- cover:start -->')
      expect(tpl.contentMarkdown).toContain('<!-- cover:end -->')
      expect(tpl.contentMarkdown).toContain('<!-- pagebreak -->')
      expect(tpl.contentMarkdown).toContain('评分响应矩阵')
      expect(tpl.contentMarkdown).toContain('偏离表')

      const buf = await markdownToDocxBuffer({
        markdown: tpl.contentMarkdown,
        title: tpl.title,
        version: tpl.versionLabel,
      })
      expect(buf.byteLength, `${tpl.id} .docx size`).toBeGreaterThanOrEqual(30 * 1024)

      const zip = await JSZip.loadAsync(buf)
      const docXml = await zip.file('word/document.xml')?.async('string')
      expect(docXml).toBeTruthy()
      assertAllTablesProportional9026(docXml!, tpl.id)
    }
  })

  it('computes proportional column widths strictly summing to 9026 twips and handles explicit pagebreak markers without breaking short docs', async () => {
    // 7-column scoring matrix width allocation: narrow code/score columns < wide narrative columns
    const widths = computeProportionalColumnWidths(
      ['评分条款编号', '评审维度与分值', '招标评分细则摘要', '我方响应方案要点', '响应章节定位', '佐证材料编号', '自评得分'],
      [['PF-01', '运维方案（10分）', '结合园区现状精准分析重难点并提出量化指标', '识别3大痛点并给出99.95%可用率等目标', '第1章', '附件A-01', '10']],
      7,
    )
    expect(widths.reduce((a, b) => a + b, 0)).toBe(CONTENT_WIDTH_TWIPS)
    expect(widths[2]!).toBeGreaterThan(widths[0]!)
    expect(widths[3]!).toBeGreaterThan(widths[6]!)

    // Short document without 第N章 keeps natural flow without stray page breaks, yet honors ---pagebreak---
    const shortDoc = await markdownToDocxBuffer({
      markdown: '# 短文档标题\n\n第一页内容。\n\n---pagebreak---\n\n第二页内容。\n\n| 编号 | 说明 |\n| --- | --- |\n| 1 | 正常表 |\n',
      title: '短文档标题',
    })
    const shortZip = await JSZip.loadAsync(shortDoc)
    const shortXml = await shortZip.file('word/document.xml')?.async('string')
    expect(shortXml).toContain('<w:titlePg')
    expect(shortXml).toContain('EFEBF7')
    const pbCount = (shortXml!.match(/<w:pageBreakBefore\b/g) ?? []).length
    expect(pbCount).toBe(1)
    assertAllTablesProportional9026(shortXml!, 'shortDoc')
  })
})
