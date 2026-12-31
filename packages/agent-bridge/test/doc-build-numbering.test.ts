// Cross-Engine DOCX Numbering Root-Fix Contract Tests for `container_doc_build`:
//   - Zero `<w:numPr>` in `word/document.xml` across ordered, unordered, nested, mixed, and task lists
//   - Multiple separate ordered lists reset cleanly to `1.` and honor custom `start` numbers
//   - 3-level nested ordered lists (`1.`, `1.1 `, `1.1.1 `) + orphan level-1/2 guard (NEVER `0.1`)
//   - Mixed nested ordered + unordered + GFM task lists (`•`, `◦`, `▪`, `☑`, `☐`)
//   - Duplicate-number guard prevents `1. 1、`, `2. （1）`, `3. (2)`, `4. 一、`
//   - Reference template `word/styles.xml` inheritance strips `<w:numPr>` from `Heading1..4`
//     while preserving `<w:outlineLvl w:val="0..3"/>` and valid OOXML.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseMarkdownToAst,
  runSandboxDocBuild,
  runSandboxOfficeExtract,
  type MarkdownListBlock,
} from '../src/index.ts'
import { sanitizeTemplateStylesXml } from '../src/doc-build/template-inherit.ts'
import { extractParagraphXmlText } from '../src/office-extract/shared.ts'
import {
  firstChildElement,
  getAttr,
  parseXmlDocument,
  readZipEntries,
  writeZipEntries,
  xmlLocalName,
  type XmlElement,
} from '../src/ooxml-zip-xml.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function extractBodyParagraphs(docXml: string): XmlElement[] {
  const body = firstChildElement(parseXmlDocument(docXml), 'body')
  if (!body) throw new Error('missing <w:body>')
  return body.children.filter(
    (c): c is XmlElement => c.kind === 'element' && xmlLocalName(c.name) === 'p',
  )
}

function extractBodyTexts(docXml: string): string[] {
  return extractBodyParagraphs(docXml).map((p) => extractParagraphXmlText(p))
}

describe('DOCX Cross-Engine Numbering Root-Fix (container_doc_build)', () => {
  it('resets multiple separate ordered lists cleanly to 1., honors custom start, and emits ZERO <w:numPr>', async () => {
    const sandboxDir = await makeTempDir('ar-doc-num-reset-')
    const md = [
      '# 第一章 独立列表 A',
      '',
      '1. 需求调研',
      '2. 方案评审',
      '',
      '# 第二章 独立列表 B',
      '',
      '1. 架构冻结',
      '2. 灰度上线',
      '',
      '# 第三章 自定义起始编号',
      '',
      '3. 第三阶段联调',
      '4. 第四阶段验收',
      '   1. 压测报告复核',
      '   2. 等保测评归档',
    ].join('\n')

    const ast = parseMarkdownToAst(md)
    const listBlocks = ast.blocks.filter((b): b is MarkdownListBlock => b.kind === 'list')
    expect(listBlocks).toHaveLength(3)
    expect(listBlocks[0]!.start).toBe(1)
    expect(listBlocks[1]!.start).toBe(1)
    expect(listBlocks[2]!.start).toBe(3)

    const res = await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'out/reset.docx',
      preset: 'corporate_blue',
    })
    expect(res.built).toBe(true)

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out/reset.docx')))
    const entryMap = new Map(entries.map((e) => [e.name, e.data]))
    for (const e of entries) {
      if (e.name.endsWith('.xml') || e.name.endsWith('.rels')) {
        expect(() => parseXmlDocument(e.data.toString('utf8')), e.name).not.toThrow()
      }
    }

    const docXml = entryMap.get('word/document.xml')!.toString('utf8')
    expect(docXml).not.toContain('<w:numPr')

    const texts = extractBodyTexts(docXml)
    expect(texts).toContain('1. 需求调研')
    expect(texts).toContain('2. 方案评审')
    expect(texts).toContain('1. 架构冻结')
    expect(texts).toContain('2. 灰度上线')
    expect(texts).toContain('3. 第三阶段联调')
    expect(texts).toContain('4. 第四阶段验收')
    expect(texts).toContain('4.1 压测报告复核')
    expect(texts).toContain('4.2 等保测评归档')
    expect(texts.join('\n')).not.toContain('0.1')
  })

  it('renders 3-level nested ordered lists (1., 1.1, 1.1.1) and orphan level-1/2 edge cases without EVER producing 0.1', async () => {
    const sandboxDir = await makeTempDir('ar-doc-num-nested-')
    const md = [
      '# 多级嵌套编号测试',
      '',
      '1. 一级章节一',
      '   1. 二级要点一',
      '      1. 三级细则一',
      '      2. 三级细则二',
      '   2. 二级要点二',
      '2. 一级章节二',
      '   1. 二级要点重启',
      '',
      '## 孤立缩进边界场景',
      '',
      '  1. 孤立二级项一',
      '  2. 孤立二级项二',
      '    1. 孤立三级项一',
    ].join('\n')

    await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'out/nested.docx',
      preset: 'clean_modern',
    })

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out/nested.docx')))
    const docXml = entries.find((e) => e.name === 'word/document.xml')!.data.toString('utf8')
    expect(docXml).not.toContain('<w:numPr')

    const texts = extractBodyTexts(docXml)
    expect(texts).toContain('1. 一级章节一')
    expect(texts).toContain('1.1 二级要点一')
    expect(texts).toContain('1.1.1 三级细则一')
    expect(texts).toContain('1.1.2 三级细则二')
    expect(texts).toContain('1.2 二级要点二')
    expect(texts).toContain('2. 一级章节二')
    expect(texts).toContain('2.1 二级要点重启')

    // Orphan level-1/2 defaults c0=1 instead of 0 -> 1.1, 1.2, 1.2.1 (NEVER 0.1!)
    expect(texts).toContain('1.1 孤立二级项一')
    expect(texts).toContain('1.2 孤立二级项二')
    expect(texts).toContain('1.2.1 孤立三级项一')
    expect(texts.join('\n')).not.toMatch(/\b0\.\d/)
  })

  it('renders mixed nested ordered + bullet + GFM task lists accurately in a single list block', async () => {
    const sandboxDir = await makeTempDir('ar-doc-num-mixed-')
    const md = [
      '# 混合嵌套与任务清单',
      '',
      '1. 主流程一：环境准备',
      '   - 完成机房网络开通',
      '     - 配置专线白名单',
      '   - 完成堡垒机授权',
      '2. 主流程二：上线校验',
      '   1. 核心接口冒烟',
      '   2. 监控告警确认',
      '',
      '- [x] 架构评审已签字',
      '- [ ] 等保材料待盖章',
      '  - [X] 三级测评合同已归档',
    ].join('\n')

    const ast = parseMarkdownToAst(md)
    const lists = ast.blocks.filter((b): b is MarkdownListBlock => b.kind === 'list')
    expect(lists).toHaveLength(2)
    // First list stays ONE block preserving per-item ordered flags across mixed nesting!
    expect(lists[0]!.items.map((it) => ({ level: it.level, ordered: it.ordered }))).toEqual([
      { level: 0, ordered: true },
      { level: 1, ordered: false },
      { level: 2, ordered: false },
      { level: 1, ordered: false },
      { level: 0, ordered: true },
      { level: 1, ordered: true },
      { level: 1, ordered: true },
    ])
    expect(lists[1]!.items.map((it) => it.task)).toEqual([
      { checked: true },
      { checked: false },
      { checked: true },
    ])

    await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'out/mixed.docx',
      preset: 'corporate_blue',
    })

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out/mixed.docx')))
    const docXml = entries.find((e) => e.name === 'word/document.xml')!.data.toString('utf8')
    expect(docXml).not.toContain('<w:numPr')

    const texts = extractBodyTexts(docXml)
    expect(texts).toContain('1. 主流程一：环境准备')
    expect(texts).toContain('◦  完成机房网络开通')
    expect(texts).toContain('▪  配置专线白名单')
    expect(texts).toContain('◦  完成堡垒机授权')
    expect(texts).toContain('2. 主流程二：上线校验')
    expect(texts).toContain('2.1 核心接口冒烟')
    expect(texts).toContain('2.2 监控告警确认')
    expect(texts).toContain('☑  架构评审已签字')
    expect(texts).toContain('☐  等保材料待盖章')
    expect(texts).toContain('☑  三级测评合同已归档')
    expect(texts.join('\n')).not.toContain('[x]')
    expect(texts.join('\n')).not.toContain('[ ]')
  })

  it('guards against double-numbering explicit Chinese/numeric markers (1、 / （1） / (2) / 一、 / bold)', async () => {
    const sandboxDir = await makeTempDir('ar-doc-num-dedup-')
    const md = [
      '# 防重复序号测试',
      '',
      '1. 1、项目总体建设目标',
      '2. **2、加粗显式序号条款**',
      '3. （1）全角括号序号项',
      '4. (2) 半角括号序号项',
      '5. 一、中文顿号大项',
      '6. 普通有序列表条目应保留编号',
    ].join('\n')

    await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'out/dedup.docx',
      preset: 'gov_formal',
    })

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out/dedup.docx')))
    const docXml = entries.find((e) => e.name === 'word/document.xml')!.data.toString('utf8')
    expect(docXml).not.toContain('<w:numPr')

    const texts = extractBodyTexts(docXml)
    expect(texts).toContain('1、项目总体建设目标')
    expect(texts).toContain('2、加粗显式序号条款')
    expect(texts).toContain('（1）全角括号序号项')
    expect(texts).toContain('(2) 半角括号序号项')
    expect(texts).toContain('一、中文顿号大项')
    expect(texts).toContain('6. 普通有序列表条目应保留编号')

    const joined = texts.join('\n')
    expect(joined).not.toContain('1. 1、')
    expect(joined).not.toContain('2. 2、')
    expect(joined).not.toContain('3. （1）')
    expect(joined).not.toContain('4. (2)')
    expect(joined).not.toContain('5. 一、')
  })

  it('strips <w:numPr> from Heading1..4 styles when inheriting reference template word/styles.xml while preserving <w:outlineLvl>', async () => {
    const sandboxDir = await makeTempDir('ar-doc-tpl-styles-')
    await mkdir(path.join(sandboxDir, 'templates'), { recursive: true })

    const pollutedTemplateStyles =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading1">' +
      '  <w:name w:val="heading 1"/>' +
      '  <w:pPr><w:keepNext/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="9"/></w:numPr><w:outlineLvl w:val="0"/></w:pPr>' +
      '  <w:rPr><w:color w:val="8B0000"/></w:rPr>' +
      '</w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading2">' +
      '  <w:name w:val="heading 2"/>' +
      '  <w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="9"/></w:numPr></w:pPr>' +
      '  <w:rPr><w:color w:val="003366"/></w:rPr>' +
      '</w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading3">' +
      '  <w:name w:val="标题 3"/>' +
      '  <w:pPr><w:numPr/><w:outlineLvl w:val="2"/></w:pPr>' +
      '</w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading4">' +
      '  <w:name w:val="heading 4"/>' +
      '  <w:pPr><w:numPr><w:ilvl w:val="3"/><w:numId w:val="9"/></w:numPr><w:outlineLvl w:val="3"/></w:pPr>' +
      '</w:style>' +
      '</w:styles>'

    // Unit-level proof on sanitizeTemplateStylesXml
    const sanitizedDirect = sanitizeTemplateStylesXml(pollutedTemplateStyles)
    expect(sanitizedDirect).not.toContain('<w:numPr')
    expect(sanitizedDirect).toContain('<w:outlineLvl w:val="0"/>')
    expect(sanitizedDirect).toContain('<w:outlineLvl w:val="1"/>') // auto-restored on Heading2!
    expect(sanitizedDirect).toContain('<w:outlineLvl w:val="2"/>')
    expect(sanitizedDirect).toContain('<w:outlineLvl w:val="3"/>')

    // End-to-end build inheriting this template .docx
    const tplBuf = writeZipEntries([
      {
        name: 'word/document.xml',
        data: Buffer.from(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>',
          'utf8',
        ),
      },
      { name: 'word/styles.xml', data: Buffer.from(pollutedTemplateStyles, 'utf8') },
      {
        name: 'word/numbering.xml',
        data: Buffer.from(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="9"/></w:numbering>',
          'utf8',
        ),
      },
    ])
    await writeFile(path.join(sandboxDir, 'templates/polluted-headings.docx'), tplBuf)

    const res = await runSandboxDocBuild({
      sandboxDir,
      markdown: [
        '# 第一章 项目概况',
        '## 1.1 建设背景',
        '### 1.1.1 核心痛点',
        '#### 关键约束说明',
        '',
        '1. 规范交付',
        '2. 确定性编号',
      ].join('\n'),
      outputPath: 'out/clean-from-template.docx',
      referenceTemplatePath: 'templates/polluted-headings.docx',
    })
    expect(res.built).toBe(true)

    const outEntries = readZipEntries(
      await readFile(path.join(sandboxDir, 'out/clean-from-template.docx')),
    )
    const entryMap = new Map(outEntries.map((e) => [e.name, e.data]))
    for (const e of outEntries) {
      if (e.name.endsWith('.xml') || e.name.endsWith('.rels')) {
        expect(() => parseXmlDocument(e.data.toString('utf8')), e.name).not.toThrow()
      }
    }

    const stylesXml = entryMap.get('word/styles.xml')!.toString('utf8')
    const docXml = entryMap.get('word/document.xml')!.toString('utf8')
    const numXml = entryMap.get('word/numbering.xml')!.toString('utf8')

    // Template brand heading colors preserved, ALL <w:numPr> stripped, ALL <w:outlineLvl> intact!
    expect(stylesXml).toContain('8B0000')
    expect(stylesXml).toContain('003366')
    expect(stylesXml).not.toContain('<w:numPr')
    expect(stylesXml).toContain('<w:outlineLvl w:val="0"/>')
    expect(stylesXml).toContain('<w:outlineLvl w:val="1"/>')
    expect(stylesXml).toContain('<w:outlineLvl w:val="2"/>')
    expect(stylesXml).toContain('<w:outlineLvl w:val="3"/>')
    // Missing preset styles (e.g. CodeBlock, Quote) were cleanly merged in
    expect(stylesXml).toContain('w:styleId="CodeBlock"')
    expect(stylesXml).toContain('w:styleId="Quote"')

    // Zero <w:numPr> in word/document.xml, and polluted numbering.xml was NOT copied from template
    expect(docXml).not.toContain('<w:numPr')
    expect(numXml).not.toContain('abstractNumId="9"')

    // Headings in document.xml retain <w:outlineLvl> and round-trip cleanly via office-extract
    for (const lvl of ['0', '1', '2', '3']) {
      expect(docXml).toContain(`<w:outlineLvl w:val="${lvl}"/>`)
    }
    const extracted = await runSandboxOfficeExtract({
      sandboxDir,
      filePath: 'out/clean-from-template.docx',
    })
    expect(extracted.format).toBe('docx')
    if (extracted.format !== 'docx') throw new Error('expected docx')
    expect(extracted.outline.map((o) => `${o.level}:${o.text}`)).toEqual([
      '1:第一章 项目概况',
      '2:1.1 建设背景',
      '3:1.1.1 核心痛点',
      '4:关键约束说明',
    ])
  })
})
