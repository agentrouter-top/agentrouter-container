// Regression hardening suite for Best-of-N Arena #1 winner (`container_doc_build`):
//   - 1..12 col multi-width twip-conservation invariant + 3-col compact & 8-col gov_formal prose ratios
//   - gov_formal GB/T 9704 explicit table (sz=21) & callout (sz=24/26) sizing + auto lineRule overrides
//   - Internal `#anchor` hyperlinks (w:anchor, zero TargetMode="External" rels)
//   - Inherited reference template `.emf`/`.wmf`/`.gif`/`.webp` OPC `[Content_Types].xml` defaults
//   - Lone UTF-16 surrogate & XML 1.0 control-char stripping (preserving valid surrogate pairs)
//   - Long-callout pagination cap (>3 paragraphs) & parent list-item keepNext
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseMarkdownToAst,
  runSandboxDocBuild,
  runSandboxOfficeExtract,
  type MarkdownTableBlock,
} from '../src/index.ts'
import { stripXmlControlChars } from '../src/doc-build/presets.ts'
import { computeTableColWidthsTwips } from '../src/doc-build/table-layout.ts'
import { parseXmlDocument, readZipEntries, writeZipEntries } from '../src/ooxml-zip-xml.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function firstTableFromMarkdown(md: string): MarkdownTableBlock {
  const ast = parseMarkdownToAst(md)
  const tbl = ast.blocks.find((b): b is MarkdownTableBlock => b.kind === 'table')
  if (!tbl) throw new Error('expected table block')
  return tbl
}

describe('doc-build Best-of-N hardening invariants', () => {
  it('conserves exact twip sums across 1..12 cols and balances 3-col compact & 8-col gov_formal tables', () => {
    const budgets = [6800, 8845, 9026, 13958]
    for (let cols = 1; cols <= 12; cols += 1) {
      const headers = Array.from({ length: cols }, (_, i) => (i === 0 ? '序号' : i === cols - 1 ? '详细实施方案与验收说明' : `指标${i}`))
      const sep = Array.from({ length: cols }, () => '---')
      const row = Array.from({ length: cols }, (_, i) =>
        i === 0 ? '1' : i === cols - 1 ? '全链路高可用多活部署与季度红蓝演练验证报告' : `99.${i}%`,
      )
      const tbl = firstTableFromMarkdown(`| ${headers.join(' | ')} |\n| ${sep.join(' | ')} |\n| ${row.join(' | ')} |\n`)
      for (const budget of budgets) {
        const widths = computeTableColWidthsTwips(tbl, budget, 21)
        expect(widths).toHaveLength(cols)
        expect(widths.reduce((a, b) => a + b, 0)).toBe(budget)
        expect(widths.every((w) => w > 0)).toBe(true)
      }
    }

    // Compact 3-col table distributes surplus smoothly without starving sibling compact columns
    const compact3 = firstTableFromMarkdown([
      '| 编号 | 金额(万元) | 状态 |',
      '| -- | --: | :-: |',
      '| 1 | 380.00 | 已通过 |',
      '| 2 | 125.50 | 待复核 |',
    ].join('\n'))
    const compactWidths = computeTableColWidthsTwips(compact3, 9026, 20)
    expect(compactWidths.reduce((a, b) => a + b, 0)).toBe(9026)
    expect(compactWidths[1]! / 9026).toBeLessThan(0.55)
    expect(compactWidths[0]! / 9026).toBeGreaterThan(0.18)

    // 8-col gov_formal stress table keeps wide CJK prose column well-proportioned (>= 17%)
    const dense8 = firstTableFromMarkdown([
      '| 序号 | 模块 | 阶段 | 负责人 | 工期 | 预算 | 验收交付物与质量标准说明 | 风险等级 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 1 | 双活网关 | 一期 | 张工 | 4周 | 120万 | 完成全链路灰度切流、双中心容灾压测报告与等保三级复测证明 | 中 |',
      '| 2 | 数据治理 | 二期 | 李工 | 6周 | 260万 | 建立统一主数据标准规范、血缘追踪看板及敏感字段脱敏审计台账 | 高 |',
    ].join('\n'))
    const govWidths = computeTableColWidthsTwips(dense8, 8845, 21)
    expect(govWidths.reduce((a, b) => a + b, 0)).toBe(8845)
    expect(govWidths[6]! / 8845).toBeGreaterThanOrEqual(0.17)
    expect(govWidths[0]!).toBeLessThan(govWidths[6]!)
  })

  it('calibrates gov_formal table/callout sizes, auto lineRule overrides, long-callout pagination & list keepNext', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-gov-hard-')
    const md = [
      '# 一、项目总体说明',
      '',
      '> [!IMPORTANT] 实质性响应条款',
      '> 第1条：全链路核心节点双活容灾。',
      '>',
      '> 第2条：交付源码与部署脚本完整移交。',
      '>',
      '> 第3条：提供三年原厂7x24小时质保。',
      '>',
      '> 第4条：验收前完成第三方安全渗透测试。',
      '',
      '| 序号 | 评审项 | 响应说明 |',
      '| -- | -- | -- |',
      '| 1 | 架构可靠性 | 支持跨机房自动故障切换与分钟级RTO |',
      '',
      '- 一级建设任务',
      '  - 二级细化子项',
      '- 独立收口任务',
      '',
    ].join('\n')

    const res = await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'out/gov-hard.docx',
      preset: 'gov_formal',
      includeToc: true,
    })
    expect(res.built).toBe(true)

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out/gov-hard.docx')))
    const entryMap = new Map(entries.map((e) => [e.name, e.data]))
    for (const e of entries) {
      if (e.name.endsWith('.xml') || e.name.endsWith('.rels')) {
        expect(() => parseXmlDocument(e.data.toString('utf8')), e.name).not.toThrow()
      }
    }

    const stylesXml = entryMap.get('word/styles.xml')!.toString('utf8')
    expect(stylesXml).toMatch(/styleId="Caption"[\s\S]*?w:line="260" w:lineRule="auto"/)
    expect(stylesXml).toMatch(/styleId="Quote"[\s\S]*?w:line="280" w:lineRule="auto"/)
    expect(stylesXml).toMatch(/styleId="TOCHeading"[\s\S]*?w:line="280" w:lineRule="auto"/)
    expect(stylesXml).toMatch(/styleId="TOC1"[\s\S]*?w:line="280" w:lineRule="auto"/)

    const docXml = entryMap.get('word/document.xml')!.toString('utf8')
    // gov_formal table explicitly uses sz="21" (五号) instead of inheriting 16pt body sz="32"
    expect(docXml).toMatch(/<w:tbl>[\s\S]*?<w:sz w:val="21"\/>/)
    // gov_formal callout header=26, body=24, and >3-paragraph body does NOT chain keepNext onto body lines
    expect(docXml).toContain('<w:sz w:val="26"/><w:szCs w:val="26"/>')
    expect(docXml).toContain('<w:sz w:val="24"/><w:szCs w:val="24"/>')
    expect(docXml).toMatch(/<w:pPr><w:keepLines\/><w:widowControl\/><w:pBdr>[\s\S]*?第1条/)
    // Parent list item preceding nested child gets <w:keepNext/> with hanging indent & ZERO <w:numPr>
    expect(docXml).not.toContain('<w:numPr')
    expect(docXml).toMatch(/<w:pPr><w:keepNext\/><w:keepLines\/><w:widowControl\/><w:spacing w:after="60"\/><w:ind w:left="420" w:hanging="240"\/><\/w:pPr>[\s\S]*?一级建设任务/)
    // Pure GB/T 9704 page-number footer (no footerText) omits top border
    const footerXml = entryMap.get('word/footer1.xml')!.toString('utf8')
    expect(footerXml).not.toContain('<w:pBdr>')
  })

  it('emits internal #anchor hyperlinks, .emf template content types, and strips lone UTF-16 surrogates', async () => {
    // Lone surrogates stripped while valid supplementary CJK Ext-B surrogate pair (𠀀 = U+20000) preserved
    const validPair = '\uD840\uDC00'
    const dirty = `合法${validPair}前缀\uD800中段\uDC00尾\x0B\x0C\x00`
    expect(stripXmlControlChars(dirty)).toBe(`合法${validPair}前缀中段尾`)

    const sandboxDir = await makeTempDir('ar-doc-build-hygiene-')
    await mkdir(path.join(sandboxDir, 'tpl'), { recursive: true })
    const tplBuf = writeZipEntries([
      {
        name: 'word/document.xml',
        data: Buffer.from(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>',
          'utf8',
        ),
      },
      { name: 'word/media/seal.emf', data: Buffer.from('FAKE_EMF_BYTES') },
    ])
    await writeFile(path.join(sandboxDir, 'tpl/seal-template.docx'), tplBuf)

    const md = [
      '# 第一章 导航验证',
      '',
      `跳转至[第二章验收](#chapter-2)或访问[官网](https://agentrouter.top)并测试${dirty}。`,
      '',
    ].join('\n')

    const res = await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'out/hygiene.docx',
      preset: 'corporate_blue',
      referenceTemplatePath: 'tpl/seal-template.docx',
    })
    expect(res.built).toBe(true)

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out/hygiene.docx')))
    const entryMap = new Map(entries.map((e) => [e.name, e.data]))
    const docXml = entryMap.get('word/document.xml')!.toString('utf8')
    const relsXml = entryMap.get('word/_rels/document.xml.rels')!.toString('utf8')
    const ctXml = entryMap.get('[Content_Types].xml')!.toString('utf8')

    expect(docXml).toContain('<w:hyperlink w:anchor="chapter-2">')
    expect(relsXml).not.toContain('Target="#chapter-2"')
    expect(relsXml).toContain('Target="https://agentrouter.top"')
    expect(ctXml).toContain('Extension="emf" ContentType="image/x-emf"')
    expect(entryMap.has('word/media/seal.emf')).toBe(true)

    const extracted = await runSandboxOfficeExtract({ sandboxDir, filePath: 'out/hygiene.docx' })
    expect(extracted.format).toBe('docx')
    if (extracted.format !== 'docx') throw new Error('expected docx')
    expect(extracted.paragraphs.map((p) => p.text).join('\n')).toContain(`合法${validPair}前缀中段尾`)
  })
})
