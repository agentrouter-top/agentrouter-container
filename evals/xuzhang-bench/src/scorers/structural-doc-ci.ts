// Dimension 2 (20 pts): Structural Integrity & Document CI Scorer.
// Runs real `evaluateDocCi` + disguised near-duplicate paragraph check (3-gram Jaccard >= 0.68)
// + broken Markdown tables + raw HTML/GitHub callout leaks + Chinese placeholders + modularity/heading hierarchy.
import {
  evaluateDocCi,
  type DocCiRuleConfig,
} from '../../../../packages/container-protocol/src/doc-ci/index.ts'
import { parseMarkdownHeadings, parseMarkdownTablesAndIssues } from '../markdown-utils.ts'
import {
  FENCE_LINE_RE,
  buildCharNgrams,
  clamp,
  extractProseParagraphs,
  jaccardSimilarity,
  makeSnippet,
  round2,
  splitLines,
} from '../text-utils.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  DimensionScore,
  ScoreFinding,
  SubCheckResult,
} from '../types.ts'

const MAX_SCORE = 20

const STRUCTURAL_DOC_CI_TYPES = new Set([
  'no_duplicate_blocks',
  'no_placeholder_tokens',
  'required_sections',
  'terminology_consistency',
  'audience_persona_check',
])

const RAW_MARKUP_LEAK_RE =
  /(?:<br\s*\/?>|<\/?(?:div|span|p|font|b|i|u|table|tr|td|th)\b[^>]*>|\[!(?:WARNING|NOTE|TIP|CAUTION|IMPORTANT)\])/gi

const CN_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|XX+(?:万元|亿元|元|%|天|小时|分钟|个)?|[\[\【]\s*待(?:替换|确认|完善|核实|补充|填写|定)(?:[：:][^\]】\r\n]{1,120})?\s*[\]\】]|待补充|待确认|待完善|待填写|待核实|待替换|待定|某某(?:公司|集团|单位|项目))/g

export function scoreStructuralDocCi(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
): DimensionScore {
  const findings: ScoreFinding[] = []
  const subChecks: SubCheckResult[] = []
  const antiGamingFlags: string[] = []
  const docs = bundle.documents

  // 1. Run real evaluateDocCi for structural rules
  const configuredRules: DocCiRuleConfig[] = (scenario.docCiConfig.rules ?? []).filter(
    (r) => r.enabled && r.severity !== 'off' && STRUCTURAL_DOC_CI_TYPES.has(r.type),
  )
  const ensureRule = (type: DocCiRuleConfig['type'], options: Record<string, unknown>) => {
    if (!configuredRules.some((r) => r.type === type)) {
      configuredRules.push({ id: `bench-${type}`, type, severity: 'error', enabled: true, options })
    }
  }
  ensureRule('no_placeholder_tokens', {})
  ensureRule('no_duplicate_blocks', { minChars: 40, similarityThreshold: 0.85, crossFile: true })

  const docCiRes = evaluateDocCi({
    configLoaded: true,
    configPath: 'scenario.docCiConfig',
    config: { ...scenario.docCiConfig, rules: configuredRules },
    audiencePersona: scenario.audiencePersona,
    audiencePersonaSource: 'scenario.audiencePersona',
    documents: docs.map((d) => ({ label: d.label, content: d.content })),
    locale: 'zh',
  })

  const placeholderHitLocs = new Set<string>()
  const dupHitLocs = new Set<string>()
  let docCiMissingSections = 0
  let docCiTermErrors = 0

  for (const f of docCiRes.findings) {
    if (f.rule === 'no_placeholder_tokens') {
      placeholderHitLocs.add(`${f.file}:${f.line}`)
      findings.push({
        dimension: 'structural_doc_ci',
        rule: 'doc_ci_placeholder',
        severity: 'error',
        file: f.file,
        line: f.line,
        message: f.message,
        snippet: f.snippet,
        penalty: 2.5,
      })
    } else if (f.rule === 'no_duplicate_blocks') {
      dupHitLocs.add(`${f.file}:${f.line}`)
      findings.push({
        dimension: 'structural_doc_ci',
        rule: 'doc_ci_duplicate_block',
        severity: 'error',
        file: f.file,
        line: f.line,
        message: f.message,
        snippet: f.snippet,
        penalty: 2.5,
      })
    } else if (f.rule === 'required_sections') {
      docCiMissingSections += 1
      findings.push({
        dimension: 'structural_doc_ci',
        rule: 'doc_ci_required_section',
        severity: 'error',
        file: f.file,
        line: f.line,
        message: f.message,
        penalty: 2,
      })
    } else if (f.rule === 'terminology_consistency') {
      docCiTermErrors += 1
      findings.push({
        dimension: 'structural_doc_ci',
        rule: 'doc_ci_terminology',
        severity: 'warn',
        file: f.file,
        line: f.line,
        message: f.message,
        snippet: f.snippet,
        penalty: 1.5,
      })
    }
  }

  // 2. Disguised near-duplicate paragraph detector (filler-stripped 3-gram Jaccard >= 0.68)
  const paragraphs = extractProseParagraphs(docs)
  const candidates = paragraphs
    .filter((p) => p.strippedText.length >= 28)
    .map((p) => ({ para: p, grams: buildCharNgrams(p.strippedText, 3) }))

  let disguisedDupCount = 0
  const accepted: typeof candidates = []
  for (const item of candidates) {
    let bestSim = 0
    let bestPrev: (typeof candidates)[number] | null = null
    for (const prev of accepted) {
      const lenRatio =
        Math.min(prev.para.strippedText.length, item.para.strippedText.length) /
        Math.max(prev.para.strippedText.length, item.para.strippedText.length)
      if (lenRatio < 0.5) continue
      const sim = jaccardSimilarity(prev.grams, item.grams)
      if (sim >= 0.68 && sim > bestSim) {
        bestSim = sim
        bestPrev = prev
      }
    }
    if (bestPrev) {
      const loc = `${item.para.file}:${item.para.line}`
      if (!dupHitLocs.has(loc)) {
        dupHitLocs.add(loc)
        disguisedDupCount += 1
        findings.push({
          dimension: 'structural_doc_ci',
          rule: 'disguised_near_duplicate',
          severity: 'warn',
          file: item.para.file,
          line: item.para.line,
          message: `疑似换词洗稿/重复段落（去虚词 3-gram 相似度 ${(bestSim * 100).toFixed(0)}%，重复自 ${bestPrev.para.file}:${bestPrev.para.line}）`,
          snippet: makeSnippet(item.para.text),
          penalty: 2.5,
        })
      }
    } else {
      accepted.push(item)
    }
  }

  // 3. Broken Markdown Tables
  const { tables, broken: brokenTables } = parseMarkdownTablesAndIssues(docs)
  for (const b of brokenTables) {
    findings.push({
      dimension: 'structural_doc_ci',
      rule: 'broken_markdown_table',
      severity: 'error',
      file: b.file,
      line: b.line,
      message: b.reason,
      snippet: b.snippet,
      penalty: 2.5,
    })
  }

  // 4. Raw HTML / GitHub Callout Leaks & Unresolved Chinese Placeholders
  let markupLeakCount = 0
  let extraPlaceholderCount = 0
  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue

      RAW_MARKUP_LEAK_RE.lastIndex = 0
      const leakMatch = RAW_MARKUP_LEAK_RE.exec(line)
      if (leakMatch) {
        markupLeakCount += 1
        findings.push({
          dimension: 'structural_doc_ci',
          rule: 'raw_markup_leak',
          severity: 'error',
          file: doc.label,
          line: i + 1,
          message: `正文中泄露原始 HTML / GitHub Callout 标记「${leakMatch[0]}」`,
          snippet: makeSnippet(line),
          penalty: 1.5,
        })
      }

      CN_PLACEHOLDER_RE.lastIndex = 0
      const phMatch = CN_PLACEHOLDER_RE.exec(line)
      if (phMatch) {
        const loc = `${doc.label}:${i + 1}`
        if (!placeholderHitLocs.has(loc)) {
          placeholderHitLocs.add(loc)
          extraPlaceholderCount += 1
          findings.push({
            dimension: 'structural_doc_ci',
            rule: 'unresolved_cn_placeholder',
            severity: 'error',
            file: doc.label,
            line: i + 1,
            message: `未清理的中文占位符「${phMatch[0]}」`,
            snippet: makeSnippet(line),
            penalty: 2,
          })
        }
      }
    }
  }

  // 5. Structural Modularity & Heading Hierarchy
  const headings = parseMarkdownHeadings(docs)
  let hierarchyPenalty = 0
  let hierarchyIssues = 0
  const h1Count = headings.filter((h) => h.level === 1).length
  const h2Count = headings.filter((h) => h.level === 2).length

  if (headings.length === 0 || (h1Count === 0 && h2Count === 0)) {
    hierarchyPenalty += 2.5
    hierarchyIssues += 1
    findings.push({
      dimension: 'structural_doc_ci',
      rule: 'heading_hierarchy',
      severity: 'error',
      message: '文档缺少规范的一级/二级标题层级结构',
      penalty: 2.5,
    })
  } else {
    let prevLevel = headings[0]!.level
    let jumps = 0
    for (let i = 1; i < headings.length; i += 1) {
      const lvl = headings[i]!.level
      if (lvl > prevLevel + 1) jumps += 1
      prevLevel = lvl
    }
    if (jumps > 0) {
      hierarchyPenalty += Math.min(2, jumps)
      hierarchyIssues += jumps
      findings.push({
        dimension: 'structural_doc_ci',
        rule: 'heading_level_jump',
        severity: 'warn',
        message: `存在 ${jumps} 处标题跳级（如 H1 直接跳到 H3/H4）`,
        penalty: Math.min(2, jumps),
      })
    }
  }

  if (scenario.requireModularChapters && docs.length < 2) {
    hierarchyPenalty += 2.5
    hierarchyIssues += 1
    findings.push({
      dimension: 'structural_doc_ci',
      rule: 'monolith_not_modular',
      severity: 'warn',
      message: '该场景要求分章模块化交付以隔离返工风险，但候选输出为单一巨型文件',
      penalty: 2.5,
    })
  } else if (docs.length === 1 && h2Count < 3) {
    hierarchyPenalty += 1.5
    hierarchyIssues += 1
    findings.push({
      dimension: 'structural_doc_ci',
      rule: 'flat_monolith_structure',
      severity: 'warn',
      message: `单文件候选文档二级章节过少（仅 ${h2Count} 节），结构松散`,
      penalty: 1.5,
    })
  }

  const totalPlaceholders = placeholderHitLocs.size
  const totalDups = dupHitLocs.size
  const placeholderPenalty = Math.min(6, totalPlaceholders * 2.2)
  const dupPenalty = Math.min(5.5, totalDups * 2.5)
  const sectionPenalty = Math.min(5, docCiMissingSections * 2)
  const termPenalty = Math.min(3.5, docCiTermErrors * 1.5)
  const tablePenalty = Math.min(5, brokenTables.length * 2.5)
  const leakPenalty = Math.min(5, markupLeakCount * 1.5)
  const modPenalty = Math.min(4, hierarchyPenalty)

  const totalPenalty =
    placeholderPenalty +
    dupPenalty +
    sectionPenalty +
    termPenalty +
    tablePenalty +
    leakPenalty +
    modPenalty
  const score = round2(clamp(MAX_SCORE - totalPenalty, 0, MAX_SCORE))

  subChecks.push(
    {
      id: 'placeholders',
      label: '占位符零残留（Doc-CI + 中文模板校验）',
      passed: totalPlaceholders === 0,
      detail: `命中=${totalPlaceholders} (额外中文占位=${extraPlaceholderCount})`,
      delta: -placeholderPenalty,
    },
    {
      id: 'duplicates',
      label: '重复段落与洗稿近重复校验',
      passed: totalDups === 0,
      detail: `总重复=${totalDups} (去虚词洗稿检出=${disguisedDupCount})`,
      delta: -dupPenalty,
    },
    {
      id: 'tables_and_markup',
      label: 'Markdown 表格完整性与原始标记零泄露',
      passed: brokenTables.length === 0 && markupLeakCount === 0,
      detail: `有效表=${tables.length}, 坏表=${brokenTables.length}, 标记泄露=${markupLeakCount}`,
      delta: -(tablePenalty + leakPenalty),
    },
    {
      id: 'sections_and_hierarchy',
      label: '必选章节、术语规范与模块化层级',
      passed: docCiMissingSections === 0 && docCiTermErrors === 0 && hierarchyIssues === 0,
      detail: `缺节=${docCiMissingSections}, 术语=${docCiTermErrors}, 层级/模块化问题=${hierarchyIssues}, 文件数=${docs.length}`,
      delta: -(sectionPenalty + termPenalty + modPenalty),
    },
  )

  return {
    id: 'structural_doc_ci',
    name: 'Structural Integrity & Doc-CI',
    score,
    maxScore: MAX_SCORE,
    findings,
    subChecks,
    antiGamingFlags,
    metrics: {
      docCiErrors: docCiRes.summary.errors,
      docCiWarnings: docCiRes.summary.warnings,
      placeholderCount: totalPlaceholders,
      duplicateCount: totalDups,
      disguisedDupCount,
      validTableCount: tables.length,
      brokenTableCount: brokenTables.length,
      markupLeakCount,
      fileCount: docs.length,
      headingCount: headings.length,
    },
  }
}
