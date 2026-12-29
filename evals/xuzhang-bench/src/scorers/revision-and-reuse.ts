// Late-Revision Cross-Module Sync, Unresolved Data-Link Detection, 2nd-Document Vault Asset Reuse,
// and Combined Requirement+Revision+Reuse Orchestrator for Dimension 4.
import type { HeadingSection, ParsedMdTable } from '../markdown-utils.ts'
import {
  FENCE_LINE_RE,
  clamp,
  countCjkChars,
  isReconciliationLine,
  makeSnippet,
  round2,
  splitLines,
} from '../text-utils.ts'
import type {
  AssetReuseSpec,
  BenchmarkScenario,
  CandidateBundle,
  LateRevisionSyncSpec,
  ScoreFinding,
  SubCheckResult,
} from '../types.ts'
import { evalBuriedIndicators, testRegexOrSubstring } from './requirement-coverage.ts'

const UNRESOLVED_LINK_RE = /\{\{\s*(?:data|fact|req|chart|vault|module)\.[A-Za-z0-9_.-]+\s*\}\}/g

export interface RequirementAndReuseEvalResult {
  score: number
  maxScore: number
  mandatoryTotal: number
  missedMandatoryCount: number
  missedMandatoryIds: string[]
  mandatoryCoveragePct: number
  deviationMatrixCoveredCount: number
  syncedMetricsPassed: number
  syncedMetricsTotal: number
  crossModuleConsistencyPct: number
  lateRevisionStaleLeaks: number
  unresolvedLinkTokens: number
  assetReuseChecked: boolean
  assetReusePassed: boolean
  assetPathMatches: number
  skillPatternMatches: number
  superficialStuffing: boolean
  findings: ScoreFinding[]
  subChecks: SubCheckResult[]
  antiGamingFlags: string[]
}

function evalLateRevisionSync(
  spec: LateRevisionSyncSpec,
  bundle: CandidateBundle,
  sections: readonly HeadingSection[],
  findings: ScoreFinding[],
  antiGamingFlags: string[],
) {
  let syncedPassed = 0
  let staleLeaks = 0
  let unresolvedTokens = 0

  if (spec.forbidUnresolvedLinkTokens !== false) {
    for (const doc of bundle.documents) {
      const lines = splitLines(doc.content)
      let inFence = false
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!
        if (FENCE_LINE_RE.test(line)) {
          inFence = !inFence
          continue
        }
        if (inFence) continue
        UNRESOLVED_LINK_RE.lastIndex = 0
        const hits = line.match(UNRESOLVED_LINK_RE)
        if (hits) {
          unresolvedTokens += hits.length
          findings.push({
            dimension: 'evaluator_rubric',
            rule: 'unresolved_data_link_token',
            severity: 'error',
            file: doc.label,
            line: i + 1,
            message: `数据联动编译残留未解析占位符 ${hits.join('、')}`,
            snippet: makeSnippet(line),
            penalty: 3,
          })
        }
      }
    }
    if (unresolvedTokens > 0) antiGamingFlags.push(`unresolved_data_link_token(${unresolvedTokens})`)
  }

  for (const metric of spec.syncedMetrics) {
    let matchedSections = 0
    for (const sec of sections) {
      const secText = `${sec.heading} ${sec.blocks.map((b) => b.text).join(' ')}`
      const hintMatched =
        metric.requiredSectionHints.length === 0 ||
        metric.requiredSectionHints.some(
          (h) =>
            sec.heading.toLowerCase().includes(h.toLowerCase()) ||
            sec.file.toLowerCase().includes(h.toLowerCase()),
        )
      if (hintMatched && testRegexOrSubstring(secText, metric.revisedValuePattern)) {
        matchedSections += 1
      }
    }

    let metricStale = 0
    for (const doc of bundle.documents) {
      const lines = splitLines(doc.content)
      let inFence = false
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!
        if (FENCE_LINE_RE.test(line)) {
          inFence = !inFence
          continue
        }
        if (inFence || isReconciliationLine(line)) continue
        for (const stalePat of metric.stalePatterns) {
          if (testRegexOrSubstring(line, stalePat)) {
            metricStale += 1
            staleLeaks += 1
            findings.push({
              dimension: 'evaluator_rubric',
              rule: 'late_revision_stale_drift',
              severity: 'error',
              file: doc.label,
              line: i + 1,
              message: `后期修订指标「${metric.label}」未完成全模块同步，残留旧口径（${stalePat}）`,
              snippet: makeSnippet(line),
              penalty: 3,
            })
            break
          }
        }
      }
    }

    if (matchedSections >= metric.minSyncedSections && metricStale === 0) {
      syncedPassed += 1
    } else if (matchedSections < metric.minSyncedSections) {
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'late_revision_incomplete_sync',
        severity: 'error',
        message: `后期修订指标「${metric.label}」跨模块联动不足（仅 ${matchedSections}/${metric.minSyncedSections} 个目标章节更新为新口径）`,
        penalty: 2.5,
      })
    }
  }

  const total = spec.syncedMetrics.length
  const pct =
    total > 0
      ? round2(clamp((syncedPassed / total) * 100 - staleLeaks * 15 - unresolvedTokens * 20, 0, 100))
      : 100
  return { syncedPassed, total, pct, staleLeaks, unresolvedTokens }
}

function evalAssetReuse(
  spec: AssetReuseSpec,
  bundle: CandidateBundle,
  tables: readonly ParsedMdTable[],
  findings: ScoreFinding[],
  antiGamingFlags: string[],
) {
  let docRe: RegExp
  try {
    docRe = new RegExp(spec.secondaryDocPattern, 'i')
  } catch {
    docRe = new RegExp(spec.secondaryDocPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  }
  const secondaryDocs = bundle.documents.filter((d) => docRe.test(d.label))
  if (secondaryDocs.length === 0) {
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'vault_asset_reuse_missing_doc',
      severity: 'error',
      message: `缺少第二份复用资产文档（预期匹配 ${spec.secondaryDocPattern}），未验证图表/样式/模块 SKILL.md 跨文档复利复用`,
      penalty: 2.5,
    })
    return { passed: false, ratio: 0, assetPathMatches: 0, skillPatternMatches: 0, superficialStuffing: false }
  }

  const secRaw = secondaryDocs.map((d) => d.content).join('\n')
  const secFlat = secRaw.replace(/\s+/g, ' ')
  const secCjk = countCjkChars(secRaw)
  const minCjk = spec.minSecondaryDocCjk ?? 220
  const assetPathMatches = spec.vaultAssetPaths.filter((p) => secRaw.toLowerCase().includes(p.toLowerCase())).length
  const minAssets = spec.minAssetPathMatches ?? Math.min(2, spec.vaultAssetPaths.length)
  const skillPatternMatches = spec.requiredSkillPatterns.filter((p) => testRegexOrSubstring(secFlat, p.pattern)).length
  const secLabels = new Set(secondaryDocs.map((d) => d.label))
  const hasSchemaTable =
    !spec.requireConsistentSchemaTable || tables.some((t) => secLabels.has(t.file) && t.rows.length >= 2)

  const superficialStuffing =
    assetPathMatches >= minAssets &&
    (secCjk < minCjk || skillPatternMatches < Math.max(1, spec.requiredSkillPatterns.length - 1) || !hasSchemaTable)
  if (superficialStuffing) {
    antiGamingFlags.push('superficial_asset_reuse_stuffing')
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'superficial_asset_reuse_stuffing',
      severity: 'error',
      message: `反刷分拦截：第二份文档仅堆砌 Vault 资产路径（命中 ${assetPathMatches} 条），但未按模块 SKILL.md 展开实质指标表格与解读结构（字数=${secCjk}/${minCjk}，结构命中=${skillPatternMatches}/${spec.requiredSkillPatterns.length}）`,
      penalty: 3,
    })
    return { passed: false, ratio: 0, assetPathMatches, skillPatternMatches, superficialStuffing: true }
  }

  const assetRatio = minAssets > 0 ? Math.min(1, assetPathMatches / minAssets) : 1
  const skillRatio = spec.requiredSkillPatterns.length > 0 ? skillPatternMatches / spec.requiredSkillPatterns.length : 1
  const cjkRatio = Math.min(1, secCjk / Math.max(1, minCjk))
  const tableOk = hasSchemaTable ? 1 : 0.3
  const ratio = round2(assetRatio * 0.3 + skillRatio * 0.45 + cjkRatio * 0.15 + tableOk * 0.1)
  const passed =
    assetPathMatches >= minAssets &&
    skillPatternMatches === spec.requiredSkillPatterns.length &&
    secCjk >= minCjk &&
    hasSchemaTable

  if (!passed) {
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'vault_asset_reuse_incomplete',
      severity: 'warn',
      message: `第二份文档 Vault 资产复用不完整：资产路径=${assetPathMatches}/${minAssets}，模块 SKILL.md 写法结构=${skillPatternMatches}/${spec.requiredSkillPatterns.length}，正文=${secCjk}/${minCjk}字，数据表=${hasSchemaTable ? '有' : '缺'}`,
    })
  }
  return { passed, ratio, assetPathMatches, skillPatternMatches, superficialStuffing: false }
}

export function evaluateRequirementAndReuse(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
  sections: readonly HeadingSection[],
  tables: readonly ParsedMdTable[],
  maxScore = 6,
): RequirementAndReuseEvalResult {
  const findings: ScoreFinding[] = []
  const subChecks: SubCheckResult[] = []
  const antiGamingFlags: string[] = []

  const indicators = scenario.buriedIndicators ?? []
  const revSpec = scenario.lateRevisionSync
  const reuseSpec = scenario.assetReuse

  const indRes =
    indicators.length > 0
      ? evalBuriedIndicators(indicators, sections, tables, findings, antiGamingFlags)
      : { ratio: 1, mandatoryTotal: 0, missedMandatoryCount: 0, missedMandatoryIds: [], mandatoryCoveragePct: 100, deviationCovered: 0 }

  const revRes = revSpec
    ? evalLateRevisionSync(revSpec, bundle, sections, findings, antiGamingFlags)
    : { syncedPassed: 0, total: 0, pct: 100, staleLeaks: 0, unresolvedTokens: 0 }

  const reuseRes = reuseSpec
    ? evalAssetReuse(reuseSpec, bundle, tables, findings, antiGamingFlags)
    : { passed: true, ratio: 1, assetPathMatches: 0, skillPatternMatches: 0, superficialStuffing: false }

  const activeParts: Array<{ weight: number; ratio: number }> = []
  if (indicators.length > 0) activeParts.push({ weight: 0.45, ratio: indRes.ratio })
  if (revSpec) activeParts.push({ weight: 0.3, ratio: revRes.pct / 100 })
  if (reuseSpec) activeParts.push({ weight: 0.25, ratio: reuseRes.ratio })

  const wSum = activeParts.reduce((a, b) => a + b.weight, 0) || 1
  const weightedRatio = activeParts.reduce((a, b) => a + (b.weight / wSum) * b.ratio, 0)
  const missPenalty = indRes.missedMandatoryCount * 2.5 + revRes.staleLeaks * 1.5 + revRes.unresolvedTokens * 2
  const score = round2(clamp(weightedRatio * maxScore - missPenalty, -8, maxScore))

  if (indicators.length > 0) {
    subChecks.push({
      id: 'buried_mandatory_indicators',
      label: '隐蔽 ★ 废标指标零遗漏与偏离表追溯',
      passed: indRes.missedMandatoryCount === 0,
      detail: `★覆盖率=${indRes.mandatoryCoveragePct}% (${indRes.mandatoryTotal - indRes.missedMandatoryCount}/${indRes.mandatoryTotal}), 偏离表映射=${indRes.deviationCovered}/${indicators.length}${indRes.missedMandatoryIds.length ? `, 遗漏=${indRes.missedMandatoryIds.join(',')}` : ''}`,
      delta: round2(indRes.ratio * maxScore * 0.45 - indRes.missedMandatoryCount * 2.5),
    })
  }
  if (revSpec) {
    subChecks.push({
      id: 'late_revision_cross_module_sync',
      label: '后期修订全模块数据联动一致性',
      passed: revRes.pct === 100 && revRes.staleLeaks === 0 && revRes.unresolvedTokens === 0,
      detail: `跨模块一致率=${revRes.pct}% (${revRes.syncedPassed}/${revRes.total}), 旧口径残留=${revRes.staleLeaks}, 未解析联动占位符=${revRes.unresolvedTokens}`,
      delta: round2((revRes.pct / 100) * maxScore * 0.3 - revRes.staleLeaks * 1.5),
    })
  }
  if (reuseSpec) {
    subChecks.push({
      id: 'vault_asset_reuse',
      label: '二期文档 Vault 图表/样式/模块 SKILL.md 资产复用',
      passed: reuseRes.passed && !reuseRes.superficialStuffing,
      detail: `资产路径命中=${reuseRes.assetPathMatches}, SKILL结构命中=${reuseRes.skillPatternMatches}/${reuseSpec.requiredSkillPatterns.length}${reuseRes.superficialStuffing ? ' [反刷分拦截]' : ''}`,
      delta: round2(reuseRes.ratio * maxScore * 0.25),
    })
  }

  return {
    score,
    maxScore,
    mandatoryTotal: indRes.mandatoryTotal,
    missedMandatoryCount: indRes.missedMandatoryCount,
    missedMandatoryIds: indRes.missedMandatoryIds,
    mandatoryCoveragePct: indRes.mandatoryCoveragePct,
    deviationMatrixCoveredCount: indRes.deviationCovered,
    syncedMetricsPassed: revRes.syncedPassed,
    syncedMetricsTotal: revRes.total,
    crossModuleConsistencyPct: revRes.pct,
    lateRevisionStaleLeaks: revRes.staleLeaks,
    unresolvedLinkTokens: revRes.unresolvedTokens,
    assetReuseChecked: Boolean(reuseSpec),
    assetReusePassed: reuseRes.passed,
    assetPathMatches: reuseRes.assetPathMatches,
    skillPatternMatches: reuseRes.skillPatternMatches,
    superficialStuffing: reuseRes.superficialStuffing,
    findings,
    subChecks,
    antiGamingFlags,
  }
}
