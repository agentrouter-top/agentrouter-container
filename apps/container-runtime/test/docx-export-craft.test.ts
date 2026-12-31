import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import {
  CONTENT_WIDTH_TWIPS,
  buildExportDocxFilename,
  computeProportionalColumnWidths,
  extractMarkdownTitle,
  isDocxFile,
  isMarkdownOrTextFile,
  markdownToDocxBuffer,
} from '../server/docx-export.ts'

async function renderToDocumentXml(markdown: string, title = '打印工艺测试文档'): Promise<string> {
  const buf = await markdownToDocxBuffer({ markdown, title, version: 'v1.0' })
  expect(buf[0]).toBe(0x50)
  expect(buf[1]).toBe(0x4b)
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('word/document.xml')?.async('string')
  expect(xml).toBeTruthy()
  return xml!
}

function extractPlainTextFromXml(docXml: string): string {
  return [...docXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)]
    .map((m) =>
      m[1]!
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&'),
    )
    .join('')
}

function assertAllTables9026(docXml: string): void {
  const tables = docXml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? []
  expect(tables.length).toBeGreaterThan(0)
  for (const tbl of tables) {
    const gridSum = [...tbl.matchAll(/<w:gridCol w:w="(\d+)"/g)].reduce((s, m) => s + Number(m[1]), 0)
    expect(gridSum).toBe(CONTENT_WIDTH_TWIPS)
    const rows = tbl.match(/<w:tr>[\s\S]*?<\/w:tr>/g) ?? []
    for (const row of rows) {
      const tcSum = [...row.matchAll(/<w:tcW\b[^>]*w:w="(\d+)"/g)].reduce((s, m) => s + Number(m[1]), 0)
      expect(tcSum).toBe(CONTENT_WIDTH_TWIPS)
    }
  }
}

describe('DOCX Print Craft: HTML breaks/formatting, comment stripping, GFM callouts & task checkboxes', () => {
  it('converts <br>/<br/>/<br /> in paragraphs and table cells to real OOXML <w:br/> breaks while preserving code spans', async () => {
    const md = [
      '# 运维交付说明',
      '',
      '第一行正文<br>第二行正文<br/>第三行正文<br />第四行正文<BR>第五行正文。',
      '',
      '保留代码片段中的 `<br>` 以及转义实体 &lt;br&gt; 与比较符号 a < b 和 <待替换>。',
      '',
      '| 序号 | 考核维度 | 具体响应要求 |',
      '| :---: | --- | --- |',
      '| 1 | 响应时效 | P1 级：15 分钟响应<br>P2 级：30 分钟响应<br/>P3 级：2 小时响应<br />全年 7×24 兜底 |',
    ].join('\n')

    const xml = await renderToDocumentXml(md)
    const plain = extractPlainTextFromXml(xml)

    // Real OOXML breaks emitted for all <br> variants (4 in paragraph + 3 in table cell = 7)
    const brCount = (xml.match(/<w:br\/>/g) ?? []).length
    expect(brCount).toBeGreaterThanOrEqual(7)

    expect(plain).toContain('第一行正文第二行正文第三行正文第四行正文第五行正文')
    expect(plain).toContain('P1 级：15 分钟响应P2 级：30 分钟响应P3 级：2 小时响应全年 7×24 兜底')
    expect(plain).not.toContain('<br/>')
    expect(plain).not.toContain('<br />')
    expect(plain).not.toContain('<BR>')
    expect(plain).toContain('<br>')
    expect(plain).toContain('a < b')
    expect(plain).toContain('<待替换>')
    assertAllTables9026(xml)
  })

  it('renders <sup>, <sub>, <u> cleanly, isolates unclosed tags, strips stray HTML comments & unsafe tags, and preserves code & pagebreaks', async () => {
    const md = [
      '# 技术指标与化学参数',
      '',
      '建筑面积 12,500 m<sup>2</sup>，冷却水成分 H<sub>2</sub>O 与 **CO<sub>2</sub> 减排**，<u>重要合规条款</u>与<u>**加粗下划线**</u>。',
      '',
      '<!-- inline hidden comment -->正文保留 `<!-- code-comment -->` <!-- multi',
      'line',
      'comment --><span class="badge">徽章文本</span><script>alert(1)</script>结尾&nbsp;词。',
      '',
      '未闭合标签测试：<u>仅本段下划线',
      '',
      '下一段正文不应被下划线污染。',
      '',
      '---pagebreak---',
      '',
      '<!-- standalone comment after pagebreak should not swallow page break -->',
      '',
      '第二页正文。',
      '',
      '```html',
      '<!-- fenced-comment-kept -->',
      '```',
    ].join('\n')

    const xml = await renderToDocumentXml(md)
    const plain = extractPlainTextFromXml(xml)

    expect(xml).toContain('<w:vertAlign w:val="superscript"/>')
    expect(xml).toContain('<w:vertAlign w:val="subscript"/>')
    expect(xml).toContain('<w:u w:val="single"/>')

    // Zero raw HTML tag or real comment leakage (inline & fenced code examples stay intact)
    expect(plain).not.toContain('<sup>')
    expect(plain).not.toContain('</sup>')
    expect(plain).not.toContain('<sub>')
    expect(plain).not.toContain('</sub>')
    expect(plain).not.toContain('<u>')
    expect(plain).not.toContain('</u>')
    expect(plain).not.toContain('<span')
    expect(plain).toContain('<!-- code-comment -->')
    expect(plain).toContain('<!-- fenced-comment-kept -->')
    expect(
      plain
        .replace('<!-- code-comment -->', '')
        .replace('<!-- fenced-comment-kept -->', ''),
    ).not.toContain('<!--')
    expect(plain).not.toContain('inline hidden comment')
    expect(plain).not.toContain('standalone comment')
    expect(plain).not.toContain('alert(1)')
    expect(plain).not.toContain('&nbsp;')

    expect(plain).toContain('12,500 m2')
    expect(plain).toContain('H2O')
    expect(plain).toContain('CO2 减排')
    expect(plain).toContain('重要合规条款')
    expect(plain).toContain('加粗下划线')
    expect(plain).toContain('徽章文本')
    expect(plain).toContain('结尾 词')

    const paragraphs = xml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) ?? []

    // Unclosed <u> in prior paragraph must NOT bleed into the next paragraph
    const nextPara = paragraphs.find((p) => p.includes('下一段正文不应被下划线污染'))
    expect(nextPara).toBeTruthy()
    expect(nextPara).not.toContain('<w:u ')

    // Page break before standalone comment still lands on "第二页正文"
    const page2Para = paragraphs.find((p) => p.includes('第二页正文'))
    expect(page2Para).toBeTruthy()
    expect(page2Para).toContain('<w:pageBreakBefore')
  })

  it('renders all 5 GFM alert callouts as calm porcelain tinted 9026-twip boxes with Chinese badges and zero [!TOKEN] leakage', async () => {
    const md = [
      '# 评审注意事项',
      '',
      '> [!NOTE]',
      '> 请核对所有附件页码与目录索引一致。',
      '',
      '> [!tip]',
      '> 优先使用共享空间中的标准资质原件扫描件。',
      '',
      '> [!IMPORTANT]',
      '> - [x] 核心团队社保已核验',
      '> - [ ] 法定代表人授权委托书待签章',
      '',
      '> [!WARNING] 废标红线',
      '> 投标文件正本必须逐页加盖公章。',
      '>',
      '> 响应指标不得出现负偏离。',
      '',
      '> [!CAUTION] 严禁在技术标正文中泄露商务报价金额。',
      '',
      '> 普通引用文本保持原有样式，不触发警示徽章。',
    ].join('\n')

    const xml = await renderToDocumentXml(md)
    const plain = extractPlainTextFromXml(xml)

    for (const rawMarker of ['[!NOTE]', '[!TIP]', '[!tip]', '[!IMPORTANT]', '[!WARNING]', '[!CAUTION]']) {
      expect(plain).not.toContain(rawMarker)
    }

    for (const label of ['提示', '建议', '重要', '注意', '警示']) {
      expect(plain).toContain(label)
    }
    expect(plain).toContain('废标红线')
    expect(plain).toContain('投标文件正本必须逐页加盖公章')
    expect(plain).toContain('响应指标不得出现负偏离')
    expect(plain).toContain('严禁在技术标正文中泄露商务报价金额')
    expect(plain).toContain('普通引用文本保持原有样式')

    for (const fill of ['F3F6FA', 'F2F8F5', 'F4F2FA', 'FBF7EE', 'FBF3F3', 'F6F5F9']) {
      expect(xml).toContain(fill)
    }
    for (const accent of ['4B6B9A', '3D7A68', '5B4D96', 'B47B2B', 'B04A4A']) {
      expect(xml).toContain(accent)
    }

    expect(plain).toContain('☑')
    expect(plain).toContain('☐')
    expect(plain).not.toContain('[x]')
    expect(plain).not.toContain('[ ]')

    const tables = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g) ?? []
    expect(tables).toHaveLength(5)
    assertAllTables9026(xml)
  })

  it('renders tight, loose, and nested GFM task lists with ☑ / ☐ and zero raw [x]/[X]/[ ] leakage', async () => {
    const md = [
      '# 交付自检清单',
      '',
      '- [x] 已完成 **封面与目录核对**',
      '- [ ] 待补齐财务审计报告',
      '  - [X] 近三年资产负债表已归档',
      '  - [ ] 现金流量表待扫描',
      '',
      '- [x] 宽松列表已完成项<br>含换行说明',
      '',
      '- [ ] 宽松列表待办项',
    ].join('\n')

    const xml = await renderToDocumentXml(md)
    const plain = extractPlainTextFromXml(xml)

    expect((plain.match(/☑/g) ?? []).length).toBe(3)
    expect((plain.match(/☐/g) ?? []).length).toBe(3)
    expect(plain).not.toContain('[x]')
    expect(plain).not.toContain('[X]')
    expect(plain).not.toContain('[ ]')
    expect(plain).toContain('已完成 封面与目录核对')
    expect(plain).toContain('近三年资产负债表已归档')
    expect(xml).toContain('<w:br/>')
  })

  it('renders hierarchical 3-level ordered lists, mixed nested lists, and guards against duplicate Chinese/numeric markers with ZERO <w:numPr>', async () => {
    const md = [
      '# 实施路线与清单',
      '',
      '1. 总体规划阶段',
      '   1. 现状调研分析',
      '      1. 机房资源盘点',
      '      2. 网络拓扑核查',
      '   2. 架构方案冻结',
      '2. 试点部署阶段',
      '   - 灰度集群搭建',
      '   - 压测基线校验',
      '',
      '## 章节二独立有序列表',
      '',
      '1. 第二章重新从一开始',
      '2. 1、显式数字顿号防重复',
      '3. （1）显式中文括号防重复',
      '4. (2) 显式英文括号防重复',
      '5. 一、显式中文序号防重复',
    ].join('\n')

    const xml = await renderToDocumentXml(md)
    expect(xml).not.toContain('<w:numPr')

    const paragraphs = (xml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) ?? []).map((p) =>
      extractPlainTextFromXml(p),
    )

    expect(paragraphs).toContain('1. 总体规划阶段')
    expect(paragraphs).toContain('1.1 现状调研分析')
    expect(paragraphs).toContain('1.1.1 机房资源盘点')
    expect(paragraphs).toContain('1.1.2 网络拓扑核查')
    expect(paragraphs).toContain('1.2 架构方案冻结')
    expect(paragraphs).toContain('2. 试点部署阶段')
    expect(paragraphs).toContain('◦  灰度集群搭建')
    expect(paragraphs).toContain('◦  压测基线校验')
    expect(paragraphs).toContain('1. 第二章重新从一开始')

    // Duplicate-number guard: none of these should be double-prefixed!
    expect(paragraphs).toContain('1、显式数字顿号防重复')
    expect(paragraphs).toContain('（1）显式中文括号防重复')
    expect(paragraphs).toContain('(2) 显式英文括号防重复')
    expect(paragraphs).toContain('一、显式中文序号防重复')
    const joined = paragraphs.join('\n')
    expect(joined).not.toContain('0.1')
    expect(joined).not.toContain('2. 1、')
    expect(joined).not.toContain('3. （1）')
    expect(joined).not.toContain('4. (2)')
    expect(joined).not.toContain('5. 一、')
  })

  it('preserves 100% of facade utility exports cleanly', () => {
    expect(CONTENT_WIDTH_TWIPS).toBe(9026)
    expect(isDocxFile('方案.docx')).toBe(true)
    expect(isDocxFile('方案.md')).toBe(false)
    expect(isMarkdownOrTextFile('方案.md')).toBe(true)
    expect(isMarkdownOrTextFile('方案.docx')).toBe(false)
    expect(buildExportDocxFilename('deliverables/智慧园区.md')).toBe('智慧园区.docx')
    expect(extractMarkdownTitle('# 智慧园区<u>技术标</u>\n正文', 'fallback.md')).toBe('智慧园区技术标')
    const widths = computeProportionalColumnWidths(['编号', '详细说明'], [['1', '一行<br>二行']], 2)
    expect(widths.reduce((a, b) => a + b, 0)).toBe(CONTENT_WIDTH_TWIPS)
  })
})
