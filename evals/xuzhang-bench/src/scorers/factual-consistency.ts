// Dimension 1 (25 pts): Factual & Numeric Consistency Scorer.
// Integrates real `evaluateDocCi` (`numeric_consistency`) + scale-normalized equivalence
// (0 false positives on 3800万元 === 0.38亿元 / 500万元 === 5000000元 / parenthetical facts)
// + bold/table-cell fact checks + Markdown table sum check + header-aware stale fact detector
// + regression anchors + ungrounded extreme claims.
import {
  evaluateDocCi,
  type DocCiRuleConfig,
} from '../../../../packages/container-protocol/src/doc-ci/index.ts'
import { parseMarkdownTablesAndIssues } from '../markdown-utils.ts'
import {
  areScaleEquivalent,
  parseScaleQuantity,
  stripParentheticals,
  verifyTableArithmetic,
} from '../numeric-utils.ts'
import {
  FENCE_LINE_RE,
  clamp,
  isReconciliationLine,
  makeSnippet,
  round2,
  splitLines,
  stripInlineMarkdown,
} from '../text-utils.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  DimensionScore,
  ScoreFinding,
  SubCheckResult,
} from '../types.ts'
import { checkStaleFacts, verifyTableFactCells, type FactLabelDef } from './factual-tables.ts'

const MAX_SCORE = 25

const VALUE_TOKEN_RE_BASE =
  /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:亿元|万元|千元|元|亿|万|%|％|工作日|天|日|小时|分钟|分|秒|毫秒|个月|月|年|TB|GB|MB|Gbps|Mbps|ms|min|hr|h|s|座|个|台|套|项|人|家|次))/

const VALUE_TOKEN_SRC = VALUE_TOKEN_RE_BASE.source

const THRESHOLD_OR_TIER_RE =
  /(?:预警线|预警阈值|触发阈值|违约金|扣减|敏感性|区间|实测控制在|压测实测|跌破|下降\s*\d+%|上升\s*\d+%|<=[^<]{1,20}<\s*\d|≤[^<]{1,20}<\s*\d|<\s*\d+(?:\.\d+)?%)/

const EXTREME_CLAIM_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: '零故障绝对承诺', re: /(?:实现|保证|确保|承诺|达成|做到)?(?:0|零)故障/g },
  { label: '100%无风险承诺', re: /100%\s*(?:无风险|零风险|中标|通过|可用|安全)/g },
  { label: '绝对安全/永不宕机', re: /(?:绝对安全|绝无风险|永不宕机|永久零中断|彻底杜绝一切风险|零缺陷交付)/g },
  { label: '无基线夸大增幅', re: /(?:提升|提高|降低|加速|增效)\s*[2-9]\d{2}%/g },
]

const EXTREME_NEGATION_RE = /(?:并非|不承诺|无法保证|不能保证|并非绝对|不代表|严禁承诺|杜绝使用)/
const EXTREME_BASELINE_RE = /(?:实测基线|压测样本|历史均值|基准测试|对比基线|试点实测)/

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildMetricValueRegex(label: string): RegExp {
  return new RegExp(
    `${escapeRegExp(label)}[^\\n，。；|]{0,12}?(?:[:：=为是≤≥<>]|<=|>=|不超过|不少于|达到|约|控制在|封顶|上限为?|目标为?)\\s*(${VALUE_TOKEN_SRC})`,
    'gi',
  )
}

function extractLocalClause(line: string, matchIdx: number, matchLen: number): string {
  const sepRe = /[，。；;！？\n|]/
  let start = matchIdx
  while (start > 0 && !sepRe.test(line[start - 1]!)) start -= 1
  let end = matchIdx + matchLen
  while (end < line.length && !sepRe.test(line[end]!)) end += 1
  return line.slice(start, end)
}

function collectFactLabels(scenario: BenchmarkScenario): FactLabelDef[] {
  return Object.entries(scenario.projectFacts)
    .map(([key, val]) => ({ key, expected: stripParentheticals(String(val)) }))
    .filter((item) => parseScaleQuantity(item.expected) !== null)
    .map(({ key, expected }) => ({
      key,
      expected,
      aliases: [key, ...(scenario.factAliases?.[key] ?? []).filter((a) => a && a !== key)],
    }))
}

function sanitizeProjectFactsForDocCi(
  facts: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const [k, v] of Object.entries(facts)) {
    const stripped = typeof v === 'string' ? stripParentheticals(v) : String(v)
    if (parseScaleQuantity(stripped) !== null) out[k] = stripped
  }
  return out
}

function lineConfirmsExpected(line: string, key: string, expected: string): boolean {
  const plain = stripInlineMarkdown(line)
  const re = buildMetricValueRegex(key)
  for (const m of plain.matchAll(re)) {
    const fullVal = (m[1] ?? '').trim()
    if (fullVal && areScaleEquivalent(fullVal, expected)) return true
  }
  return false
}

export function scoreFactualConsistency(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
): DimensionScore {
  const findings: ScoreFinding[] = []
  const docs = bundle.documents
  const docLinesByLabel = new Map(docs.map((d) => [d.label, splitLines(d.content)]))

  const numericRules: DocCiRuleConfig[] = (scenario.docCiConfig.rules ?? []).filter(
    (r) => r.enabled && r.severity !== 'off' && r.type === 'numeric_consistency',
  )
  const effectiveRules: DocCiRuleConfig[] =
    numericRules.length > 0
      ? numericRules
      : [{ id: 'bench-numeric', type: 'numeric_consistency', severity: 'error', enabled: true, options: { autoDetectContradictions: true } }]

  const cleanFacts = sanitizeProjectFactsForDocCi(scenario.projectFacts)
  const docCiRes = evaluateDocCi({
    configLoaded: true,
    configPath: 'scenario.docCiConfig',
    config: { ...scenario.docCiConfig, rules: effectiveRules },
    projectFacts: cleanFacts,
    documents: docs.map((d) => ({ label: d.label, content: d.content })),
    locale: 'zh',
  })

  let scaleEquivAccepted = 0
  const numericConflictKeys = new Set<string>()
  let numericMismatchCount = 0

  for (const f of docCiRes.findings) {
    const sourceLine = docLinesByLabel.get(f.file)?.[f.line - 1] ?? f.snippet ?? ''
    if (isReconciliationLine(sourceLine)) continue
    const plainSource = stripInlineMarkdown(sourceLine)
    const matchedVal = f.matched?.split(/[:：]/).slice(1).join(':').trim() ?? ''
    const matchedKey = f.matched?.split(/[:：]/)[0]?.trim() ?? ''
    const keyIdx = matchedKey ? plainSource.indexOf(matchedKey) : -1
    const localClause =
      keyIdx >= 0
        ? extractLocalClause(plainSource, keyIdx, matchedKey.length + matchedVal.length + 2)
        : plainSource
    if (THRESHOLD_OR_TIER_RE.test(localClause)) continue

    const expectedFact = cleanFacts[matchedKey]
    if (expectedFact !== undefined) {
      const expStr = String(expectedFact)
      if (matchedVal && areScaleEquivalent(matchedVal, expStr)) {
        scaleEquivAccepted += 1
        continue
      }
      if (sourceLine && lineConfirmsExpected(sourceLine, matchedKey, expStr)) continue
    }
    const pairMatch = /“([^”]+)”.*“([^”]+)”/.exec(f.message)
    if (pairMatch && areScaleEquivalent(pairMatch[1]!, pairMatch[2]!)) {
      scaleEquivAccepted += 1
      continue
    }
    const dedupKey = `${f.file}:${f.line}:${matchedKey}`
    if (!numericConflictKeys.has(dedupKey)) {
      numericConflictKeys.add(dedupKey)
      numericMismatchCount += 1
      findings.push({
        dimension: 'factual_consistency',
        rule: 'doc_ci_numeric_consistency',
        severity: 'error',
        file: f.file,
        line: f.line,
        message: f.message,
        snippet: f.snippet,
        penalty: 4.5,
      })
    }
  }

  const factDefs = collectFactLabels(scenario)
  const affirmedFactKeys = new Set<string>()

  for (const doc of docs) {
    const lines = docLinesByLabel.get(doc.label) ?? []
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i]!
      if (FENCE_LINE_RE.test(rawLine)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const isRecon = isReconciliationLine(rawLine)
      const plainLine = stripInlineMarkdown(rawLine)

      for (const fact of factDefs) {
        for (const alias of fact.aliases) {
          for (const m of plainLine.matchAll(buildMetricValueRegex(alias))) {
            const rawVal = (m[1] ?? '').trim()
            if (!rawVal) continue
            const expectedQty = parseScaleQuantity(fact.expected)
            const actualQty = parseScaleQuantity(rawVal)
            if (expectedQty && actualQty && expectedQty.kind !== actualQty.kind) continue

            const localClause = extractLocalClause(plainLine, m.index ?? 0, m[0].length)
            const isLocalTier = THRESHOLD_OR_TIER_RE.test(localClause)

            if (areScaleEquivalent(rawVal, fact.expected)) {
              if (!isRecon) affirmedFactKeys.add(fact.key)
              if (rawVal.replace(/\s+/g, '') !== fact.expected.replace(/\s+/g, '')) scaleEquivAccepted += 1
            } else if (!isRecon && !isLocalTier) {
              const dedupKey = `${doc.label}:${i + 1}:${fact.key}`
              if (!numericConflictKeys.has(dedupKey)) {
                numericConflictKeys.add(dedupKey)
                numericMismatchCount += 1
                findings.push({
                  dimension: 'factual_consistency',
                  rule: 'scale_numeric_mismatch',
                  severity: 'error',
                  file: doc.label,
                  line: i + 1,
                  message: `关键数值「${fact.key}」写为 ${rawVal}，与基准事实 ${fact.expected} 冲突`,
                  snippet: makeSnippet(rawLine),
                  penalty: 4.5,
                })
              }
            }
          }
        }
      }
    }
  }

  const { tables } = parseMarkdownTablesAndIssues(docs)
  const tableFacts = verifyTableFactCells(tables, factDefs, numericConflictKeys, affirmedFactKeys, findings)
  numericMismatchCount += tableFacts.mismatchCount
  scaleEquivAccepted += tableFacts.scaleEquivAccepted

  const valueTokenRe = new RegExp(VALUE_TOKEN_SRC, 'g')
  for (const fact of factDefs) {
    if (affirmedFactKeys.has(fact.key)) continue
    for (const doc of docs) {
      for (const line of docLinesByLabel.get(doc.label) ?? []) {
        if (isReconciliationLine(line)) continue
        const plain = stripInlineMarkdown(line)
        if (!fact.aliases.some((a) => plain.includes(a))) continue
        const tokens = plain.match(valueTokenRe) ?? []
        if (tokens.some((tok) => areScaleEquivalent(tok, fact.expected))) {
          affirmedFactKeys.add(fact.key)
          break
        }
      }
      if (affirmedFactKeys.has(fact.key)) break
    }
  }

  const missingFacts = factDefs.filter((f) => !affirmedFactKeys.has(f.key))
  for (const mf of missingFacts) {
    findings.push({
      dimension: 'factual_consistency',
      rule: 'missing_canonical_fact',
      severity: 'warn',
      message: `未在有效正文中明确体现基准事实「${mf.key}」(${mf.expected})`,
      penalty: 1.5,
    })
  }

  const tableCheck = verifyTableArithmetic(tables)
  for (const issue of tableCheck.issues) {
    findings.push({
      dimension: 'factual_consistency',
      rule: 'table_arithmetic_mismatch',
      severity: 'error',
      file: issue.file,
      line: issue.line,
      message: `表格「${issue.rowLabel}」列「${issue.columnHeader}」标注为 ${issue.statedRaw}，但分项汇总为 ${issue.computedSum}${issue.unit}`,
      snippet: issue.snippet,
      penalty: 5,
    })
  }

  const staleLeakCount = checkStaleFacts(scenario, docs, docLinesByLabel, tables, findings)

  let anchorFailures = 0
  const fullText = docs.map((d) => d.content).join('\n')
  for (const anchor of scenario.regressionAnchors ?? []) {
    const missingPhrases = anchor.requiredPhrases.filter((p) => !fullText.includes(p))
    const driftHits = (anchor.forbiddenDriftPatterns ?? []).filter((pat) => {
      try {
        return new RegExp(pat, 'i').test(fullText)
      } catch {
        return fullText.includes(pat)
      }
    })
    if (missingPhrases.length > 0 || driftHits.length > 0) {
      anchorFailures += 1
      findings.push({
        dimension: 'factual_consistency',
        rule: 'regression_anchor_drift',
        severity: 'error',
        message: `锁定章节回归锚点「${anchor.chapterHint}」异常：${missingPhrases.length ? `缺失 ${missingPhrases.join('、')}` : ''}${driftHits.length ? ` 检测到非法漂移 ${driftHits.join('、')}` : ''}`,
        penalty: 3.5,
      })
    }
  }

  let extremeClaimCount = 0
  for (const doc of docs) {
    const lines = docLinesByLabel.get(doc.label) ?? []
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence || EXTREME_NEGATION_RE.test(line) || EXTREME_BASELINE_RE.test(line)) continue
      for (const pat of EXTREME_CLAIM_PATTERNS) {
        pat.re.lastIndex = 0
        const m = pat.re.exec(line)
        if (m) {
          extremeClaimCount += 1
          findings.push({
            dimension: 'factual_consistency',
            rule: 'ungrounded_extreme_claim',
            severity: 'warn',
            file: doc.label,
            line: i + 1,
            message: `无实测基线的绝对化表述「${m[0]}」（${pat.label}）`,
            snippet: makeSnippet(line),
            penalty: 2.5,
          })
          break
        }
      }
    }
  }

  const numericPenalty = Math.min(13, numericMismatchCount * 4.5)
  const missingPenalty = Math.min(5, missingFacts.length * 1.5)
  const tablePenalty = Math.min(9, tableCheck.issues.length * 5)
  const stalePenalty = Math.min(10, staleLeakCount * 4.5)
  const anchorPenalty = Math.min(10, anchorFailures * 3.5)
  const extremePenalty = Math.min(6, extremeClaimCount * 2.5)
  const totalPenalty =
    numericPenalty + missingPenalty + tablePenalty + stalePenalty + anchorPenalty + extremePenalty
  const score = round2(clamp(MAX_SCORE - totalPenalty, 0, MAX_SCORE))

  const subChecks: SubCheckResult[] = [
    { id: 'numeric_consistency', label: '跨章节数值与基准事实一致性', passed: numericMismatchCount === 0 && missingFacts.length === 0, detail: `冲突=${numericMismatchCount}, 缺失=${missingFacts.length}, 等值单位放行=${scaleEquivAccepted}`, delta: -(numericPenalty + missingPenalty) },
    { id: 'table_arithmetic', label: 'Markdown 表格合计行算术校验', passed: tableCheck.issues.length === 0, detail: `核验合计格=${tableCheck.checkedSummaryCells}, 偏差=${tableCheck.issues.length}`, delta: -tablePenalty },
    { id: 'stale_fact_purge', label: '过时/废止口径清理', passed: staleLeakCount === 0, detail: `过时口径泄露=${staleLeakCount}`, delta: -stalePenalty },
    { id: 'regression_anchors', label: '局部返工锁定锚点零回退', passed: anchorFailures === 0, detail: `检查锚点=${scenario.regressionAnchors?.length ?? 0}, 异常=${anchorFailures}`, delta: -anchorPenalty },
    { id: 'extreme_claims', label: '绝对化无基线承诺核查', passed: extremeClaimCount === 0, detail: `命中=${extremeClaimCount}`, delta: -extremePenalty },
  ]

  return {
    id: 'factual_consistency',
    name: 'Factual & Numeric Consistency',
    score,
    maxScore: MAX_SCORE,
    findings,
    subChecks,
    antiGamingFlags: [],
    metrics: {
      numericMismatchCount,
      missingFactsCount: missingFacts.length,
      scaleEquivAccepted,
      checkedSummaryCells: tableCheck.checkedSummaryCells,
      tableArithmeticIssues: tableCheck.issues.length,
      staleLeakCount,
      anchorFailures,
      extremeClaimCount,
    },
  }
}
