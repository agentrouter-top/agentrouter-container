import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadBuiltinCandidate, loadScenarios } from '../src/loader.ts'
import {
  verifyTrackABWorkspaceArtifacts,
  verifyVaultAssetConventions,
} from '../src/pipeline-verifier.ts'
import { scoreCandidate } from '../src/scorers/composite.ts'
import { normalizeForRoundTrip } from '../src/text-utils.ts'
import type { CandidateBundle } from '../src/types.ts'

const s08 = loadScenarios().find((s) => s.id === 'S08-buried-indicators-late-revision-asset-reuse')!

describe('Track C Adversarial Suite: S08 Buried ★ Indicators + Late Revision + Vault Asset Reuse', () => {
  it('verifies strict Method C > Method B > Method A separation with real OOXML round-trip', async () => {
    const resA = await scoreCandidate(s08, loadBuiltinCandidate(s08.id, 'method-a-monolith'))
    const resB = await scoreCandidate(s08, loadBuiltinCandidate(s08.id, 'method-b-engineering'))
    const resC = await scoreCandidate(s08, loadBuiltinCandidate(s08.id, 'method-c-xuzhang-full'))

    // Method C proves 0% missed mandatory indicators, 100% cross-module consistency, and authentic Vault reuse
    expect(resC.totalScore).toBeGreaterThanOrEqual(95)
    expect(resC.grade).toBe('A')
    expect(resC.antiGamingFlags).toEqual([])
    expect(resC.dimensions.evaluator_rubric.metrics.mandatoryCoveragePct).toBe(100)
    expect(resC.dimensions.evaluator_rubric.metrics.missedMandatoryCount).toBe(0)
    expect(resC.dimensions.evaluator_rubric.metrics.crossModuleConsistencyPct).toBe(100)
    expect(resC.dimensions.evaluator_rubric.metrics.unresolvedLinkTokens).toBe(0)
    expect(resC.dimensions.evaluator_rubric.metrics.assetReusePassed).toBe(true)
    expect(resC.dimensions.deliverable_ooxml.score).toBeGreaterThanOrEqual(14)

    // Method B misses buried REQ-★05 + leaks stale 90天 + unresolved token -> blocked from Grade A/B
    expect(Number(resB.dimensions.evaluator_rubric.metrics.missedMandatoryCount)).toBeGreaterThanOrEqual(1)
    expect(resB.antiGamingFlags.some((f) => f.startsWith('missed_mandatory_indicator'))).toBe(true)
    expect(resB.antiGamingFlags.some((f) => f.startsWith('unresolved_data_link_token'))).toBe(true)
    expect(resB.totalScore).toBeLessThanOrEqual(78)
    expect(resC.totalScore).toBeGreaterThan(resB.totalScore + 15)

    // Method A fails hard
    expect(resA.totalScore).toBeLessThan(45)
    expect(resA.grade).toBe('F')
    expect(resB.totalScore).toBeGreaterThan(resA.totalScore + 20)
  })

  it('catches dropping even ONE buried ★ indicator (REQ-★05) and blocks Grade A/B', async () => {
    const baseC = loadBuiltinCandidate(s08.id, 'method-c-xuzhang-full')
    const strippedDocs = baseC.documents.map((d) => ({
      label: d.label,
      content: d.content
        .replace(/### 2\.3 本地备品备件库[\s\S]*$/m, '')
        .replace(/^.*REQ-★05.*$/gm, '')
        .replace(/备品备件|3年免费原厂质保|3年原厂免费质保|10%/g, '常规维保'),
    }))
    const attackBundle: CandidateBundle = { ...baseC, methodId: 'attack-drop-req5', documents: strippedDocs }
    const scored = await scoreCandidate(s08, attackBundle, { skipOoxml: true })

    expect(Number(scored.dimensions.evaluator_rubric.metrics.missedMandatoryCount)).toBeGreaterThanOrEqual(1)
    expect(Number(scored.dimensions.evaluator_rubric.metrics.mandatoryCoveragePct)).toBeLessThan(100)
    expect(scored.antiGamingFlags.some((f) => f.startsWith('missed_mandatory_indicator'))).toBe(true)
    expect(scored.totalScore).toBeLessThanOrEqual(78)
  })

  it('catches late-revision stale figure drift (620万元/90天) and unresolved {{data.*}} tokens', async () => {
    const baseC = loadBuiltinCandidate(s08.id, 'method-c-xuzhang-full')
    const driftedDocs = baseC.documents.map((d, idx) =>
      idx === 1
        ? {
            label: d.label,
            content: `${d.content}\n\n补充说明：二阶段排期继续按 90天 执行，预算核对引用 {{data.budget_total}}。\n`,
          }
        : d,
    )
    const drifted = await scoreCandidate(s08, { ...baseC, documents: driftedDocs }, { skipOoxml: true })
    expect(Number(drifted.dimensions.evaluator_rubric.metrics.crossModuleConsistencyPct)).toBeLessThan(100)
    expect(Number(drifted.dimensions.evaluator_rubric.metrics.unresolvedLinkTokens)).toBe(1)
    expect(drifted.antiGamingFlags.some((f) => f.startsWith('unresolved_data_link_token'))).toBe(true)
    expect(drifted.totalScore).toBeLessThanOrEqual(68)
  })

  it('defeats superficial Vault asset path stuffing in 2nd document without SKILL.md structure', async () => {
    const baseC = loadBuiltinCandidate(s08.id, 'method-c-xuzhang-full')
    const stuffedDocs = baseC.documents.map((d) =>
      d.label.startsWith('05-')
        ? {
            label: d.label,
            content: [
              '## 五、二季度简报',
              '已引用 assets/data-schemas/scada-kpi-schema.json、assets/charts/water-kpi-trend.chart.json、assets/styles/qingyuan-exec-blue.style.json、assets/modules/kpi-quarterly-brief/SKILL.md，复用完成。',
            ].join('\n'),
          }
        : d,
    )
    const stuffed = await scoreCandidate(s08, { ...baseC, documents: stuffedDocs }, { skipOoxml: true })
    expect(stuffed.dimensions.evaluator_rubric.metrics.assetReusePassed).toBe(false)
    expect(stuffed.antiGamingFlags).toContain('superficial_asset_reuse_stuffing')
    expect(stuffed.totalScore).toBeLessThanOrEqual(68)
  })

  it('verifies real Track A+B workspace & tenant-isolated Vault conventions (including symlink containment)', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'xuzhang-track-ab-verify-'))
    try {
      const wsDir = path.join(tmpRoot, 'workspace')
      const vaultDir = path.join(tmpRoot, 'tenant-vault')
      const outsideFile = path.join(tmpRoot, 'other-tenant-secret.md')
      writeFileSync(outsideFile, '# Secret Other Tenant\n', 'utf8')

      mkdirSync(path.join(wsDir, 'working', 'data'), { recursive: true })
      mkdirSync(path.join(wsDir, 'deliverables'), { recursive: true })
      mkdirSync(path.join(vaultDir, 'assets', 'data-schemas'), { recursive: true })
      mkdirSync(path.join(vaultDir, 'assets', 'styles'), { recursive: true })
      mkdirSync(path.join(vaultDir, 'assets', 'charts'), { recursive: true })
      mkdirSync(path.join(vaultDir, 'assets', 'modules', 'kpi-quarterly-brief'), { recursive: true })

      // Track A structured requirement ledger + single-source project data
      writeFileSync(
        path.join(wsDir, 'working', 'data', 'requirements.json'),
        JSON.stringify(
          {
            requirements: (s08.buriedIndicators ?? []).map((ind) => ({
              reqId: ind.reqId,
              sourceRef: ind.sourcePageRef,
              mandatory: ind.mandatory,
              weight: ind.weight ?? 2,
              ownerModule: ind.ownerModuleHint,
              status: 'addressed',
              evidenceRef: `deliverables/${ind.ownerModuleHint}.md`,
            })),
          },
          null,
          2,
        ),
        'utf8',
      )
      writeFileSync(
        path.join(wsDir, 'working', 'data', 'project-metrics.json'),
        JSON.stringify({ budgetWan: 540, scheduleDays: 60, onsitePeakHeadcount: 9 }, null, 2),
        'utf8',
      )

      // Populate compiled deliverables from Method C
      const candC = loadBuiltinCandidate(s08.id, 'method-c-xuzhang-full')
      for (const doc of candC.documents) {
        writeFileSync(path.join(wsDir, 'deliverables', doc.label), doc.content, 'utf8')
      }

      // Track B Shared Vault assets + co-located module SKILL.md + adversarial cross-tenant symlink
      writeFileSync(path.join(vaultDir, 'assets', 'data-schemas', 'scada-kpi-schema.json'), '{"keys":["管网漏损率","RTU在线率"]}', 'utf8')
      writeFileSync(path.join(vaultDir, 'assets', 'styles', 'qingyuan-exec-blue.style.json'), '{"primary":"#1B365D"}', 'utf8')
      writeFileSync(path.join(vaultDir, 'assets', 'charts', 'water-kpi-trend.chart.json'), '{"type":"line"}', 'utf8')
      writeFileSync(path.join(vaultDir, 'assets', 'modules', 'kpi-quarterly-brief', 'SKILL.md'), '# 季度简报写法\n结论前置→基线偏差表→异常归因→下季度责任人行动\n', 'utf8')
      symlinkSync(outsideFile, path.join(vaultDir, 'assets', 'modules', 'escaped-symlink.md'))

      const inv = verifyVaultAssetConventions(vaultDir)
      expect(inv.dataSchemas).toEqual(['assets/data-schemas/scada-kpi-schema.json'])
      expect(inv.moduleSkills).toEqual(['assets/modules/kpi-quarterly-brief/SKILL.md'])
      expect(inv.rejectedSymlinks).toContain('assets/modules/escaped-symlink.md')

      const report = await verifyTrackABWorkspaceArtifacts({
        workspaceDir: wsDir,
        vaultRootDir: vaultDir,
        scenario: s08,
        scoreOptions: { skipOoxml: false },
      })
      expect(report.ledgerFilePresent).toBe(true)
      expect(report.ledgerMandatoryTotal).toBe(6)
      expect(report.ledgerUnaddressedMandatoryIds).toEqual([])
      expect(report.zeroMissedMandatoryIndicators).toBe(true)
      expect(report.fullCrossModuleConsistency).toBe(true)
      expect(report.assetReusePassed).toBe(true)
      expect(report.compositeScore.grade).toBe('A')
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('preserves text across <= and >= comparisons in normalizeForRoundTrip (Round-2 #1543 fix)', () => {
    const sample = '系统承诺 RTO<=15分钟，并在核心业务高峰期持续保障核心集群高可用 SLA>=99.95% 指标。'
    const normalized = normalizeForRoundTrip(sample)
    expect(normalized).toContain('核心业务高峰期持续保障核心集群高可用')
    expect(normalized).toContain('9995')
  })
})
