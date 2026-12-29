// Comprehensive tests for `container_doc_diff` (Wave 8 PR C):
//   - Markdown heading-tree section diff, bounded line hunks, pipe table cell diff
//   - Word (.docx) real OOXML ZIP heading/paragraph & table cell diff
//   - Excel (.xlsx) real OOXML ZIP sheet add/remove, cell & formula diff, maxCellDiffs cap
//   - Critical Chinese & Western numeric/monetary/date/duration/percent delta extraction
//   - Ready-to-post Chinese 《修订对照表》 rendering + atomic `outputReportPath` write
//   - Sandbox path traversal escape rejection + MCP tool registration (`BRIDGE_MCP_TOOL_COUNT === 63`)
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runSandboxDocDiff } from '../src/doc-diff/index.ts'
import { writeZipEntries } from '../src/ooxml-zip-xml.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'

const tmpDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-doc-diff-'))
  tmpDirs.push(dir)
  return dir
}

function buildMinimalDocx(bodyInnerXml: string): Buffer {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${bodyInnerXml}</w:body>
</w:document>`
  return writeZipEntries([{ name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') }])
}

function buildMinimalXlsx(params: {
  sharedStrings?: string[]
  sheets: Array<{ name: string; rowsXml: string }>
}): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = []
  const sheetXmlTags = params.sheets
    .map((s, idx) => `<sheet name="${s.name}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`)
    .join('')
  entries.push({
    name: 'xl/workbook.xml',
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${sheetXmlTags}</sheets>
</workbook>`,
      'utf8',
    ),
  })
  const relTags = params.sheets
    .map(
      (_s, idx) =>
        `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
    )
    .join('')
  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relTags}</Relationships>`,
      'utf8',
    ),
  })
  if (params.sharedStrings && params.sharedStrings.length > 0) {
    const sis = params.sharedStrings.map((s) => `<si><t>${s}</t></si>`).join('')
    entries.push({
      name: 'xl/sharedStrings.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sis}</sst>`,
        'utf8',
      ),
    })
  }
  params.sheets.forEach((s, idx) => {
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${s.rowsXml}</sheetData>
</worksheet>`,
        'utf8',
      ),
    })
  })
  return writeZipEntries(entries)
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('container_doc_diff: Structured Cross-Version Diff & 《修订对照表》', () => {
  it('diffs Markdown heading trees, pipe table cells, numeric deltas, and writes 《修订对照表》 atomically', async () => {
    const dir = await makeTempDir()
    const v1 = [
      '# 项目技术与商务方案',
      '',
      '## 1. 商务报价',
      '项目总预算：480万元，交付周期：30个工作日，上线日期：2026-08-15。',
      '系统可用性SLA：99.5%，部署服务器：12台。',
      '',
      '| 模块 | 报价 | 交付周期 |',
      '| --- | --- | --- |',
      '| 核心平台 | 300万元 | 20天 |',
      '| 数据迁移 | 180万元 | 10天 |',
      '',
      '## 2. 旧版附录',
      '本章节将在下一版删除。',
    ].join('\n')

    const v2 = [
      '# 项目技术与商务方案',
      '',
      '## 1. 商务报价',
      '项目总预算：520万元，交付周期：45个工作日，上线日期：2026-09-30。',
      '系统可用性SLA：99.9%，部署服务器：16台。',
      '',
      '| 模块 | 报价 | 交付周期 |',
      '| --- | --- | --- |',
      '| 核心平台 | 340万元 | 25天 |',
      '| 数据迁移 | 180万元 | 10天 |',
      '',
      '## 3. 安全合规保障',
      '新增等保三级合规承诺，年度巡检费用：¥80,000。',
    ].join('\n')

    await writeFile(path.join(dir, 'v1.md'), v1, 'utf8')
    await writeFile(path.join(dir, 'v2.md'), v2, 'utf8')

    const res = await runSandboxDocDiff({
      sandboxDir: dir,
      beforePath: 'v1.md',
      afterPath: 'v2.md',
      outputReportPath: 'reports/changelog-v1-v2.md',
    })

    expect(res.ok).toBe(true)
    expect(res.format).toBe('markdown')
    expect(res.hasChanges).toBe(true)
    expect(res.sectionsAdded.map((s) => s.headingPath)).toContain(
      '项目技术与商务方案 > 3. 安全合规保障',
    )
    expect(res.sectionsRemoved.map((s) => s.headingPath)).toContain(
      '项目技术与商务方案 > 2. 旧版附录',
    )
    expect(res.sectionsModified.map((s) => s.headingPath)).toContain(
      '项目技术与商务方案 > 1. 商务报价',
    )

    // Table cell diffs caught both 300万元->340万元 and 20天->25天
    expect(res.totalTableCellDiffs).toBe(2)
    expect(res.tableCellDiffs.some((c) => c.before === '300万元' && c.after === '340万元')).toBe(true)
    expect(res.tableCellDiffs.some((c) => c.before === '20天' && c.after === '25天')).toBe(true)

    // Critical numeric/monetary/date/percent/duration deltas
    expect(res.numericDeltas.some((d) => d.kind === 'currency' && d.before === '480万元' && d.after === '520万元')).toBe(true)
    expect(res.numericDeltas.some((d) => d.kind === 'duration' && d.before === '30个工作日' && d.after === '45个工作日')).toBe(true)
    expect(res.numericDeltas.some((d) => d.kind === 'date' && d.before === '2026-08-15' && d.after === '2026-09-30')).toBe(true)
    expect(res.numericDeltas.some((d) => d.kind === 'percent' && d.before === '99.5%' && d.after === '99.9%')).toBe(true)
    expect(res.numericDeltas.some((d) => d.kind === 'number' && d.before === '12台' && d.after === '16台')).toBe(true)

    // 《修订对照表》 report written atomically
    expect(res.outputReportPath).toBe('reports/changelog-v1-v2.md')
    const written = await readFile(path.join(dir, 'reports/changelog-v1-v2.md'), 'utf8')
    expect(written).toBe(res.changelogMarkdown)
    expect(written).toContain('# 修订对照表')
    expect(written).toContain('## 一、变更概览')
    expect(written).toContain('## 二、关键数值 / 金额 / 日期变更高亮表')
    expect(written).toContain('480万元')
    expect(written).toContain('520万元')
  })

  it('diffs real Word (.docx) ZIP archives at heading, paragraph, and table-cell granularity', async () => {
    const dir = await makeTempDir()
    const docxV1 = buildMinimalDocx(`
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 商务条款</w:t></w:r></w:p>
      <w:p><w:r><w:t>合同总额为 480万元，质保期 2年。</w:t></w:r></w:p>
      <w:tbl>
        <w:tr><w:tc><w:p><w:r><w:t>付款节点</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>比例</w:t></w:r></w:p></w:tc></w:tr>
        <w:tr><w:tc><w:p><w:r><w:t>首付款</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>30%</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>
    `)
    const docxV2 = buildMinimalDocx(`
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 商务条款</w:t></w:r></w:p>
      <w:p><w:r><w:t>合同总额为 460万元，质保期 3年。</w:t></w:r></w:p>
      <w:tbl>
        <w:tr><w:tc><w:p><w:r><w:t>付款节点</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>比例</w:t></w:r></w:p></w:tc></w:tr>
        <w:tr><w:tc><w:p><w:r><w:t>首付款</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>40%</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第二章 违约责任</w:t></w:r></w:p>
      <w:p><w:r><w:t>延期每日按合同总额 0.1% 计违约金。</w:t></w:r></w:p>
    `)

    await writeFile(path.join(dir, 'contract-v1.docx'), docxV1)
    await writeFile(path.join(dir, 'contract-v2.docx'), docxV2)

    const res = await runSandboxDocDiff({
      sandboxDir: dir,
      beforePath: 'contract-v1.docx',
      afterPath: 'contract-v2.docx',
    })

    expect(res.format).toBe('docx')
    expect(res.hasChanges).toBe(true)
    expect(res.sectionsAdded.map((s) => s.headingPath)).toEqual(['第二章 违约责任'])
    expect(res.sectionsModified.map((s) => s.headingPath)).toEqual(['第一章 商务条款'])
    expect(res.totalTableCellDiffs).toBe(1)
    expect(res.tableCellDiffs[0]).toMatchObject({
      tableIndex: 1,
      row: 2,
      col: 2,
      before: '30%',
      after: '40%',
    })
    expect(res.numericDeltas.some((d) => d.before === '480万元' && d.after === '460万元')).toBe(true)
    expect(res.numericDeltas.some((d) => d.before === '30%' && d.after === '40%')).toBe(true)
  })

  it('diffs real Excel (.xlsx) ZIP archives including sheets, sharedStrings, formulas, and maxCellDiffs cap', async () => {
    const dir = await makeTempDir()
    const xlsxV1 = buildMinimalXlsx({
      sharedStrings: ['科目', '金额(万元)', '硬件采购', '软件许可', '合计'],
      sheets: [
        {
          name: '报价明细',
          rowsXml: `
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>200</v></c></row>
            <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>280</v></c></row>
            <row r="4"><c r="A4" t="s"><v>4</v></c><c r="B4"><f>SUM(B2:B3)</f><v>480</v></c></row>
          `,
        },
        {
          name: '旧版说明',
          rowsXml: `<row r="1"><c r="A1" t="inlineStr"><is><t>废弃</t></is></c></row>`,
        },
      ],
    })
    const xlsxV2 = buildMinimalXlsx({
      sharedStrings: ['科目', '金额(万元)', '硬件采购', '软件许可', '合计'],
      sheets: [
        {
          name: '报价明细',
          rowsXml: `
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>240</v></c></row>
            <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>280</v></c></row>
            <row r="4"><c r="A4" t="s"><v>4</v></c><c r="B4"><f>SUM(B2:B3)*1.0</f><v>520</v></c></row>
          `,
        },
        {
          name: '新增运维',
          rowsXml: `<row r="1"><c r="A1" t="inlineStr"><is><t>三年维保</t></is></c></row>`,
        },
      ],
    })

    await writeFile(path.join(dir, 'budget-v1.xlsx'), xlsxV1)
    await writeFile(path.join(dir, 'budget-v2.xlsx'), xlsxV2)

    const res = await runSandboxDocDiff({
      sandboxDir: dir,
      beforePath: 'budget-v1.xlsx',
      afterPath: 'budget-v2.xlsx',
      maxCellDiffs: 1,
    })

    expect(res.format).toBe('xlsx')
    expect(res.sheetsAdded).toEqual(['新增运维'])
    expect(res.sheetsRemoved).toEqual(['旧版说明'])
    expect(res.totalCellDiffs).toBe(2)
    expect(res.cellDiffs).toHaveLength(1)
    expect(res.cellDiffs[0]).toMatchObject({
      sheet: '报价明细',
      cellRef: 'B2',
      beforeValue: '200',
      afterValue: '240',
    })

    // Uncapped check for formula change on B4
    const full = await runSandboxDocDiff({
      sandboxDir: dir,
      beforePath: 'budget-v1.xlsx',
      afterPath: 'budget-v2.xlsx',
    })
    const b4 = full.cellDiffs.find((c) => c.cellRef === 'B4')
    expect(b4).toMatchObject({
      beforeValue: '480',
      afterValue: '520',
      beforeFormula: 'SUM(B2:B3)',
      afterFormula: 'SUM(B2:B3)*1.0',
    })
    expect(full.changelogMarkdown).toContain('SUM(B2:B3)')
  })

  it('rejects sandbox path traversal and exposes container_doc_diff over createBridgeTools', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_diff_mcp'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })
    await writeFile(path.join(sandboxDir, 'a.md'), '# A\n预算：100万元\n', 'utf8')
    await writeFile(path.join(sandboxDir, 'b.md'), '# A\n预算：120万元\n', 'utf8')

    await expect(
      runSandboxDocDiff({
        sandboxDir,
        beforePath: '../secret.md',
        afterPath: 'b.md',
      }),
    ).rejects.toThrow(/Path traversal/i)

    const tools = createBridgeTools({
      client: {} as unknown as AgentBridgeClient,
      heartbeats: {} as unknown as HeartbeatManager,
      workDir,
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(63)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    const diffTool = tools.find((t) => t.name === 'container_doc_diff')
    expect(diffTool).toBeDefined()

    const out = (await diffTool!.execute({
      projectId,
      beforePath: 'a.md',
      afterPath: 'b.md',
    })) as { ok: boolean; hasChanges: boolean; numericDeltas: Array<{ before: string; after: string }> }
    expect(out.ok).toBe(true)
    expect(out.hasChanges).toBe(true)
    expect(out.numericDeltas[0]).toMatchObject({ before: '100万元', after: '120万元' })
  })
})
