// Comprehensive tests for `container_facts_ledger` (Wave 8 PR C):
//   - `upsert` + bounded 10-revision value history + `syncFlatFactsPath`
//   - `get` / `list` filtering by key, keys[], category, authority, and substring query
//   - `delete` + flat facts resync
//   - `detect_conflicts` catching real contradictions across `.md`, `.docx`, and `.xlsx`
//   - `export_flat_facts` end-to-end round-trip with `runSandboxDocAssemble` (`{{fact.*}}`)
//     AND `runSandboxDocCi` (`numeric_consistency`)
//   - Sandbox path traversal rejection + MCP tool registration
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runSandboxDocAssemble } from '../src/doc-assembler.ts'
import { runSandboxDocCi } from '../src/doc-ci.ts'
import { runSandboxFactsLedger, type FactConflict, type FactRecord } from '../src/facts-ledger/index.ts'
import { writeZipEntries } from '../src/ooxml-zip-xml.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'

const tmpDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-facts-ledger-'))
  tmpDirs.push(dir)
  return dir
}

function buildSimpleDocx(paragraphs: string[]): Buffer {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${body}</w:body>
</w:document>`
  return writeZipEntries([{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8') }])
}

function buildSimpleXlsx(rows: Array<[string, string]>): Buffer {
  const rowsXml = rows
    .map(
      ([k, v], idx) =>
        `<row r="${idx + 1}"><c r="A${idx + 1}" t="inlineStr"><is><t>${k}</t></is></c><c r="B${idx + 1}" t="inlineStr"><is><t>${v}</t></is></c></row>`,
    )
    .join('')
  return writeZipEntries([
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="预算表" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
        'utf8',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
        'utf8',
      ),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rowsXml}</sheetData>
</worksheet>`,
        'utf8',
      ),
    },
  ])
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('container_facts_ledger: Provenance-Backed Project Facts Ledger', () => {
  it('supports upsert with bounded 10-revision history, get/list filters, and delete', async () => {
    const dir = await makeTempDir()

    const first = await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      syncFlatFactsPath: 'facts.json',
      facts: [
        {
          key: 'budget_cap',
          label: '项目预算上限',
          value: '400万元',
          unit: '万元',
          category: 'commercial',
          aliases: ['总预算', '最高限价'],
          authority: 'official_issued',
          source: { path: 'refs/rfp-v1.pdf', locator: 'page:12', quote: '本项目最高限价为400万元' },
        },
        {
          key: 'sla_uptime',
          label: '系统可用性',
          value: '99.9%',
          category: 'sla',
          authority: 'client_confirmed',
          source: { path: 'refs/minutes.md', locator: 'L18' },
        },
        {
          key: 'team_size',
          label: '拟派团队人数',
          value: '12人',
          category: 'org',
          authority: 'working_assumption',
        },
      ],
    })
    expect(first.ok).toBe(true)
    expect(first.totalFacts).toBe(3)
    expect(first.added).toEqual(['budget_cap', 'sla_uptime', 'team_size'])

    // Update budget_cap 12 times to verify history is bounded to last 10 revisions
    for (let i = 1; i <= 12; i += 1) {
      await runSandboxFactsLedger({
        sandboxDir: dir,
        action: 'upsert',
        facts: [
          {
            key: 'budget_cap',
            value: `${400 + i * 10}万元`,
            authority: 'official_issued',
            source: { path: `refs/rfp-v${i + 1}.pdf`, locator: `page:${i}` },
          },
        ],
      })
    }

    const got = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'get',
      key: 'budget_cap',
    })) as { found: boolean; fact: FactRecord }
    expect(got.found).toBe(true)
    expect(got.fact.value).toBe('520万元')
    expect(got.fact.history).toHaveLength(10)
    expect(got.fact.history![0]!.previousValue).toBe('510万元')
    expect(got.fact.history![9]!.previousValue).toBe('420万元')

    // List filters
    const byCategory = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'list',
      category: 'sla',
    })) as { matchedCount: number; facts: FactRecord[] }
    expect(byCategory.matchedCount).toBe(1)
    expect(byCategory.facts[0]!.key).toBe('sla_uptime')

    const byQuery = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'list',
      query: '最高限价',
    })) as { matchedCount: number; facts: FactRecord[] }
    expect(byQuery.matchedCount).toBe(1)
    expect(byQuery.facts[0]!.key).toBe('budget_cap')

    // Delete + resync flat facts
    const del = await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'delete',
      key: 'team_size',
      syncFlatFactsPath: 'facts.json',
    })
    expect(del.deleted).toBe(true)
    expect(del.totalFacts).toBe(2)
    const syncedJson = JSON.parse(await readFile(path.join(dir, 'facts.json'), 'utf8')) as Record<
      string,
      string
    >
    expect(syncedJson).toEqual({ budget_cap: '520万元', sla_uptime: '99.9%' })
  })

  it('detects conflicts across .md, .docx, and .xlsx using keys, labels, and aliases', async () => {
    const dir = await makeTempDir()

    await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      facts: [
        {
          key: 'budget_cap',
          label: '项目预算上限',
          value: '480万元',
          unit: '万元',
          category: 'commercial',
          aliases: ['最高限价', '总预算'],
          authority: 'official_issued',
          source: { path: 'refs/rfp.pdf', locator: 'page:4' },
        },
        {
          key: 'delivery_days',
          label: '交付周期',
          value: '30个工作日',
          category: 'schedule',
          authority: 'working_assumption',
        },
      ],
    })

    await writeFile(
      path.join(dir, 'proposal.md'),
      [
        '# 报价说明',
        '本项目最高限价：520万元。',
        '预计交付周期：45个工作日。',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      path.join(dir, 'contract.docx'),
      buildSimpleDocx([
        '本合同总预算为 500万元，请财务复核。',
        '交付周期：30个工作日（与台账一致，不应误报）。',
      ]),
    )
    await writeFile(
      path.join(dir, 'budget.xlsx'),
      buildSimpleXlsx([
        ['项目预算上限', '510万元'],
        ['交付周期', '30个工作日'],
      ]),
    )

    const scan = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'detect_conflicts',
      paths: ['proposal.md', 'contract.docx', 'budget.xlsx'],
    })) as {
      ok: boolean
      summary: { errors: number; warnings: number; total: number }
      conflicts: FactConflict[]
    }

    expect(scan.ok).toBe(false)
    expect(scan.summary.errors).toBe(3)
    expect(scan.summary.warnings).toBe(1)
    expect(scan.conflicts.some((c) => c.path === 'proposal.md' && c.foundValue === '520万元' && c.severity === 'error')).toBe(true)
    expect(scan.conflicts.some((c) => c.path === 'proposal.md' && c.foundValue === '45个工作日' && c.severity === 'warn')).toBe(true)
    expect(scan.conflicts.some((c) => c.path === 'contract.docx' && c.foundValue === '500万元' && c.severity === 'error')).toBe(true)
    expect(scan.conflicts.some((c) => c.path === 'budget.xlsx' && c.foundValue === '510万元' && c.locator === '预算表!B1')).toBe(true)
  })

  it('round-trips export_flat_facts with runSandboxDocAssemble ({{fact.*}}) and runSandboxDocCi (numeric_consistency)', async () => {
    const dir = await makeTempDir()

    // 1. Seed project config and modular chapter
    await writeFile(
      path.join(dir, 'doc-project.json'),
      JSON.stringify(
        {
          title: '智慧园区建设方案',
          outputPath: 'deliverables/final.md',
          sources: [{ path: 'chapters/01-commercial.md', title: '商务概览' }],
        },
        null,
        2,
      ),
      'utf8',
    )
    await mkdir(path.join(dir, 'chapters'), { recursive: true })
    await writeFile(
      path.join(dir, 'chapters/01-commercial.md'),
      '项目预算上限：{{fact.预算上限}}，系统可用性：{{fact.sla_uptime}}。\n',
      'utf8',
    )
    await writeFile(
      path.join(dir, '.docci.json'),
      JSON.stringify(
        {
          targets: ['deliverables/final.md'],
          rules: [{ id: 'num-check', type: 'numeric_consistency', severity: 'error', enabled: true }],
        },
        null,
        2,
      ),
      'utf8',
    )

    // 2. Populate Facts Ledger & export facts.json linked into doc-project.json
    await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      facts: [
        { key: '预算上限', value: '480万元', authority: 'official_issued' },
        { key: 'sla_uptime', value: '99.9%', authority: 'client_confirmed' },
      ],
    })
    const exported = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'export_flat_facts',
      outputPath: 'facts.json',
      ensureDocProjectLinked: true,
    })) as {
      ok: boolean
      factCount: number
      docProjectCompatibility: { exists: boolean; referencedInFactsFiles: boolean; updated: boolean }
    }
    expect(exported.ok).toBe(true)
    expect(exported.factCount).toBe(2)
    expect(exported.docProjectCompatibility).toMatchObject({
      exists: true,
      referencedInFactsFiles: true,
      updated: true,
    })

    // 3. Assemble modular doc -> {{fact.*}} interpolated from facts.json
    const assembled = await runSandboxDocAssemble({ sandboxDir: dir })
    expect(assembled.ok).toBe(true)
    const finalMd = await readFile(path.join(dir, 'deliverables/final.md'), 'utf8')
    expect(finalMd).toContain('项目预算上限：480万元')
    expect(finalMd).toContain('系统可用性：99.9%')

    // 4. Document CI `numeric_consistency` passes on assembled doc
    const ciPass = await runSandboxDocCi({ sandboxDir: dir })
    expect(ciPass.ok).toBe(true)
    expect(ciPass.findings).toHaveLength(0)

    // 5. Introduce contradictory number -> `numeric_consistency` catches mismatch against exported facts.json!
    await writeFile(
      path.join(dir, 'deliverables/bad-draft.md'),
      '本方案预算上限：550万元。\n',
      'utf8',
    )
    const ciFail = await runSandboxDocCi({
      sandboxDir: dir,
      paths: ['deliverables/bad-draft.md'],
    })
    expect(ciFail.ok).toBe(false)
    expect(ciFail.findings.some((f) => f.rule === 'numeric_consistency' && f.matched?.includes('550万元'))).toBe(true)
  })

  it('rejects sandbox path escape and exposes container_facts_ledger over createBridgeTools', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_facts_mcp'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })

    await expect(
      runSandboxFactsLedger({
        sandboxDir,
        action: 'list',
        ledgerPath: '../outside.json',
      }),
    ).rejects.toThrow(/Path traversal/i)

    const tools = createBridgeTools({
      client: {} as unknown as AgentBridgeClient,
      heartbeats: {} as unknown as HeartbeatManager,
      workDir,
    })
    const ledgerTool = tools.find((t) => t.name === 'container_facts_ledger')
    expect(ledgerTool).toBeDefined()

    const up = (await ledgerTool!.execute({
      projectId,
      action: 'upsert',
      facts: [{ key: 'budget', value: '480万元', authority: 'client_confirmed' }],
    })) as { ok: boolean; totalFacts: number }
    expect(up.ok).toBe(true)
    expect(up.totalFacts).toBe(1)
  })
})
