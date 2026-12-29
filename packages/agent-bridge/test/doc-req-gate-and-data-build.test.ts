import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { runSandboxDocAssemble } from '../src/doc-assembler.ts'
import { runSandboxDocCi } from '../src/doc-ci.ts'
import { assertSafeReadOnlySelectSql } from '../src/doc-data-sources.ts'
import { runSandboxDocLint } from '../src/doc-linter.ts'
import { runSandboxFactsLedger } from '../src/facts-ledger/index.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Track A: Deterministic Requirement Coverage Gate ("0 漏指标") & Data-Linked Build', () => {
  it('catches unmapped/unaddressed/unverified ★ mandatory indicators, auto-generates 《指标响应对照表》, and passes at 0 gaps without changing BRIDGE_MCP_TOOL_COUNT', async () => {
    const workDir = await makeTempDir('ar-track-a-req-')
    const projectId = 'prj_req_gate_1'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'working', 'chapters'), { recursive: true })

    // Verify MCP tool count unchanged and tools wired cleanly
    const tools = createBridgeTools({ client: {} as AgentBridgeClient, heartbeats: {} as HeartbeatManager, workDir })
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    const factsTool = tools.find((t) => t.name === 'container_facts_ledger')!
    const lintTool = tools.find((t) => t.name === 'container_doc_lint')!
    const ciTool = tools.find((t) => t.name === 'container_doc_ci_run')!

    // Draft chapter that addresses REQ-STAR-01 (SLA) + REQ-OPT-01, but leaves REQ-STAR-02 unmapped and REQ-STAR-03 stubbed
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '01-sla.md'),
      '# 服务保障与SLA\n\n针对 REQ-STAR-01 实质性指标，我们承诺 7×24 小时响应，故障 15 分钟内到达现场。\n',
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '02-security.md'),
      '# 安全架构\n\n本章节概述系统总体防护思路，尚未写入等保认证细节。\n',
      'utf8',
    )

    // Register 3 mandatory (★) indicators + 1 optional indicator via container_facts_ledger
    const upsertRes = (await factsTool.execute({
      projectId,
      action: 'upsert_requirements',
      requirements: [
        {
          reqId: 'REQ-STAR-01',
          title: '故障响应SLA',
          requirement: '★ 7×24小时响应且15分钟内到场',
          sourceRef: 'inputs/rfp.pdf#p12-§3.1',
          mandatory: true,
          weight: 10,
          category: 'sla',
          ownerModule: 'working/chapters/01-sla.md',
          status: 'addressed',
          responseSummary: '承诺7×24小时响应，15分钟到场',
          deviationNote: '无偏离',
          evidenceRef: 'working/chapters/01-sla.md#REQ-STAR-01',
        },
        {
          reqId: 'REQ-STAR-02',
          title: 'ISO27001资质',
          requirement: '★ 必须具备有效期内ISO27001信息安全管理体系认证',
          sourceRef: 'inputs/rfp.pdf#p4-§1.3',
          mandatory: true,
          weight: 0,
          category: 'qualification',
          status: 'unmapped',
        },
        {
          reqId: 'REQ-STAR-03',
          title: '等保三级测评',
          requirement: '★ 平台需通过国家信息安全等级保护三级测评',
          sourceRef: 'inputs/rfp.pdf#p27-§5.4',
          mandatory: true,
          weight: 8,
          category: 'security',
          ownerModule: 'working/chapters/02-security.md',
          status: 'addressed', // Stub chapter claims addressed WITHOUT mentioning reqId or keywords!
          evidenceRef: 'working/chapters/02-security.md#等保三级',
          keywords: ['等保三级', '等级保护三级'],
        },
        {
          reqId: 'REQ-OPT-01',
          title: '培训方案',
          sourceRef: 'inputs/rfp.pdf#p31-§6.2',
          mandatory: false,
          weight: 3,
          status: 'unmapped',
        },
      ],
    })) as { ok: boolean; added: number; summary: { mandatoryTotal: number } }
    expect(upsertRes.ok).toBe(true)
    expect(upsertRes.added).toBe(4)
    expect(upsertRes.summary.mandatoryTotal).toBe(3)

    // 1. Both container_doc_lint AND container_doc_ci_run MUST mechanically FAIL on the 2 ★ gaps (REQ-STAR-02 unmapped + REQ-STAR-03 unverified stub!)
    const lintFail = (await lintTool.execute({
      projectId,
      paths: ['working/chapters'],
      emitComplianceMatrix: true,
    })) as { ok: boolean; issues: Array<{ rule: string; matched?: string }>; requirementCoverage?: { mandatoryGapCount: number; gaps: Array<{ reqId: string; reason: string }>; complianceMatrixMarkdown?: string } }
    expect(lintFail.ok).toBe(false)
    expect(lintFail.requirementCoverage?.mandatoryGapCount).toBe(2)
    expect(lintFail.requirementCoverage?.gaps.map((g) => `${g.reqId}:${g.reason}`)).toEqual([
      'REQ-STAR-02:unmapped_mandatory',
      'REQ-STAR-03:evidence_not_verified_in_doc',
      'REQ-OPT-01:unmapped_optional',
    ])
    expect(lintFail.requirementCoverage?.complianceMatrixMarkdown).toContain('## 指标响应对照表 / 偏离表')
    expect(lintFail.requirementCoverage?.complianceMatrixMarkdown).toContain('★ 废标/必响应')

    const ciFail = (await ciTool.execute({
      projectId,
      paths: ['working/chapters'],
    })) as { ok: boolean; blocked: boolean; findings: Array<{ rule: string; matched?: string }> }
    expect(ciFail.ok).toBe(false)
    expect(ciFail.blocked).toBe(true)
    expect(ciFail.findings.some((f) => f.rule === 'requirement_coverage' && f.matched === 'REQ-STAR-02')).toBe(true)
    expect(ciFail.findings.some((f) => f.rule === 'requirement_coverage' && f.matched === 'REQ-STAR-03')).toBe(true)

    // 2. Fix both ★ indicators + write real evidence into chapters -> 0 mandatory gaps PASS!
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '02-security.md'),
      '# 安全架构与资质\n\n- REQ-STAR-02：已持有效期内 ISO27001 认证（证书编号 ISO-2026-001）。\n- REQ-STAR-03：系统已通过国家信息安全等级保护三级（等保三级）测评备案。\n',
      'utf8',
    )
    await factsTool.execute({
      projectId,
      action: 'upsert_requirements',
      requirements: [
        {
          reqId: 'REQ-STAR-02',
          ownerModule: 'working/chapters/02-security.md',
          status: 'addressed',
          deviationNote: '无偏离',
          evidenceRef: 'working/chapters/02-security.md#REQ-STAR-02',
        },
        {
          reqId: 'REQ-OPT-01',
          ownerModule: 'working/chapters/01-sla.md',
          status: 'addressed',
          deviationNote: '无偏离',
          evidenceRef: 'working/chapters/01-sla.md',
        },
      ],
    })

    const ciPass = (await ciTool.execute({
      projectId,
      paths: ['working/chapters'],
      complianceMatrixOutputPath: 'deliverables/compliance-matrix.md',
    })) as { ok: boolean; requirementCoverage?: { mandatoryGapCount: number; complianceMatrixPath?: string } }
    expect(ciPass.ok).toBe(true)
    expect(ciPass.requirementCoverage?.mandatoryGapCount).toBe(0)
    expect(ciPass.requirementCoverage?.complianceMatrixPath).toBe('deliverables/compliance-matrix.md')
    const matrixOnDisk = await readFile(path.join(sandboxDir, 'deliverables', 'compliance-matrix.md'), 'utf8')
    expect(matrixOnDisk).toContain('已完整响应 **3 项**，缺口 **0 项**')
    expect(matrixOnDisk).toContain('REQ-STAR-01')
    expect(matrixOnDisk).toContain('REQ-STAR-02')
    expect(matrixOnDisk).toContain('REQ-STAR-03')
  })

  it('compiles master_doc.yaml from JSON + CSV + read-only SQLite + SVG diagram + compliance matrix and refreshes ALL artifacts when source data changes (60d -> 45d)', async () => {
    const sandboxDir = await makeTempDir('ar-track-a-build-')
    await mkdir(path.join(sandboxDir, 'working', 'data'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'working', 'chapters'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'working', 'diagrams'), { recursive: true })

    // 1. Canonical structured data sources: JSON + CSV + SQLite
    await writeFile(
      path.join(sandboxDir, 'working', 'data', 'schedule.json'),
      JSON.stringify({ totalDays: 60, phase1Days: 20, launchLabel: '60天交付里程碑' }, null, 2),
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'working', 'data', 'staffing.csv'),
      '姓名,角色,工期投入\n张工,项目经理,"60天,全程驻场"\n李工,架构师,40天\n',
      'utf8',
    )
    const dbPath = path.join(sandboxDir, 'working', 'data', 'budget.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE budget_items (item TEXT, amount_wan REAL); INSERT INTO budget_items VALUES (\'平台研发\', 320), (\'运维实施\', 180);')
    db.close()

    await runSandboxFactsLedger({
      sandboxDir,
      action: 'upsert_requirements',
      requirements: [
        {
          reqId: 'REQ-SCH-01',
          title: '交付总工期',
          sourceRef: 'inputs/rfp.pdf#p8',
          mandatory: true,
          ownerModule: 'working/chapters/01-summary.md',
          status: 'addressed',
          responseSummary: '严格按合同周期交付',
          evidenceRef: 'working/chapters/01-summary.md#REQ-SCH-01',
        },
      ],
    })

    // 2. Data-linked diagram spec (labels reference {{data.schedule.*}})
    await writeFile(
      path.join(sandboxDir, 'working', 'diagrams', 'timeline.json'),
      JSON.stringify({
        type: 'flowchart',
        title: '交付路线图（总工期 {{data.schedule.totalDays}} 天）',
        direction: 'LR',
        nodes: [
          { id: 'n1', label: '需求设计 {{data.schedule.phase1Days}}天' },
          { id: 'n2', label: '{{data.schedule.launchLabel}}' },
        ],
        edges: [{ from: 'n1', to: 'n2' }],
      }),
      'utf8',
    )

    // 3. Canonical `master_doc.yaml` + modular chapter referencing JSON, CSV, SQLite, SVG diagram & compliance matrix
    await writeFile(
      path.join(sandboxDir, 'working', 'master_doc.yaml'),
      [
        'title: 智慧园区投标方案',
        'sections:',
        '  - id: summary',
        '    title: 执行摘要与报价',
        '    path: chapters/01-summary.md',
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '01-summary.md'),
      [
        '## 执行摘要（REQ-SCH-01）',
        '',
        '本项目承诺总工期 **{{data.schedule.totalDays}}天**，合同总报价 **{{data.fin.summary.total_wan}}万元**，核心团队共 **{{data.staffing._count}}人**。',
        '',
        '### 团队投入表',
        '{{data_table:staffing}}',
        '',
        '### 预算明细（SQLite 实时汇总）',
        '{{data_table:fin.items}}',
        '',
        '### 交付路线图',
        '{{diagram:working/diagrams/timeline.json}}',
        '',
        '{{compliance_matrix}}',
        '',
      ].join('\n'),
      'utf8',
    )

    const sqliteDataSources = [
      {
        namespace: 'fin',
        type: 'sqlite' as const,
        path: 'working/data/budget.sqlite',
        queries: {
          summary: 'SELECT SUM(amount_wan) AS total_wan FROM budget_items',
          items: 'SELECT item AS 科目, amount_wan AS 金额万元 FROM budget_items ORDER BY amount_wan DESC',
        },
      },
    ]

    // First build (60 days, 500万)
    const build1 = await runSandboxDocAssemble({
      sandboxDir,
      dataSources: sqliteDataSources,
      outputPath: 'deliverables/proposal.md',
      failOnUnresolvedData: true,
    })
    expect(build1.ok).toBe(true)
    expect(build1.manifest.complianceMatrixEmbedded).toBe(true)
    expect(build1.manifest.dataSources?.length).toBeGreaterThanOrEqual(3)
    const out1 = await readFile(path.join(sandboxDir, 'deliverables', 'proposal.md'), 'utf8')
    expect(out1).toContain('**60天**')
    expect(out1).toContain('**500万元**')
    expect(out1).toContain('**2人**')
    expect(out1).toContain('| 张工 | 项目经理 | 60天,全程驻场 |')
    expect(out1).toContain('| 平台研发 | 320 |')
    expect(out1).toContain('## 指标响应对照表 / 偏离表')
    const svg1Path = build1.manifest.diagrams![0]!.svgPath
    const svg1 = await readFile(path.join(sandboxDir, svg1Path), 'utf8')
    expect(svg1).toContain('60 天')

    // Late customer revision: change schedule 60 -> 45 days + update SQLite budget 500 -> 450万!
    await writeFile(
      path.join(sandboxDir, 'working', 'data', 'schedule.json'),
      JSON.stringify({ totalDays: 45, phase1Days: 15, launchLabel: '45天极速交付' }, null, 2),
      'utf8',
    )
    const db2 = new DatabaseSync(dbPath)
    db2.exec("UPDATE budget_items SET amount_wan = 130 WHERE item = '运维实施';")
    db2.close()

    const build2 = await runSandboxDocAssemble({
      sandboxDir,
      dataSources: sqliteDataSources,
      outputPath: 'deliverables/proposal.md',
      failOnUnresolvedData: true,
    })
    expect(build2.ok).toBe(true)
    expect(build2.manifest.diagrams![0]!.rendered).toBe(true) // Cache invalidated cleanly by data change!
    const out2 = await readFile(path.join(sandboxDir, 'deliverables', 'proposal.md'), 'utf8')
    expect(out2).toContain('**45天**')
    expect(out2).toContain('**450万元**')
    expect(out2).not.toContain('**60天**')
    const svg2 = await readFile(path.join(sandboxDir, svg1Path), 'utf8')
    expect(svg2).toContain('45 天')
    expect(svg2).toContain('45天极速交付')
  })

  it('catches cross-module fact contradictions, unresolved {{data.*}} links, SQLite non-SELECT attacks, symlink escapes, and supports SQLite requirements storage', async () => {
    const sandboxDir = await makeTempDir('ar-track-a-sec-')
    const outsideDir = await makeTempDir('ar-track-a-out-')
    await mkdir(path.join(sandboxDir, 'working', 'data'), { recursive: true })
    await writeFile(path.join(outsideDir, 'secret.json'), '{"secret":"boom"}', 'utf8')

    // 1. SQLite read-only SQL safety gate
    expect(assertSafeReadOnlySelectSql('SELECT count(*) AS n FROM items;')).toBe('SELECT count(*) AS n FROM items')
    expect(() => assertSafeReadOnlySelectSql('DELETE FROM items')).toThrow(/SELECT|WITH/i)
    expect(() => assertSafeReadOnlySelectSql('SELECT 1; DROP TABLE items')).toThrow(/single SELECT/i)
    expect(() => assertSafeReadOnlySelectSql('PRAGMA table_info(items)')).toThrow(/SELECT|WITH/i)
    expect(() => assertSafeReadOnlySelectSql('WITH x AS (SELECT 1) ATTACH DATABASE \'/tmp/x\' AS a')).toThrow(/disallowed/i)

    // 2. Symlink escape on working/data/requirements.json rejected
    await symlink(path.join(outsideDir, 'secret.json'), path.join(sandboxDir, 'working', 'data', 'evil-req.json'))
    await expect(
      runSandboxFactsLedger({ sandboxDir, action: 'list_requirements', requirementsPath: 'working/data/evil-req.json' }),
    ).rejects.toThrow(/symlink|unsafe/i)

    // 3. Optional SQLite-backed requirements ledger round-trip
    await runSandboxFactsLedger({
      sandboxDir,
      action: 'upsert_requirements',
      requirementsPath: 'working/data/requirements.sqlite',
      requirements: [
        { reqId: 'SQL-REQ-1', title: 'SQLite存储校验', sourceRef: 'rfp#p1', mandatory: true, status: 'unmapped' },
      ],
    })
    const listedSql = (await runSandboxFactsLedger({
      sandboxDir,
      action: 'list_requirements',
      requirementsPath: 'working/data/requirements.sqlite',
    })) as { requirements: Array<{ reqId: string }> }
    expect(listedSql.requirements.map((r) => r.reqId)).toEqual(['SQL-REQ-1'])

    // 4. Cross-module fact contradiction + unresolved {{data.*}} link caught by BOTH doc_lint and doc_ci_run
    await runSandboxFactsLedger({
      sandboxDir,
      action: 'upsert',
      facts: [{ key: 'total_budget', label: '项目总预算', value: '450万元', authority: 'client_confirmed' }],
    })
    await writeFile(
      path.join(sandboxDir, 'working', 'bad.md'),
      '# 报价\n\n项目总预算：600万元。\n工期：{{data.schedule.missingKey}}。\n',
      'utf8',
    )
    const lintRes = await runSandboxDocLint({ sandboxDir, paths: ['working/bad.md'] })
    expect(lintRes.ok).toBe(false)
    expect(lintRes.issues.some((i) => i.rule === 'unresolved-data-link')).toBe(true)
    expect(lintRes.issues.some((i) => i.rule === 'fact-contradiction')).toBe(true)

    const ciRes = await runSandboxDocCi({ sandboxDir, paths: ['working/bad.md'] })
    expect(ciRes.ok).toBe(false)
    expect(ciRes.findings.some((f) => f.rule === 'data_link_integrity')).toBe(true)
    expect(ciRes.findings.some((f) => f.rule === 'numeric_consistency')).toBe(true)
  })
})
