// Comprehensive tests for Workspace-Pack v2 (IGA + 3 Modular Document First-Principles)
// and Native Platform Document Quality Hard-Check MCP Tools (`BRIDGE_MCP_TOOL_COUNT === 53`):
// - `container_doc_lint` (AI cliches, glossary variants, adjacent entity & N-gram overlap, `.doc-ci.json`)
// - `container_xlsx_preserve_sheets` (OOXML lossless untouched-sheet restore & verify, `.doc-ci.json`)
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { RULE_BUDGET_MAX_BYTES } from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { DEFAULT_FORBIDDEN_TERMS } from '../src/doc-linter.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import {
  DEFAULT_WORKSPACE_PACK_DIR,
  ensureCloudWorkspaceSkills,
  renderCloudWorkspaceAgentsMd,
} from '../src/watch.ts'
import { readZipEntries, writeZipEntries } from '../src/xlsx-ooxml-preserve.ts'

// ---------------------------------------------------------------------------
// Synthetic OOXML .xlsx Builder Helpers (Pure Node, Zero Python/openpyxl Dep)
// ---------------------------------------------------------------------------

function buildSyntheticWorkbook(opts: {
  sheets: Array<{ name: string; xml: string }>
  sharedStrings: string[]
  stylesXml: string
  includeCalcChain?: boolean
}): Buffer {
  const sheetOverrides = opts.sheets
    .map(
      (_s, idx) =>
        `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('')
  const calcOverride = opts.includeCalcChain
    ? '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/>'
    : ''
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  ${sheetOverrides}
  ${calcOverride}
</Types>`

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`

  const wbSheetsXml = opts.sheets
    .map((s, idx) => `<sheet name="${s.name}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`)
    .join('')
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${wbSheetsXml}</sheets>
</workbook>`

  const sheetRels = opts.sheets
    .map(
      (_s, idx) =>
        `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
    )
    .join('')
  const nextRid = opts.sheets.length + 1
  const calcRel = opts.includeCalcChain
    ? `<Relationship Id="rId${nextRid + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/>`
    : ''
  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetRels}
  <Relationship Id="rId${nextRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId${nextRid + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
  ${calcRel}
</Relationships>`

  const ssItems = opts.sharedStrings.map((t) => `<si><t>${t}</t></si>`).join('')
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${opts.sharedStrings.length}" uniqueCount="${opts.sharedStrings.length}">${ssItems}</sst>`

  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(wbRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(opts.stylesXml, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStringsXml, 'utf8') },
    ...opts.sheets.map((s, idx) => ({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(s.xml, 'utf8'),
    })),
  ]
  if (opts.includeCalcChain) {
    entries.push({
      name: 'xl/calcChain.xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="B2" i="2"/></calcChain>',
        'utf8',
      ),
    })
  }
  return writeZipEntries(entries)
}

const TEMPLATE_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
  </numFmts>
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFD9E1F2"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FF8EA9DB"/></left>
      <right style="thin"><color rgb="FF8EA9DB"/></right>
      <top style="thin"><color rgb="FF8EA9DB"/></top>
      <bottom style="thin"><color rgb="FF8EA9DB"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1"/>
  </cellXfs>
</styleSheet>`

const EDITED_REINDEXED_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="#,##0.00"/>
  </numFmts>
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF006100"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFC6EFCE"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left style="medium"/><right style="medium"/><top style="medium"/><bottom style="medium"/></border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="164" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"><alignment wrapText="1"/></xf>
  </cellXfs>
</styleSheet>`

const ORIGINAL_GUIDE_SHEET_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" s="1" t="s"><v>0</v></c>
      <c r="B1" s="1"/>
      <c r="C1" s="1"/>
      <c r="D1" s="1"/>
    </row>
    <row r="2">
      <c r="A2" s="2" t="s"><v>1</v></c>
      <c r="B2" s="2"/>
      <c r="C2" s="2" t="s"><v>2</v></c>
    </row>
    <row r="3">
      <c r="A3" s="2"/>
      <c r="B3" s="2"/>
    </row>
  </sheetData>
  <sheetProtection sheet="1" objects="1" scenarios="1"/>
  <mergeCells count="2">
    <mergeCell ref="A1:D1"/>
    <mergeCell ref="A2:B3"/>
  </mergeCells>
  <dataValidations count="1">
    <dataValidation type="list" sqref="C2"><formula1>"是,否"</formula1></dataValidation>
  </dataValidations>
</worksheet>`

// Simulates openpyxl save corruption on untouched `填表说明`:
// - strips `s=` from non-master merged cells B1, C1, D1, B2, A3, B3
// - alters fill/style on A1 to re-indexed s="0"
// - strips `<sheetProtection>`
const CORRUPTED_GUIDE_SHEET_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" s="0" t="s"><v>0</v></c>
      <c r="B1"/>
      <c r="C1"/>
      <c r="D1"/>
    </row>
    <row r="2">
      <c r="A2" s="1" t="s"><v>1</v></c>
      <c r="B2"/>
      <c r="C2" s="1" t="s"><v>2</v></c>
    </row>
    <row r="3">
      <c r="A3"/>
      <c r="B3"/>
    </row>
  </sheetData>
  <mergeCells count="2">
    <mergeCell ref="A1:D1"/>
    <mergeCell ref="A2:B3"/>
  </mergeCells>
</worksheet>`

const ORIGINAL_DATA_SHEET_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" s="1" t="s"><v>3</v></c><c r="B1" s="1" t="s"><v>4</v></c></row>
    <row r="2"><c r="A2" s="0" t="s"><v>5</v></c><c r="B2" s="0"><v>10</v></c></row>
  </sheetData>
  <dataValidations count="1">
    <dataValidation type="list" sqref="A2:A50"><formula1>"服务器台数,存储容量,网络带宽"</formula1></dataValidation>
  </dataValidations>
</worksheet>`

const EDITED_DATA_SHEET_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" s="1" t="s"><v>3</v></c><c r="B1" s="1" t="s"><v>4</v></c></row>
    <row r="2" ht="450" customHeight="1"><c r="A2" s="1" t="s"><v>5</v></c><c r="B2" s="1"><v>42</v></c></row>
    <row r="3"><c r="A3" s="1" t="s"><v>6</v></c><c r="B3" s="1"><f>SUM(B2:B2)</f><v>42</v></c></row>
  </sheetData>
</worksheet>`

const ADDED_APPENDIX_SHEET_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" s="1" t="s"><v>7</v></c></row>
  </sheetData>
</worksheet>`

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('Workspace-Pack v2 (IGA & 3 First-Principles) + Native MCP Doc Quality Tools (BRIDGE_MCP_TOOL_COUNT === 53)', () => {
  const cleanups: Array<() => Promise<void>> = []

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('keeps workspace-pack 100% pure Markdown (<=16 KiB AGENTS.md, zero .py scripts, IGA & 3 first-principles without folder dogma)', async () => {
    const agentsPath = path.join(DEFAULT_WORKSPACE_PACK_DIR, 'AGENTS.md')
    const rawAgents = await readFile(agentsPath, 'utf8')
    const byteSize = Buffer.byteLength(rawAgents, 'utf8')
    expect(byteSize).toBeLessThanOrEqual(RULE_BUDGET_MAX_BYTES)
    expect(byteSize).toBeLessThan(12_000)

    const rendered = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_v2_pack',
      projectTitle: 'Modular Delivery',
    })
    expect(rendered).toContain('Interactive Genetic Algorithm (IGA)')
    expect(rendered).toContain('Abolish Prose Red-Blue Review')
    expect(rendered).toContain('2–3 Coarse Sketches (300–500 chars each)')
    expect(rendered).toContain('No Stage Skipping')
    expect(rendered).toContain('formally issued documents from internal working drafts')
    expect(rendered).toContain('Vault vs Workspace Separation')
    expect(rendered).toContain('Single Source of Truth + Exclusive Ownership')
    expect(rendered).toContain('Minimal-Blast-Radius Edits + Platform Hard-Check Tools')
    expect(rendered).toContain('never over-split small 1–3 page short docs')
    expect(rendered).toContain('container_doc_lint')
    expect(rendered).toContain('container_xlsx_preserve_sheets')
    expect(rendered).toContain('`.doc-ci.json`')

    // Verify modular-doc-engineering SKILL.md stays concise pure Markdown with ZERO .py scripts anywhere under workspace-pack
    const skillDir = path.join(DEFAULT_WORKSPACE_PACK_DIR, 'skills', 'modular-doc-engineering')
    const entries = await readdir(skillDir, { withFileTypes: true })
    expect(entries.map((e) => e.name)).toEqual(['SKILL.md'])

    const skillMd = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8')
    const lines = skillMd.trimEnd().split(/\r?\n/).length
    expect(lines).toBeGreaterThanOrEqual(25)
    expect(lines).toBeLessThanOrEqual(44)
    expect(skillMd).toContain('Vault vs Workspace Separation')
    expect(skillMd).toContain('Single Source of Truth + Exclusive Ownership')
    expect(skillMd).toContain('container_doc_lint')
    expect(skillMd).toContain('container_xlsx_preserve_sheets')
    expect(skillMd).toContain('.doc-ci.json')
    expect(skillMd).not.toMatch(/\.py\b/)

    // Projection into sandbox writes all 6 pure-Markdown skills cleanly
    const sandboxDir = await makeTempDir('ar-pack-v2-proj-')
    const res = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(res.createdCount).toBe(6)
    expect(res.skills.some((s) => s.name === 'modular-doc-engineering')).toBe(true)
  })

  it('registers container_doc_lint & container_xlsx_preserve_sheets (BRIDGE_MCP_TOOL_COUNT === 53) and round-trips both over MCP JSON-RPC', async () => {
    const workDir = await makeTempDir('ar-doc-quality-mcp-')
    const projectId = 'prj_dq_rpc_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'notes'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, 'notes', 'clean.md'),
      '# 部署说明\n\n- 网关节点负责 TLS 终止与限流。\n- 计算节点执行离线批处理并在完成后上报状态。\n',
      'utf8',
    )

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })

    const rpcCall = async (method: string, params: Record<string, unknown>, id: number) => {
      const chunks: string[] = []
      const onData = (buf: Buffer) => chunks.push(buf.toString('utf8'))
      output.on('data', onData)
      try {
        await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      } finally {
        output.off('data', onData)
      }
      return JSON.parse(chunks.join('').trim()) as { result: Record<string, unknown> }
    }

    const listed = (await rpcCall('tools/list', {}, 1)).result.tools as Array<{ name: string }>
    expect(listed).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(listed.some((t) => t.name === 'container_doc_lint')).toBe(true)
    expect(listed.some((t) => t.name === 'container_xlsx_preserve_sheets')).toBe(true)

    const lintRpc = await rpcCall(
      'tools/call',
      {
        name: 'container_doc_lint',
        arguments: { projectId, paths: ['notes/clean.md'], strict: true },
      },
      2,
    )
    const lintOut = lintRpc.result.structuredContent as {
      ok: boolean
      filesChecked: string[]
      summary: { errors: number; warnings: number }
    }
    expect(lintOut.ok).toBe(true)
    expect(lintOut.filesChecked).toEqual(['notes/clean.md'])
    expect(lintOut.summary).toEqual({ errors: 0, warnings: 0, total: 0 })
  })

  it('container_doc_lint keeps platform defaults domain-neutral (empty forbiddenTerms, catches placeholders/entity-overlap/N-gram), enforces .doc-ci.json & overrides, and blocks path traversal', async () => {
    const workDir = await makeTempDir('ar-doc-lint-')
    const projectId = 'prj_lint_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'drafts'), { recursive: true })

    expect(DEFAULT_FORBIDDEN_TERMS).toEqual([])

    // 1. Domain-neutral check: words like "画像"/"依托" MUST NOT trigger false positives without project config!
    await writeFile(
      path.join(sandboxDir, 'drafts', 'crm-legit.md'),
      '# 客户分层说明\n\n本模块依托交易明细生成客户画像，用于会员续费提醒。\n',
      'utf8',
    )

    // 2. Structural issues: unresolved placeholders (outside code fences), adjacent entity repetition (>=3), high N-gram overlap, glossary variant
    await writeFile(
      path.join(sandboxDir, 'drafts', 'bad.md'),
      [
        '# 总体方案',
        '',
        '预算上限为 {{fact.budget_cap}}，最终上线日期为 TBD（待客户确认）。',
        '',
        '```yaml',
        '# Fenced code block placeholders & terms must NOT trigger false positives',
        'template: "{{fact.example}}"',
        'note: TODO',
        '```',
        '',
        '## 接口清单',
        '- 订单处理模块同步调用 ERP系统、MES系统、WMS系统 与 财务核算平台 完成入库记账。',
        '- 退货处理模块同步调用 ERP系统、MES系统、WMS系统 与 财务核算平台 完成冲销记账。',
        '',
        '## 运维说明',
        '每日凌晨两点自动执行核心账务数据库全量快照备份并校验归档哈希值是否一致。',
        '',
        '每日凌晨两点自动执行核心账务数据库全量快照备份并校验归档哈希值是否完整。',
        '',
        '请勿在正式文件中继续使用旧大平台称呼。',
      ].join('\n'),
      'utf8',
    )

    // 3. Clean prose
    await writeFile(
      path.join(sandboxDir, 'drafts', 'clean.md'),
      [
        '# 验收标准',
        '',
        '- 主备数据库切换时间（RTO）不超过 15 分钟，数据零丢失（RPO = 0）。',
        '- 审批流接口 P99 响应时延控制在 300 毫秒以内，单实例并发不低于 500 QPS。',
      ].join('\n'),
      'utf8',
    )

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    const lintTool = tools.find((t) => t.name === 'container_doc_lint')!

    // Legitimate CRM doc using "依托" and "画像" passes platform default with ZERO false positives
    const crmRes = (await lintTool.execute({
      projectId,
      paths: ['drafts/crm-legit.md'],
      strict: true,
    })) as { ok: boolean; issues: unknown[] }
    expect(crmRes.ok).toBe(true)
    expect(crmRes.issues).toHaveLength(0)

    const badRes = (await lintTool.execute({
      projectId,
      paths: ['drafts/bad.md'],
      glossaryTerms: [
        { canonical: '核心业务平台', aliases: ['业务底座'], forbiddenVariants: ['旧大平台'] },
      ],
      strict: true,
    })) as {
      ok: boolean
      issues: Array<{ rule: string; line: number; matched?: string; sharedEntities?: string[]; similarity?: number }>
    }

    expect(badRes.ok).toBe(false)
    // Unresolved placeholders detected on line 3, NOT inside fenced code block lines 7-8
    const placeholderIssues = badRes.issues.filter((i) => i.rule === 'unresolved-placeholder')
    expect(placeholderIssues.map((i) => i.matched)).toEqual(['{{fact.budget_cap}}', 'TBD'])
    expect(placeholderIssues.every((i) => i.line === 3)).toBe(true)

    // Adjacent repeated system/entity list (>=3 shared entities) detected on lines 12-13
    const entIssues = badRes.issues.filter((i) => i.rule === 'adjacent-entity-overlap')
    expect(entIssues).toHaveLength(1)
    expect(entIssues[0]!.line).toBe(13)
    expect(entIssues[0]!.sharedEntities?.length).toBeGreaterThanOrEqual(3)

    // High N-gram Jaccard overlap detected on adjacent paragraphs (lines 16 & 18)
    const ngramIssues = badRes.issues.filter((i) => i.rule === 'adjacent-ngram-overlap')
    expect(ngramIssues.some((i) => i.line === 18 && (i.similarity ?? 0) >= 0.7)).toBe(true)

    // Glossary forbidden variant detected on line 20
    const fvIssues = badRes.issues.filter((i) => i.rule === 'glossary-forbidden-variant')
    expect(fvIssues).toHaveLength(1)
    expect(fvIssues[0]!.matched).toBe('旧大平台')

    // Clean file passes with zero issues
    const cleanRes = (await lintTool.execute({
      projectId,
      paths: ['drafts/clean.md'],
      strict: true,
    })) as { ok: boolean; issues: unknown[] }
    expect(cleanRes.ok).toBe(true)
    expect(cleanRes.issues).toHaveLength(0)

    // 4. `.doc-ci.json` project regression config (forbiddenTerms + allowedTerms exemptions + glossary)
    await writeFile(
      path.join(sandboxDir, '.doc-ci.json'),
      JSON.stringify({
        forbiddenTerms: ['依托', '画像', '史诗级'],
        allowedTerms: ['画像'],
        glossary: ['主数据中心', '结算引擎'],
        minRepeatedEntities: 2,
      }),
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'drafts', 'custom-ci.md'),
      [
        '客户画像字段取自 CRM 表，严禁依托空话或写成史诗级改造。',
        '',
        '- 节点 A 同步读取主数据中心和结算引擎。',
        '- 节点 B 定时写入主数据中心和结算引擎。',
      ].join('\n'),
      'utf8',
    )
    const ciRes = (await lintTool.execute({
      projectId,
      paths: ['drafts/custom-ci.md'],
    })) as {
      ok: boolean
      configLoaded: boolean
      issues: Array<{ rule: string; matched?: string; sharedEntities?: string[] }>
    }
    expect(ciRes.configLoaded).toBe(true)
    expect(ciRes.ok).toBe(false)
    // '画像' exempted by allowedTerms, while '依托' and '史诗级' are caught by project forbiddenTerms
    expect(ciRes.issues.some((i) => i.rule === 'forbidden-term' && i.matched === '画像')).toBe(false)
    expect(ciRes.issues.some((i) => i.rule === 'forbidden-term' && i.matched === '依托')).toBe(true)
    expect(ciRes.issues.some((i) => i.rule === 'forbidden-term' && i.matched === '史诗级')).toBe(true)
    // minRepeatedEntities: 2 + glossary catches 2 repeated project entities
    expect(
      ciRes.issues.some(
        (i) =>
          i.rule === 'adjacent-entity-overlap' &&
          i.sharedEntities?.includes('主数据中心') &&
          i.sharedEntities?.includes('结算引擎'),
      ),
    ).toBe(true)

    // Explicit tool args override `.doc-ci.json` (exempt '依托', raise minRepeatedEntities back to 3)
    const overrideRes = (await lintTool.execute({
      projectId,
      paths: ['drafts/custom-ci.md'],
      allowedTerms: ['依托'],
      entityOverlapMin: 3,
    })) as { issues: Array<{ rule: string; matched?: string }> }
    expect(overrideRes.issues.some((i) => i.rule === 'forbidden-term' && i.matched === '依托')).toBe(false)
    expect(overrideRes.issues.some((i) => i.rule === 'adjacent-entity-overlap')).toBe(false)

    // 5. Path traversal rejected fail-closed
    await expect(
      lintTool.execute({ projectId, paths: ['../outside.md'] }),
    ).rejects.toThrow(/traversal/i)
  })

  it('container_xlsx_preserve_sheets detects openpyxl corruption, losslessly restores untouched sheets with remapped modified/added sheets, and supports .doc-ci.json preserveXlsxSheets', async () => {
    const workDir = await makeTempDir('ar-xlsx-preserve-')
    const projectId = 'prj_xlsx_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'templates'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'out'), { recursive: true })

    const origBytes = buildSyntheticWorkbook({
      sheets: [
        { name: '填表说明', xml: ORIGINAL_GUIDE_SHEET_XML },
        { name: '收资表', xml: ORIGINAL_DATA_SHEET_XML },
      ],
      sharedStrings: [
        '填表说明（受保护模板页）',
        '1. 请勿修改本页任何样式与公式',
        '联系人：项目办',
        '指标名称',
        '数量',
        '服务器台数',
      ],
      stylesXml: TEMPLATE_STYLES_XML,
      includeCalcChain: true,
    })

    const editedBytes = buildSyntheticWorkbook({
      sheets: [
        { name: '填表说明', xml: CORRUPTED_GUIDE_SHEET_XML },
        { name: '收资表', xml: EDITED_DATA_SHEET_XML },
        { name: '新增附表', xml: ADDED_APPENDIX_SHEET_XML },
      ],
      sharedStrings: [
        '填表说明（受保护模板页）',
        '1. 请勿修改本页任何样式与公式',
        '联系人：项目办',
        '指标名称',
        '最新数量',
        '服务器台数（已核实）',
        '合计',
        '新增附表标题',
      ],
      stylesXml: EDITED_REINDEXED_STYLES_XML,
      includeCalcChain: true,
    })

    await writeFile(path.join(sandboxDir, 'templates', 'template.xlsx'), origBytes)
    await writeFile(path.join(sandboxDir, 'templates', 'edited.xlsx'), editedBytes)

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    const xlsxTool = tools.find((t) => t.name === 'container_xlsx_preserve_sheets')!

    // 1. Verify catches openpyxl corruption on untouched `填表说明`
    const brokenVerify = (await xlsxTool.execute({
      projectId,
      mode: 'verify',
      originalPath: 'templates/template.xlsx',
      editedPath: 'templates/edited.xlsx',
      preserveSheets: ['填表说明'],
    })) as { ok: boolean; sheets: Array<{ sheet: string; ok: boolean; errors: string[] }> }

    expect(brokenVerify.ok).toBe(false)
    expect(brokenVerify.sheets[0]!.sheet).toBe('填表说明')
    expect(brokenVerify.sheets[0]!.errors.some((e) => e.includes('non-master merged cell B1'))).toBe(true)
    expect(brokenVerify.sheets[0]!.errors.some((e) => e.includes('sheetProtection mismatch'))).toBe(true)
    expect(brokenVerify.sheets[0]!.errors.some((e) => e.includes('dataValidations mismatch'))).toBe(true)
    expect(brokenVerify.sheets[0]!.errors.some((e) => e.includes('Style mismatch on cell A1'))).toBe(true)

    // 2. Restore with modifiedSheets: ["收资表"] + auto verifyAfterRestore=true
    const restored = (await xlsxTool.execute({
      projectId,
      mode: 'restore',
      originalPath: 'templates/template.xlsx',
      editedPath: 'templates/edited.xlsx',
      outputPath: 'out/final.xlsx',
      modifiedSheets: ['收资表'],
      verifyAfterRestore: true,
    })) as {
      ok: boolean
      preservedSheets: string[]
      modifiedSheets: string[]
      addedSheets: string[]
      restoredDataValidationsOnModifiedSheets?: string[]
      verification: {
        ok: boolean
        sheets: Array<{
          sheet: string
          ok: boolean
          nonMasterMergedCells: number
          dataValidations: number
          hasSheetProtection: boolean
        }>
        editedSheetWarnings?: Array<{ sheet: string; warnings: string[] }>
      }
    }

    expect(restored.ok).toBe(true)
    expect(restored.preservedSheets).toEqual(['填表说明'])
    expect(restored.modifiedSheets).toEqual(['收资表'])
    expect(restored.addedSheets).toEqual(['新增附表'])
    expect(restored.restoredDataValidationsOnModifiedSheets).toEqual(['收资表'])
    expect(restored.verification.ok).toBe(true)
    expect(restored.verification.sheets[0]).toMatchObject({
      sheet: '填表说明',
      ok: true,
      nonMasterMergedCells: 6,
      dataValidations: 1,
      hasSheetProtection: true,
    })
    // Emits Excel 409pt row-height truncation warning on edited `收资表` (row 2 ht=450pt)
    expect(restored.verification.editedSheetWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sheet: '收资表',
          warnings: expect.arrayContaining([expect.stringContaining('ht=450pt > 409pt')]),
        }),
      ]),
    )

    // 3. Inspect raw output ZIP bytes:
    // - untouched sheet1.xml is 100% BYTE-FOR-BYTE IDENTICAL to original (including <dataValidations>)
    // - modified sheet2.xml had wiped <dataValidations> auto-restored from original
    // - stale xl/calcChain.xml is cleanly stripped
    // - modified `收资表` & added `新增附表` have valid remapped sharedStrings & styles
    const finalBuf = await readFile(path.join(sandboxDir, 'out', 'final.xlsx'))
    const origMap = new Map(readZipEntries(origBytes).map((e) => [e.name, e.data]))
    const finalMap = new Map(readZipEntries(finalBuf).map((e) => [e.name, e.data]))

    expect(finalMap.get('xl/worksheets/sheet1.xml')!.equals(origMap.get('xl/worksheets/sheet1.xml')!)).toBe(true)
    expect(finalMap.has('xl/calcChain.xml')).toBe(false)
    const finalSsXml = finalMap.get('xl/sharedStrings.xml')!.toString('utf8')
    expect(finalSsXml).toContain('填表说明（受保护模板页）')
    expect(finalSsXml).toContain('服务器台数（已核实）')
    expect(finalSsXml).toContain('新增附表标题')
    const finalSheet2Xml = finalMap.get('xl/worksheets/sheet2.xml')!.toString('utf8')
    expect(finalSheet2Xml).toContain('<v>42</v>')
    expect(finalSheet2Xml).toContain('<f>SUM(B2:B2)</f>')
    expect(finalSheet2Xml).toContain('<dataValidations count="1">')
    expect(finalMap.has('xl/worksheets/sheet3.xml')).toBe(true)

    // 4. `.doc-ci.json` preserveXlsxSheets fallback works when preserveSheets/modifiedSheets are omitted
    await writeFile(
      path.join(sandboxDir, '.doc-ci.json'),
      JSON.stringify({ preserveXlsxSheets: ['填表说明'] }),
      'utf8',
    )
    const ciRestored = (await xlsxTool.execute({
      projectId,
      mode: 'restore',
      originalPath: 'templates/template.xlsx',
      editedPath: 'templates/edited.xlsx',
      outputPath: 'out/final-ci.xlsx',
    })) as { ok: boolean; preservedSheets: string[]; verification: { ok: boolean } }
    expect(ciRestored.ok).toBe(true)
    expect(ciRestored.preservedSheets).toEqual(['填表说明'])
    expect(ciRestored.verification.ok).toBe(true)

    // 5. Path traversal rejected fail-closed
    await expect(
      xlsxTool.execute({
        projectId,
        mode: 'verify',
        originalPath: '../escape.xlsx',
        editedPath: 'templates/edited.xlsx',
      }),
    ).rejects.toThrow(/traversal/i)
  })
})
