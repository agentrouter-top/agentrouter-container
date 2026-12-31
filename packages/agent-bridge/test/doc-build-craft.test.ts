// Executive Consulting Craft & Hardening Verification Suite for `container_doc_build`:
//   - Executive KPI/Summary Callout Cards (`NOTE`, `IMPORTANT`, `SUMMARY`, `TIP`, `WARNING`, `CAUTION`)
//   - CJK-Aware Table Column-Width Engine + real OOXML `<w:br/>` line breaks
//   - Boardroom Cover Page (tab-stop bordered 2-col metadata card, zero `<w:tbl>`), Visual Dividers,
//     and disciplined `<w:widowControl/>` + `<w:keepLines/>` + `<w:keepNext/>` across all 3 presets
//   - XML 1.0 control-char sanitization, HTML comment stripping, ordered-list numId restart,
//     escaped-bracket image alt parsing, 1-dash GFM tables, and GB/T 9704 `gov_formal` calibration.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeTableColWidthsTwips,
  measureVisualLineUnits,
  parseMarkdownToAst,
  runSandboxDocBuild,
  runSandboxOfficeExtract,
  type DocBuildPreset,
  type MarkdownTableBlock,
} from '../src/index.ts'
import { getCalloutPalette } from '../src/doc-build/ooxml-callout.ts'
import { extractParagraphXmlText } from '../src/office-extract/shared.ts'
import {
  childElements,
  firstChildElement,
  getAttr,
  parseXmlDocument,
  readZipEntries,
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
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

function buildExecutiveConsultingMarkdown(): string {
  return [
    '---',
    'title: 2026年度集团数字化转型战略规划',
    'subtitle: 核心指标、治理路线与实施保障方案',
    'organization: 启明战略咨询研究院',
    'author: 数字化转型合伙人团队',
    'date: 2026-12-29',
    'version: v3.0',
    'documentNo: QMC-STRAT-2026-018',
    '---',
    '',
    '# 第一章 执行摘要与核心发现',
    '',
    '> [!summary] 董事会执行摘要',
    '> - 核心交易链路可用率目标提升至 **99.99%**，端到端时延降至 `<= 120ms`',
    '> - 年度算力与运维总成本预计下降 *18.5%*，详见[财务测算模型](https://agentrouter.top/finance)',
    '>',
    '> 本期规划聚焦双活底座、数据治理与安全合规三大抓手，实现确定性交付。',
    '',
    '> [!NOTE]',
    '> 所有核心指标均以 2026 年 Q3 生产审计基线为基准口径。',
    '',
    '> [!IMPORTANT] 治理边界与强制约束',
    '> 未通过全链路压测与回滚演练的变更严禁进入生产窗口。',
    '',
    '> [!tip]',
    '> 建议优先在华东节点完成灰度验证后再推广至全国骨干网。',
    '',
    '> [!Warning]',
    '> 跨区同步带宽峰值可能触及 85% 警戒水位，需提前完成链路扩容。',
    '',
    '> [!caution] 严禁跳过变更审批',
    '> 涉及核心账务库结构变更必须双人复核并留存回滚脚本。',
    '',
    '---',
    '',
    '## 1.1 关键行动项与指标追踪',
    '',
    '| ID | 截止日期 | 达标率 | 实施阶段 | 核心建设任务与风险缓解详细说明 |',
    '| :---: | :---: | ---: | :--- | :--- |',
    '| 1 | 2026-12-29 | **99.99%** | 阶段一<br/>灰度试点 | 完成核心微服务集群双活接入网关改造，建立全链路自动化混沌压测基线与分钟级确定性回滚预案，确保交易零中断。 |',
    '| 2 | 2027-01-15 | `100.0%` | 阶段二 <br> 全面推广 | 构建跨地域多活数据库同步复制可观测大盘，覆盖秒级告警、自动熔断隔离以及字面量 `<br/>` 规范审计检查。 |',
    '',
    '***',
    '',
    '## 1.2 落地保障机制',
    '',
    '本阶段同步建立周度例会与红黄灯预警机制，确保关键路径里程碑按期兑现。',
    '',
    '- 设立跨部门联合推进工作组',
    '  - 架构委员会负责技术方案评审',
    '',
    '___',
    '',
    '```ts',
    'export function isSlaMet(availabilityPct: number, p99Ms: number): boolean {',
    '  return availabilityPct >= 99.99 && p99Ms <= 120',
    '}',
    '```',
    '',
  ].join('\n')
}

function getBodyChildren(docXml: string): XmlElement[] {
  const body = firstChildElement(parseXmlDocument(docXml), 'body')
  if (!body) throw new Error('missing <w:body>')
  return body.children.filter((c): c is XmlElement => c.kind === 'element')
}

describe('Executive Consulting Craft Upgrades (container_doc_build)', () => {
  it('parses all 6 case-insensitive callouts, dividers, <br/> breaks, escaped image brackets, 1-dash tables, and strips HTML comments', () => {
    const ast = parseMarkdownToAst(buildExecutiveConsultingMarkdown(), { hrAsPageBreak: false })

    const callouts = ast.blocks.filter((b) => b.kind === 'callout')
    expect(callouts.map((c) => c.calloutType)).toEqual([
      'summary',
      'note',
      'important',
      'tip',
      'warning',
      'caution',
    ])
    expect(callouts[0]!.title).toBe('董事会执行摘要')
    expect(callouts[0]!.paragraphs).toHaveLength(3)
    expect(callouts[1]!.title).toBeUndefined()
    expect(callouts[2]!.title).toBe('治理边界与强制约束')
    expect(callouts[5]!.title).toBe('严禁跳过变更审批')
    expect(ast.blocks.filter((b) => b.kind === 'divider')).toHaveLength(3)

    const astPb = parseMarkdownToAst(buildExecutiveConsultingMarkdown(), { hrAsPageBreak: true })
    expect(astPb.blocks.filter((b) => b.kind === 'pagebreak')).toHaveLength(3)
    expect(astPb.blocks.filter((b) => b.kind === 'divider')).toHaveLength(0)

    const table = ast.blocks.find((b): b is MarkdownTableBlock => b.kind === 'table')!
    expect(table.rows[0]![3]!.some((r) => r.kind === 'break')).toBe(true)
    expect(table.rows[1]![3]!.some((r) => r.kind === 'break')).toBe(true)
    expect(table.rows[1]![4]!.some((r) => r.kind === 'text' && r.code && r.text === '<br/>')).toBe(true)

    // HTML comments stripped, escaped brackets in image alt unescaped, 1-dash GFM separator accepted
    const edgeAst = parseMarkdownToAst([
      '<!-- cover:start -->',
      '<!-- multi-line',
      '     comment -->',
      '![系统总体架构 \\[双活版\\]](diagrams/arch.svg)',
      '',
      '| A | B |',
      '| - | -: |',
      '| 1 | 2 |',
    ].join('\n'))
    expect(edgeAst.blocks).toHaveLength(2)
    expect(edgeAst.blocks[0]).toEqual({ kind: 'image', alt: '系统总体架构 [双活版]', src: 'diagrams/arch.svg' })
    expect(edgeAst.blocks[1]!.kind).toBe('table')
  })

  it('computes CJK-aware table widths with tight ID/date/metric floors, uncapped prose width, and fair remainder split', () => {
    expect(measureVisualLineUnits('中文')).toBeCloseTo(4.0, 2)
    expect(measureVisualLineUnits('ii..')).toBeLessThan(measureVisualLineUnits('8888'))
    expect(measureVisualLineUnits('99.99%')).toBeGreaterThan(measureVisualLineUnits('ID'))

    const table = parseMarkdownToAst(buildExecutiveConsultingMarkdown()).blocks.find(
      (b): b is MarkdownTableBlock => b.kind === 'table',
    )!
    const contentWidth = 9026
    const widths = computeTableColWidthsTwips(table, contentWidth, 21)

    expect(widths).toHaveLength(5)
    expect(widths.reduce((a, b) => a + b, 0)).toBe(contentWidth)
    expect(widths[0]!).toBeLessThan(820)
    expect(widths[0]!).toBeGreaterThanOrEqual(520)
    expect(widths[1]!).toBeGreaterThanOrEqual(1350)
    expect(widths[2]!).toBeGreaterThanOrEqual(1050)
    expect(widths[4]!).toBeGreaterThan(Math.floor(contentWidth * 0.45))

    // Uncapped prose scaling: 85-CJK-char column clearly outweighs 20-CJK-char column (no 48-char cap)
    const uncappedTbl = parseMarkdownToAst([
      '| 序号 | 简要说明 | 完整技术架构与跨区域多活演进实施方案详细阐述 |',
      '| :---: | :--- | :--- |',
      `| 1 | ${'系统基础架构升级方案概览'.repeat(2)} | ${'完成核心微服务集群双活接入改造并构建全链路自动化压测容灾体系与确定性回滚机制确保生产核心交易零中断'.repeat(2)} |`,
    ].join('\n')).blocks[0] as MarkdownTableBlock
    const uWidths = computeTableColWidthsTwips(uncappedTbl, 9026, 21)
    expect(uWidths.reduce((a, b) => a + b, 0)).toBe(9026)
    expect(uWidths[0]!).toBeLessThan(860)
    expect(uWidths[2]!).toBeGreaterThan(uWidths[1]! * 1.55)

    // Fair remainder distribution: narrow rightmost ID column never absorbs leftover diff
    const rnTbl = parseMarkdownToAst([
      '| 详细方案说明 | 辅助描述 | ID |',
      '| :--- | :--- | :---: |',
      `| ${'核心业务系统多活容灾架构升级与全链路灰度发布实施规范详细描述文本内容'.repeat(2)} | 阶段性里程碑与验收交付物清单 | 1 |`,
    ].join('\n')).blocks[0] as MarkdownTableBlock
    const rnWidthsA = computeTableColWidthsTwips(rnTbl, 9027, 21)
    const rnWidthsB = computeTableColWidthsTwips(rnTbl, 9026, 21)
    expect(rnWidthsA.reduce((a, b) => a + b, 0)).toBe(9027)
    expect(rnWidthsA[2]!).toBeLessThan(700)
    expect(rnWidthsA[2]!).toBe(rnWidthsB[2]!)
    expect(rnWidthsA[0]! + rnWidthsA[1]!).toBe(rnWidthsB[0]! + rnWidthsB[1]! + 1)
  })

  it('renders executive callouts, boardroom cover card, dividers, <w:br/> table cells, and pagination craft across all 3 presets', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-craft-')
    const md = buildExecutiveConsultingMarkdown()

    const expectedMarkers: Record<
      DocBuildPreset,
      { coverFill: string; dividerVal: string; govBracket: boolean }
    > = {
      corporate_blue: { coverFill: '1B365D', dividerVal: 'single', govBracket: false },
      gov_formal: { coverFill: 'C00000', dividerVal: 'double', govBracket: true },
      clean_modern: { coverFill: 'F1F5F9', dividerVal: 'single', govBracket: false },
    }

    for (const preset of ['corporate_blue', 'gov_formal', 'clean_modern'] as const) {
      const outputPath = `deliverables/craft-${preset}.docx`
      const result = await runSandboxDocBuild({
        sandboxDir,
        markdown: md,
        outputPath,
        preset,
        cover: true,
        includeToc: true,
        hrAsPageBreak: false,
      })

      expect(Object.keys(result.stats).sort()).toEqual([
        'blockquotes', 'codeBlocks', 'diagrams', 'headings', 'lists', 'pageBreaks', 'paragraphs', 'tables',
      ])
      expect(result.stats).toEqual({
        headings: 3, paragraphs: 1, tables: 1, lists: 1, blockquotes: 6, codeBlocks: 1, diagrams: 0, pageBreaks: 2,
      })

      const entries = readZipEntries(await readFile(path.join(sandboxDir, outputPath)))
      const entryMap = new Map(entries.map((e) => [e.name, e.data]))
      for (const entry of entries) {
        if (entry.name.endsWith('.xml') || entry.name.endsWith('.rels')) {
          expect(() => parseXmlDocument(entry.data.toString('utf8')), entry.name).not.toThrow()
        }
      }

      const docXml = entryMap.get('word/document.xml')!.toString('utf8')
      const stylesXml = entryMap.get('word/styles.xml')!.toString('utf8')
      const relsXml = entryMap.get('word/_rels/document.xml.rels')!.toString('utf8')

      // Zero raw [!KIND] token leakage; cover accent band + tab-stop metadata card + callout frame
      expect(docXml).not.toMatch(/\[!(?:NOTE|IMPORTANT|SUMMARY|TIP|WARNING|CAUTION)\]/i)
      expect(docXml).toContain(expectedMarkers[preset].coverFill)
      expect(docXml).toContain('<w:tabs>')
      expect(docXml).toContain('<w:between w:val="single"')
      expect(docXml).toContain('QMC-STRAT-2026-018')
      expect(relsXml).toContain('https://agentrouter.top/finance')

      const summaryPalette = getCalloutPalette(preset, 'summary')
      const warningPalette = getCalloutPalette(preset, 'warning')
      expect(docXml).toContain(`w:fill="${summaryPalette.fill}"`)
      expect(docXml).toContain(`w:color="${summaryPalette.railColor}"`)
      expect(docXml).toContain(`w:fill="${warningPalette.fill}"`)

      // Visual section dividers + callout keepNext/keepLines + heading/code keepLines + list widowControl
      const bodyEls = getBodyChildren(docXml)
      const dividerPs = bodyEls.filter((el) => {
        if (xmlLocalName(el.name) !== 'p') return false
        const pPr = firstChildElement(el, 'pPr')
        const bottom = pPr ? firstChildElement(firstChildElement(pPr, 'pBdr') ?? pPr, 'bottom') : undefined
        const spacing = pPr ? firstChildElement(pPr, 'spacing') : undefined
        return (
          bottom !== undefined &&
          getAttr(bottom, 'val') === expectedMarkers[preset].dividerVal &&
          spacing !== undefined &&
          getAttr(spacing, 'lineRule') === 'exact' &&
          extractParagraphXmlText(el).trim() === ''
        )
      })
      expect(dividerPs.length).toBeGreaterThanOrEqual(3)
      expect(stylesXml).toContain('<w:pPrDefault><w:pPr><w:widowControl/>')

      const summaryParas = bodyEls.filter((el) => {
        if (xmlLocalName(el.name) !== 'p') return false
        const pPr = firstChildElement(el, 'pPr')
        const shd = pPr ? firstChildElement(pPr, 'shd') : undefined
        const pBdr = pPr ? firstChildElement(pPr, 'pBdr') : undefined
        const left = pBdr ? firstChildElement(pBdr, 'left') : undefined
        return shd !== undefined && getAttr(shd, 'fill') === summaryPalette.fill && left !== undefined && getAttr(left, 'sz') === '24'
      })
      expect(summaryParas).toHaveLength(4)
      for (let i = 0; i < summaryParas.length; i += 1) {
        const pPr = firstChildElement(summaryParas[i]!, 'pPr')!
        expect(firstChildElement(pPr, 'keepLines')).toBeDefined()
        if (i < summaryParas.length - 1) expect(firstChildElement(pPr, 'keepNext')).toBeDefined()
        else expect(firstChildElement(pPr, 'keepNext')).toBeUndefined()
      }
      expect(extractParagraphXmlText(summaryParas[0]!)).toContain(
        expectedMarkers[preset].govBracket ? '【董事会执行摘要】' : '董事会执行摘要',
      )

      const bodyTables = bodyEls.filter((el) => xmlLocalName(el.name) === 'tbl')
      expect(bodyTables).toHaveLength(1)
      expect(extractParagraphXmlText(childElements(bodyTables[0]!, 'tr')[1]!)).toContain('阶段一\n灰度试点')

      const keepLinePs = bodyEls.filter((el) => {
        const pPr = firstChildElement(el, 'pPr')
        const pStyle = pPr ? firstChildElement(pPr, 'pStyle') : undefined
        const st = pStyle ? getAttr(pStyle, 'val') : undefined
        return st === 'Heading1' || st === 'Heading2' || st === 'CodeBlock' || st === 'Title' || st === 'Subtitle'
      })
      expect(keepLinePs.length).toBeGreaterThanOrEqual(7)
      for (const el of keepLinePs) expect(firstChildElement(firstChildElement(el, 'pPr')!, 'keepLines')).toBeDefined()

      // Zero <w:numPr> in word/document.xml; list items use deterministic hanging <w:ind> + explicit markers
      expect(docXml).not.toContain('<w:numPr')
      const listPs = bodyEls.filter((el) => {
        if (xmlLocalName(el.name) !== 'p') return false
        const pPr = firstChildElement(el, 'pPr')
        const ind = pPr ? firstChildElement(pPr, 'ind') : undefined
        return ind !== undefined && getAttr(ind, 'hanging') !== undefined
      })
      expect(listPs).toHaveLength(2)
      for (const el of listPs) expect(firstChildElement(firstChildElement(el, 'pPr')!, 'widowControl')).toBeDefined()
      expect(extractParagraphXmlText(listPs[0]!)).toBe('•  设立跨部门联合推进工作组')
      expect(extractParagraphXmlText(listPs[1]!)).toBe('◦  架构委员会负责技术方案评审')

      // Round-trip proof via container_office_extract
      const extracted = await runSandboxOfficeExtract({ sandboxDir, filePath: outputPath, maxChars: 40_000 })
      expect(extracted.format).toBe('docx')
      if (extracted.format !== 'docx') throw new Error('expected docx')
      expect(extracted.tables).toHaveLength(1)
      expect(extracted.tables[0]!.rows[0]![3]).toBe('阶段一\n灰度试点')
      expect(extracted.tables[0]!.rows[1]![3]).toBe('阶段二\n全面推广')
      expect(extracted.tables[0]!.rows[1]![4]).toContain('<br/>')

      const allParaText = extracted.paragraphs.map((p) => p.text).join('\n')
      expect(allParaText).not.toMatch(/\[!(?:NOTE|IMPORTANT|SUMMARY|TIP|WARNING|CAUTION)\]/i)
      for (const needle of ['董事会执行摘要', '要点说明', '治理边界与强制约束', '实践建议', '风险警示', '严禁跳过变更审批', '编制单位\t启明战略咨询研究院', '编制日期\t2026-12-29']) {
        expect(allParaText).toContain(needle)
      }
    }

    const pbRes = await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'deliverables/craft-hr-pagebreak.docx',
      preset: 'corporate_blue',
      cover: true,
      includeToc: true,
      hrAsPageBreak: true,
    })
    expect(pbRes.stats.pageBreaks).toBe(5)
  })

  it('sanitizes XML 1.0 control chars, restarts per-section ordered lists, and calibrates gov_formal to GB/T 9704', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-hardening-')
    const md = [
      '<!-- cover:start -->',
      '# 第一章 起始清单',
      '',
      '正文包含\u0000非法\u000B控制\u001F字符测试。',
      '',
      '1. 第一章项一',
      '2. 第一章项二',
      '',
      '# 第二章 重启清单',
      '',
      '1. 第二章重新从一开始',
      '2. 第二章项二',
    ].join('\n')

    await runSandboxDocBuild({
      sandboxDir,
      markdown: md,
      outputPath: 'deliverables/gov-gb9704.docx',
      preset: 'gov_formal',
      cover: { title: '关于加强数字化治理工作的通知', documentNo: '国办发〔2026〕18号', date: '2026-12-29' },
    })

    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'deliverables/gov-gb9704.docx')))
    const entryMap = new Map(entries.map((e) => [e.name, e.data]))
    for (const e of entries) {
      if (e.name.endsWith('.xml') || e.name.endsWith('.rels')) {
        expect(() => parseXmlDocument(e.data.toString('utf8')), e.name).not.toThrow()
      }
    }

    const docXml = entryMap.get('word/document.xml')!.toString('utf8')
    const stylesXml = entryMap.get('word/styles.xml')!.toString('utf8')
    const numXml = entryMap.get('word/numbering.xml')!.toString('utf8')
    const footerXml = entryMap.get('word/footer1.xml')!.toString('utf8')

    expect(docXml).not.toContain('cover:start')
    expect(docXml).toContain('正文包含非法控制字符测试。')
    // Deterministic cross-engine explicit list numbering: ZERO <w:numPr>, clean per-section restart at 1.
    expect(docXml).not.toContain('<w:numPr')
    expect(numXml).toContain('<w:numbering')
    const listTexts = getBodyChildren(docXml)
      .filter((el) => {
        const pPr = firstChildElement(el, 'pPr')
        const ind = pPr ? firstChildElement(pPr, 'ind') : undefined
        return ind !== undefined && getAttr(ind, 'hanging') !== undefined
      })
      .map((el) => extractParagraphXmlText(el))
    expect(listTexts).toEqual([
      '1. 第一章项一',
      '2. 第一章项二',
      '1. 第二章重新从一开始',
      '2. 第二章项二',
    ])
    expect(stylesXml).toContain('<w:sz w:val="32"/>')
    expect(stylesXml).toContain('w:line="560" w:lineRule="exact"')
    expect(docXml).toContain('<w:ind w:firstLineChars="200"/>')
    expect(docXml).toContain('C00000')
    expect(footerXml).toContain('— ')
  })
})
