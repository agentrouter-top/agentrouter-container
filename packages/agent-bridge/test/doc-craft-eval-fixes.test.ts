// Regression suite for Round-1 Eval Farm Document-Craft fixes:
//   1. Gantt SVG multi-row Chinese phase legend wrapping strictly inside canvas bounds
//   2. doc-assembler UTF-8 BOM frontmatter, nested CommonMark fences, fullwidth alt brackets -> doc_build SVG embed
//   3. xlsx-diff stripping CJK IME <rPh> phonetic ruby from <si> and <is>
//   4. docx-diff custom styles.xml headings, section reorder detection, nested tables/<w:sdt>/footnotes, and LCS row alignment
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  measureTextPx,
  renderDiagramSpec,
  runSandboxDocAssemble,
  runSandboxDocBuild,
  runSandboxDocDiff,
} from '../src/index.ts'
import { parseXmlDocument, writeZipEntries } from '../src/ooxml-zip-xml.ts'
import { diffDocxBuffers, extractDocxBlocks } from '../src/doc-diff/docx-diff.ts'
import { diffXlsxBuffers, extractXlsxSheets } from '../src/doc-diff/xlsx-diff.ts'

const tmpDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xuzhang-doc-craft-eval-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(async () => {
  while (tmpDirs.length > 0) await rm(tmpDirs.pop()!, { recursive: true, force: true })
})

function buildMinimalXlsx(sharedStringsXml: string, sheetXml: string): Buffer {
  return writeZipEntries([
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="预算表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      ),
    },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStringsXml) },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml) },
  ])
}

function buildMinimalDocx(opts: { bodyXml: string; stylesXml?: string; footnotesXml?: string }): Buffer {
  const entries = [
    {
      name: 'word/document.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${opts.bodyXml}</w:body></w:document>`,
      ),
    },
  ]
  if (opts.stylesXml) entries.push({ name: 'word/styles.xml', data: Buffer.from(opts.stylesXml) })
  if (opts.footnotesXml) entries.push({ name: 'word/footnotes.xml', data: Buffer.from(opts.footnotesXml) })
  return writeZipEntries(entries)
}

const wP = (text: string, styleId?: string) =>
  `<w:p>${styleId ? `<w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`

const wTbl = (rows: readonly (readonly string[])[]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc><w:p><w:r><w:t>${c}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`

describe('Round-1 Eval Farm Document-Craft Fixes', () => {
  it('1. Gantt SVG wraps multi-phase Chinese legends onto multiple rows inside canvas bounds', () => {
    const phases = [
      '第一阶段：需求调研与总体架构设计',
      '第二阶段：核心平台研发与数据中台对接',
      '第三阶段：等保三级合规测评与安全加固',
      '第四阶段：全链路性能压测与灾备演练',
      '第五阶段：试运行培训与历史数据割接',
      '第六阶段：项目竣工验收与驻场运维',
    ]
    const multi = renderDiagramSpec({
      type: 'gantt',
      title: '智慧园区数字化平台全周期实施甘特图',
      width: 1040,
      unit: 'week',
      tasks: phases.map((phase, idx) => ({
        id: `t${idx + 1}`,
        label: `里程碑任务 ${idx + 1}`,
        phase,
        start: idx * 2 + 1,
        duration: 2,
      })),
    })
    const single = renderDiagramSpec({
      type: 'gantt',
      title: '智慧园区数字化平台全周期实施甘特图',
      width: 1040,
      unit: 'week',
      tasks: phases.map((_, idx) => ({
        id: `s${idx + 1}`,
        label: `里程碑任务 ${idx + 1}`,
        phase: idx < 3 ? '研发阶段' : '交付阶段',
        start: idx * 2 + 1,
        duration: 2,
      })),
    })

    expect(() => parseXmlDocument(multi.svg)).not.toThrow()
    expect(multi.height).toBeGreaterThan(single.height)
    expect((multi.height - single.height) % 24).toBe(0)

    const swatches = [...multi.svg.matchAll(/<rect x="([^"]+)" y="([^"]+)" width="12" height="12" rx="3"/g)]
    expect(swatches.length).toBe(phases.length)
    const swatchYs = new Set<number>()
    for (const m of swatches) {
      const x = Number(m[1])
      swatchYs.add(Number(m[2]))
      expect(x).toBeGreaterThanOrEqual(36)
      expect(x + 12).toBeLessThanOrEqual(1040 - 36)
    }
    expect(swatchYs.size).toBeGreaterThanOrEqual(2)

    for (const phase of phases) {
      const esc = phase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const m = multi.svg.match(new RegExp(`<tspan x="([^"]+)"[^>]*>${esc}</tspan>`))
      expect(m, `missing legend text for ${phase}`).not.toBeNull()
      const x = Number(m![1])
      expect(x).toBeGreaterThanOrEqual(36)
      expect(x + measureTextPx(phase, 11.5, true)).toBeLessThanOrEqual(1040 - 36 + 2)
    }
  })

  it('2. doc-assembler strips BOM frontmatter, preserves nested fences, and embeds bracketed diagram titles cleanly in doc_build', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, 'sections'), { recursive: true })
    await mkdir(path.join(dir, 'diagrams'), { recursive: true })

    await writeFile(path.join(dir, 'facts.json'), '\uFEFF' + JSON.stringify({ budget: '480万元', sla: '99.95%' }))
    await writeFile(
      path.join(dir, 'diagrams/arch.diagram.json'),
        JSON.stringify({
          type: 'flowchart',
          title: '系统总体架构图 [一期]',
          direction: 'LR',
          nodes: [
            { id: 'a', label: '接入网关' },
            { id: 'b', label: '业务中台' },
          ],
          edges: [{ from: 'a', to: 'b', label: 'HTTPS' }],
        }),
    )
    await writeFile(
      path.join(dir, 'sections/01-overview.md'),
      [
        '\uFEFF---',
        'title: 项目总览',
        'author: 方案组',
        '---',
        '',
        '## 第一章 项目总体方案',
        '',
        '正式预算为 {{fact.budget}}，可用性目标 {{fact.sla}}。',
        '',
        '{{diagram:diagrams/arch.diagram.json}}',
        '',
        '````markdown',
        '```mermaid',
        'graph LR',
        '  A["{{fact.inside_backtick_fence}}"] --> B["ref://vault/missing-in-fence"]',
        '```',
        '{{diagram:diagrams/nonexistent-in-fence.diagram.json}}',
        '````',
        '',
        '~~~~text',
        '~~~',
        '示例模板：{{fact.inside_tilde_fence}}',
        '~~~',
        '~~~~',
        '',
        '代码块结束后继续插值：预算 {{fact.budget}}。',
      ].join('\n'),
    )
    await writeFile(
      path.join(dir, 'doc-project.json'),
      '\uFEFF' +
        JSON.stringify({
          title: '企业平台建设方案',
          factsFiles: ['facts.json'],
          sources: [{ id: 'ch1', path: 'sections/01-overview.md' }],
        }),
    )

    const assembled = await runSandboxDocAssemble({
      sandboxDir: dir,
      outputPath: 'deliverables/assembled.md',
      failOnUnresolvedFact: true,
      failOnMissingVaultRef: true,
      failOnMissingDiagram: true,
    })
    expect(assembled.ok).toBe(true)
    expect(assembled.errors).toEqual([])

    const md = await readFile(path.join(dir, 'deliverables/assembled.md'), 'utf8')
    expect(md).not.toContain('\uFEFF')
    expect(md).not.toContain('author: 方案组')
    expect(md).toContain('正式预算为 480万元，可用性目标 99.95%。')
    expect(md).toContain('{{fact.inside_backtick_fence}}')
    expect(md).toContain('{{fact.inside_tilde_fence}}')
    expect(md).toContain('代码块结束后继续插值：预算 480万元。')
    expect(md).toContain('![系统总体架构图 ［一期］](')
    expect(md).not.toContain('\\[一期\\]')

    const built = await runSandboxDocBuild({
      sandboxDir: dir,
      sourcePath: 'deliverables/assembled.md',
      outputPath: 'deliverables/proposal.docx',
      preset: 'corporate_blue',
    })
    expect(built.built).toBe(true)
    expect(built.stats.diagrams).toBeGreaterThanOrEqual(1)
    expect(built.embeddedMedia.length).toBeGreaterThanOrEqual(1)
  })

  it('3. xlsx-diff ignores Excel CJK IME <rPh> phonetic ruby in <si> and <is> cells', () => {
    const v1 = buildMinimalXlsx(
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">` +
        `<si><t>采购预算总表</t><rPh sb="0" eb="6"><t>CAIGOUYUSUAN</t></rPh><phoneticPr fontId="1" type="noConversion"/></si>` +
        `<si><r><t>核心</t></r><r><t>平台</t></r><rPh sb="0" eb="4"><t>HEXINPINGTAI</t></rPh></si>` +
        `<si><t>100万元</t><rPh sb="0" eb="2"><t>WANYUAN</t></rPh></si></sst>`,
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>一期报价</t><rPh sb="0" eb="4"><t>YIQIBAOJIA</t></rPh></is></c></row>` +
        `<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c></row></sheetData></worksheet>`,
    )
    const v2 = buildMinimalXlsx(
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">` +
        `<si><t>采购预算总表</t><rPh sb="0" eb="6"><t>DIFFERENT_PINYIN</t></rPh></si>` +
        `<si><r><t>核心</t></r><r><t>平台</t></r></si>` +
        `<si><t>125万元</t><rPh sb="0" eb="2"><t>WANYUAN</t></rPh></si></sst>`,
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>一期报价</t></is></c></row>` +
        `<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c></row></sheetData></worksheet>`,
    )

    const extracted = extractXlsxSheets(v1)
    expect(extracted[0]?.cells.get('A1')?.value).toBe('采购预算总表')
    expect(extracted[0]?.cells.get('B1')?.value).toBe('一期报价')
    expect(extracted[0]?.cells.get('A2')?.value).toBe('核心平台')

    const diff = diffXlsxBuffers(v1, v2)
    expect(diff.totalCellDiffs).toBe(1)
    expect(diff.cellDiffs[0]).toMatchObject({ cellRef: 'B2', beforeValue: '100万元', afterValue: '125万元' })
    expect(diff.numericDeltas.some((d) => d.before === '100万元' && d.after === '125万元')).toBe(true)
  })

  it('4a. docx-diff resolves custom styles.xml heading IDs and detects swapped section order with hasChanges=true', async () => {
    const stylesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:style w:type="paragraph" w:styleId="a3"><w:name w:val="Custom Heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="CustSub"><w:name w:val="Heading 2"/></w:style></w:styles>`

    const docV1 = buildMinimalDocx({
      stylesXml,
      bodyXml:
        wP('第一章 总体架构', 'a3') +
        wP('系统采用双活集群部署。') +
        wP('1.1 安全合规', 'CustSub') +
        wP('满足等保三级要求。') +
        wP('第二章 实施计划', 'a3') +
        wP('工期为 60 天。'),
    })
    const docSwapped = buildMinimalDocx({
      stylesXml,
      bodyXml:
        wP('第二章 实施计划', 'a3') +
        wP('工期为 60 天。') +
        wP('第一章 总体架构', 'a3') +
        wP('系统采用双活集群部署。') +
        wP('1.1 安全合规', 'CustSub') +
        wP('满足等保三级要求。'),
    })
    const docWithAdded = buildMinimalDocx({
      stylesXml,
      bodyXml:
        wP('第一章 总体架构', 'a3') +
        wP('系统采用双活集群部署。') +
        wP('1.1 安全合规', 'CustSub') +
        wP('满足等保三级要求。') +
        wP('新增中间章节', 'a3') +
        wP('补充风险说明。') +
        wP('第二章 实施计划', 'a3') +
        wP('工期为 60 天。'),
    })

    const blocks = extractDocxBlocks(docV1)
    expect(blocks.some((b) => b.sectionPath === '第一章 总体架构')).toBe(true)
    expect(blocks.some((b) => b.sectionPath === '第一章 总体架构 > 1.1 安全合规')).toBe(true)
    expect(blocks.some((b) => b.sectionPath === '(文档头部)')).toBe(false)

    const dir = await makeTempDir()
    await writeFile(path.join(dir, 'v1.docx'), docV1)
    await writeFile(path.join(dir, 'v2.docx'), docSwapped)
    const runRes = await runSandboxDocDiff({ sandboxDir: dir, beforePath: 'v1.docx', afterPath: 'v2.docx' })
    expect(runRes.hasChanges).toBe(true)
    expect(runRes.summary.sectionsModified).toBeGreaterThanOrEqual(1)
    expect(diffDocxBuffers(docV1, docSwapped).sectionsModified.some((s) => s.summary.includes('章节顺序调整'))).toBe(true)

    const addDiff = diffDocxBuffers(docV1, docWithAdded)
    expect(addDiff.sectionsAdded.map((s) => s.headingPath)).toEqual(['新增中间章节'])
    expect(addDiff.sectionsModified).toEqual([])
  })

  it('4b. docx-diff extracts nested tables, <w:sdt> content controls, and footnotes.xml (skipping separators)', () => {
    const makeDoc = (nestedAmount: string, sdtSla: string, footnoteDate: string) =>
      buildMinimalDocx({
        bodyXml:
          wP('商务报价与条款', 'Heading1') +
          `<w:sdt><w:sdtContent>${wP(`服务可用性 SLA：${sdtSla}`)}</w:sdtContent></w:sdt>` +
          `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>外层明细</w:t></w:r></w:p>` +
          wTbl([['子项', '金额'], ['云资源租赁', nestedAmount]]) +
          `</w:tc></w:tr></w:tbl>`,
        footnotesXml:
          `<?xml version="1.0" encoding="UTF-8"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
          `<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>` +
          `<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:t>===</w:t></w:r></w:p></w:footnote>` +
          `<w:footnote w:id="1"><w:p><w:r><w:t>报价有效期截至 ${footnoteDate}。</w:t></w:r></w:p></w:footnote></w:footnotes>`,
      })

    const diff = diffDocxBuffers(makeDoc('100万元', '99.5%', '2026年6月'), makeDoc('999万元', '99.95%', '2026年9月'))
    expect(diff.tableCellDiffs.some((c) => c.before === '100万元' && c.after === '999万元')).toBe(true)
    expect(diff.sectionsModified.some((s) => s.headingPath === '(脚注)')).toBe(true)
    expect(diff.numericDeltas.some((d) => d.before === '100万元' && d.after === '999万元')).toBe(true)
    expect(diff.numericDeltas.some((d) => d.before === '99.5%' && d.after === '99.95%')).toBe(true)
    expect(diff.numericDeltas.some((d) => d.before === '2026年6月' && d.after === '2026年9月')).toBe(true)
  })

  it('4c. docx-diff aligns table rows by key/LCS so inserting a middle row avoids cascading false diffs', () => {
    const mk = (rows: readonly (readonly string[])[]) => buildMinimalDocx({ bodyXml: wP('报价清单', 'Heading1') + wTbl(rows) })
    const diffKeyed = diffDocxBuffers(
      mk([['项目名称', '报价'], ['平台开发', '100万元'], ['硬件采购', '200万元'], ['实施运维', '50万元']]),
      mk([['项目名称', '报价'], ['平台开发', '100万元'], ['安全测评', '30万元'], ['硬件采购', '200万元'], ['实施运维', '50万元']]),
    )
    expect(diffKeyed.totalTableCellDiffs).toBe(2)
    expect(diffKeyed.tableCellDiffs.every((d) => d.before === '')).toBe(true)
    expect(diffKeyed.numericDeltas.some((d) => d.before === '200万元' && d.after === '30万元')).toBe(false)

    const diffSeq = diffDocxBuffers(
      mk([['序号', '项目名称', '报价'], ['1', '平台开发', '100万元'], ['2', '硬件采购', '200万元'], ['3', '实施运维', '50万元']]),
      mk([['序号', '项目名称', '报价'], ['1', '平台开发', '100万元'], ['2', '安全测评', '30万元'], ['3', '硬件采购', '200万元'], ['4', '实施运维', '50万元']]),
    )
    expect(diffSeq.tableCellDiffs.some((d) => d.before === '200万元' || d.before === '50万元')).toBe(false)
    expect(diffSeq.numericDeltas.some((d) => d.before === '200万元' && d.after === '30万元')).toBe(false)
  })
})
