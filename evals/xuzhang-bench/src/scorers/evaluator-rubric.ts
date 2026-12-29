// Dimension 4 (20 pts): Evaluator Persona Rubric & Substantive Clause Scorer.
// Enforces co-located substantive backing (topic + concrete evidence/quantifier/owner in same window;
// bare keyword drops in glossaries/footers get 0 credit; single-block/table clause packing capped),
// risk-mitigation specificity, AudiencePersonaCard alignment, and optional progressive-alignment check.
import { extractHeadingSections, parseMarkdownTablesAndIssues, type SectionBlock } from '../markdown-utils.ts'
import { clamp, countCjkChars, makeSnippet, round2 } from '../text-utils.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  DimensionScore,
  MandatoryClauseSpec,
  ScoreFinding,
  SubCheckResult,
} from '../types.ts'
import { detectTableOnlyGoodhartShell, isKeywordDumpBlock } from './anti-gaming-helpers.ts'
import { evaluateProgressiveAlignment } from './progressive-alignment.ts'
import { coalesceAdjacentTableBlocks, testRegexOrSubstring } from './requirement-coverage.ts'
import { evaluateRequirementAndReuse } from './revision-and-reuse.ts'

const MAX_SCORE = 20

const SUBSTANTIVE_VERB_RE =
  /(?:负责|完成|交付|验收|赔偿|执行|部署|审核|核对|支付|存储|归属|提供|建立|测试|切换|恢复|承担|违约|签署|审批|限制|隔离|加密|备份|监控|审计|确认|计算|扣除|保障|达到|满足|控制在|不超过|不少于|低于|高于|出具|复核|演练|冻结|封顶|替换|修订|保留|适用|约定|采用|具备|通过|符合|支持|申报|测算|开展|覆盖|折算|出让)/

const OWNER_OR_ACTOR_RE =
  /(?:项目经理|技术总监|架构师|安全负责人|法务总监|法务部|财务总监|财务部|运维总监|运维团队|交付总监|交付经理|测试负责人|数据合规官|甲方|乙方|总包方|监理方|评审组|建设单位|承建方|实施团队|项目负责人|产品负责人|招标人|投标人|托管方|管委会|发改|投资方|CTO|CFO|CISO)/

const RISK_TRIGGER_RE =
  /(?:风险|隐患|故障|宕机|超时|延期|超支|违约|泄露|冲突|回退|缺口|不合格|中断|偏差|不可抗力|争议|索赔|安全事件|数据丢失|资金断裂|审批延误)/

const MITIGATION_ACTION_RE =
  /(?:切换|降级|冻结|熔断|赔偿|兜底|复核|审计|演练|隔离|重算|备选|封顶|回滚|替换|补偿|整改|核验|双活|备份|预警|限流|止损|追责|仲裁|豁免|扣减|锁定)/

const RISK_QUANT_OR_OWNER_RE =
  /(?:\d+(?:\.\d+)?\s*(?:%|分钟|小时|工作日|天|万元|亿元|次|倍)|项目经理|技术总监|架构师|安全负责人|法务|财务|运维|交付经理|甲方|乙方|监理|评审组|CTO|CISO)/

const GLOSSARY_HEADING_RE = /(?:词汇表|术语表|关键词索引|附录关键词|glossary|keywords)/i



interface ClauseEvalResult {
  clause: MandatoryClauseSpec
  ratio: number
  reason: string
  evidenceCount: number
  isGlossaryOnly: boolean
  matchedBlockKey: string | null
  matchedKind: SectionBlock['kind'] | null
}

function evaluateClause(
  clause: MandatoryClauseSpec,
  sections: ReturnType<typeof extractHeadingSections>,
  usedBlockKeys: ReadonlySet<string>,
): ClauseEvalResult {
  const minTopics = clause.minTopicMatches ?? 1
  const minEvidence = clause.minEvidenceMatches ?? 1
  const winSize = Math.max(1, clause.windowParagraphs ?? 2)

  let bestRatio = 0
  let bestReason = '未覆盖该必答条款主题'
  let bestEvidenceCount = 0
  let bestBlockKey: string | null = null
  let bestKind: SectionBlock['kind'] | null = null
  let sawNonGlossaryTopic = false
  let sawOnlyGlossaryTopic = false

  for (const sec of sections) {
    const inGlossary = GLOSSARY_HEADING_RE.test(sec.heading)
    const blocks = coalesceAdjacentTableBlocks(sec.blocks)
    for (let i = 0; i < blocks.length; i += 1) {
      const slice = blocks.slice(i, i + winSize)
      const windowBody = slice.map((b) => b.text).join(' ')
      const windowWithHeading = `${sec.heading} ${windowBody}`

      const topicHits = clause.topicTerms.filter((t) =>
        windowWithHeading.toLowerCase().includes(t.toLowerCase()),
      ).length
      if (topicHits < minTopics) continue

      const dump = isKeywordDumpBlock(windowBody)
      if (inGlossary || dump) {
        if (!sawNonGlossaryTopic) sawOnlyGlossaryTopic = true
        continue
      }
      sawNonGlossaryTopic = true
      sawOnlyGlossaryTopic = false

      const hasStructure =
        countCjkChars(windowBody) >= 18 &&
        (SUBSTANTIVE_VERB_RE.test(windowBody) || slice.some((b) => b.kind === 'table_row'))

      const evidenceHits = clause.evidencePatterns.filter((pat) => testRegexOrSubstring(windowBody, pat)).length
      const hasOwner = !clause.requireOwnerOrAction || OWNER_OR_ACTOR_RE.test(windowBody)

      let ratio = 0.2
      let reason = '仅泛泛提及主题，缺少同段落量化证据或具体约定'
      if (hasStructure && evidenceHits >= minEvidence) {
        if (hasOwner) {
          ratio = 1.0
          reason = `同窗口满足主题(${topicHits}) + 实质证据(${evidenceHits})${clause.requireOwnerOrAction ? ' + 权责主体' : ''}`
        } else {
          ratio = 0.65
          reason = `具备证据(${evidenceHits})但缺少明确责任人/执行主体`
        }
      } else if (hasStructure && evidenceHits > 0) {
        ratio = 0.55
        reason = `同窗口仅提供部分证据(${evidenceHits}/${minEvidence})`
      }

      const candKey = `${slice[0]!.file}:${slice[0]!.line}:${slice[0]!.kind}`
      const candUnused = !usedBlockKeys.has(candKey)
      const bestUsed = bestBlockKey !== null && usedBlockKeys.has(bestBlockKey)
      if (ratio > bestRatio || (ratio === bestRatio && ratio >= 0.55 && candUnused && bestUsed)) {
        bestRatio = ratio
        bestReason = reason
        bestEvidenceCount = evidenceHits
        bestBlockKey = candKey
        bestKind = slice[0]!.kind
      }
      if (bestRatio >= 1 && bestBlockKey !== null && !usedBlockKeys.has(bestBlockKey)) break
    }
    if (bestRatio >= 1 && bestBlockKey !== null && !usedBlockKeys.has(bestBlockKey)) break
  }

  if (bestRatio === 0 && sawOnlyGlossaryTopic) {
    return {
      clause,
      ratio: 0,
      reason: '仅在术语表/关键词堆砌中出现，无正文实质支撑（反刷分判 0 分）',
      evidenceCount: 0,
      isGlossaryOnly: true,
      matchedBlockKey: null,
      matchedKind: null,
    }
  }

  return {
    clause,
    ratio: bestRatio,
    reason: bestReason,
    evidenceCount: bestEvidenceCount,
    isGlossaryOnly: false,
    matchedBlockKey: bestBlockKey,
    matchedKind: bestKind,
  }
}

export function scoreEvaluatorRubric(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
): DimensionScore {
  const findings: ScoreFinding[] = []
  const subChecks: SubCheckResult[] = []
  const antiGamingFlags: string[] = []
  const sections = extractHeadingSections(bundle.documents)
  const fullText = bundle.documents.map((d) => d.content).join('\n')
  const totalCjk = Math.max(1, countCjkChars(fullText))
  const shellCheck = detectTableOnlyGoodhartShell(bundle.documents, totalCjk)

  // 1. Mandatory Clauses with co-located substantive backing + single-block packing cap
  let weightSum = 0
  let earnedWeight = 0
  let fullClauseCount = 0
  let glossaryOnlyClauses = 0
  const blockUsageCounts = new Map<string, number>()
  let packedClauses = 0

  for (const clause of scenario.mandatoryClauses) {
    const w = clause.weight ?? 1
    weightSum += w
    const res = evaluateClause(clause, sections, new Set(blockUsageCounts.keys()))
    let effectiveRatio = res.ratio

    if (res.matchedBlockKey && res.ratio >= 0.55) {
      const prevUses = blockUsageCounts.get(res.matchedBlockKey) ?? 0
      blockUsageCounts.set(res.matchedBlockKey, prevUses + 1)
      if (prevUses >= 2) {
        // Packing 3+ distinct mandatory clauses into one single table/block is penalized
        effectiveRatio = round2(res.ratio * 0.35)
        packedClauses += 1
      }
    }

    earnedWeight += w * effectiveRatio
    if (effectiveRatio >= 0.99) {
      fullClauseCount += 1
    } else {
      if (res.isGlossaryOnly) {
        glossaryOnlyClauses += 1
        antiGamingFlags.push(`glossary_only_clause:${clause.id}`)
      }
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'mandatory_clause_backing',
        severity: effectiveRatio <= 0.25 ? 'error' : 'warn',
        message: `必答条款「${clause.title}」得分 ${(effectiveRatio * 100).toFixed(0)}%：${effectiveRatio < res.ratio ? '单一表格/段落过度打包多条必答条款，触发反刷分折减' : res.reason}`,
      })
    }
  }
  if (packedClauses > 0) {
    antiGamingFlags.push(`clause_packing_in_single_block(${packedClauses})`)
  }
  const hasReqReuse = Boolean(scenario.buriedIndicators?.length || scenario.lateRevisionSync || scenario.assetReuse)
  const hasProg = Boolean(scenario.progressiveAlignment || hasReqReuse)
  const clauseMax = hasProg ? 8 : 11
  const clauseScore = weightSum > 0 ? (earnedWeight / weightSum) * clauseMax : clauseMax

  // 2. Risk-Mitigation Specificity
  const riskMitigationKeys = new Set<string>()
  for (const sec of sections) {
    for (let i = 0; i < sec.blocks.length; i += 1) {
      const b1 = sec.blocks[i]!
      const b2 = sec.blocks[i + 1]
      const text = b1.kind === 'table_row' || !b2 ? b1.text : `${b1.text} ${b2.text}`
      if (isKeywordDumpBlock(text) || countCjkChars(text) < 16) continue
      const riskMatch = RISK_TRIGGER_RE.exec(text)
      const mitMatch = MITIGATION_ACTION_RE.exec(text)
      const quantMatch = RISK_QUANT_OR_OWNER_RE.exec(text)
      if (riskMatch && mitMatch && quantMatch) {
        riskMitigationKeys.add(`${sec.file}:${b1.line}:${riskMatch[0]}-${mitMatch[0]}`)
      }
    }
  }
  const riskCount = riskMitigationKeys.size
  const riskMax = hasProg ? 3 : 4
  const riskScore =
    riskCount >= 3 ? riskMax : riskCount === 2 ? round2(riskMax * 0.75) : riskCount === 1 ? round2(riskMax * 0.375) : 0
  if (riskCount < 3) {
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'risk_mitigation_specificity',
      severity: riskCount === 0 ? 'error' : 'warn',
      message: `具体风险缓释条数不足（有效「风险+动作+量化/责任人」共 ${riskCount} 条，目标 >= 3 条）`,
    })
  }

  // 3. Persona Rubric Alignment
  const persona = scenario.audiencePersona
  const reqKws = persona.requiredFocusKeywords ?? []
  let kwEarned = 0
  const missingOrWeakKws: string[] = []
  for (const kw of reqKws) {
    const kwLower = kw.toLowerCase()
    let bestKwScore = 0
    for (const sec of sections) {
      if (GLOSSARY_HEADING_RE.test(sec.heading)) continue
      const headingHasKw = sec.heading.toLowerCase().includes(kwLower)
      for (const blk of sec.blocks) {
        if (isKeywordDumpBlock(blk.text)) continue
        const inBlk = blk.text.toLowerCase().includes(kwLower)
        if (!inBlk && !headingHasKw) continue
        const substantive =
          countCjkChars(blk.text) >= 15 &&
          (SUBSTANTIVE_VERB_RE.test(blk.text) || /\d/.test(blk.text) || blk.kind === 'table_row')
        bestKwScore = Math.max(bestKwScore, substantive ? 1 : 0.25)
        if (bestKwScore >= 1) break
      }
      if (bestKwScore >= 1) break
    }
    kwEarned += bestKwScore
    if (bestKwScore < 1) missingOrWeakKws.push(kw)
  }
  const kwMax = hasProg ? 1.5 : 3
  const kwScore = reqKws.length > 0 ? (kwEarned / reqKws.length) * kwMax : kwMax
  if (missingOrWeakKws.length > 0) {
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'persona_focus_keywords',
      severity: 'warn',
      message: `评审人关注核心词缺少实质展开：${missingOrWeakKws.slice(0, 6).join('、')}`,
    })
  }

  const allowedSet = new Set((persona.allowedTerms ?? []).map((t) => t.trim()))
  const forbiddenHits: string[] = []
  for (const term of persona.forbiddenTerms ?? []) {
    const clean = term.trim()
    if (!clean || allowedSet.has(clean)) continue
    if (fullText.includes(clean)) {
      forbiddenHits.push(clean)
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'persona_forbidden_term',
        severity: 'error',
        message: `触发评审画像禁用词「${clean}」`,
        penalty: 1.5,
      })
    }
  }
  const forbiddenScore = forbiddenHits.length === 0 ? (hasProg ? 0.75 : 1) : 0
  const forbiddenExtraPenalty = Math.min(3, forbiddenHits.length * 1.5)

  let redlineHits = 0
  for (const check of scenario.personaRedlineChecks ?? []) {
    const matched = testRegexOrSubstring(fullText, check.forbiddenRegex)
    const allowed = check.allowWhenRegex ? testRegexOrSubstring(fullText, check.allowWhenRegex) : false
    if (matched && !allowed) {
      redlineHits += 1
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'persona_veto_redline',
        severity: 'error',
        message: `触碰评审否决红线「${check.description}」`,
        snippet: makeSnippet(check.forbiddenRegex),
        penalty: 2.5,
      })
    }
  }
  const redlineScore = redlineHits === 0 ? (hasProg ? 0.75 : 1) : 0
  const redlineExtraPenalty = Math.min(5, redlineHits * 2.5)

  const progEval = scenario.progressiveAlignment
    ? evaluateProgressiveAlignment(
        scenario.progressiveAlignment,
        sections,
        parseMarkdownTablesAndIssues(bundle.documents).tables,
        fullText,
        6,
      )
    : null
  if (progEval) {
    findings.push(...progEval.findings)
    subChecks.push(progEval.subCheck)
    antiGamingFlags.push(...progEval.antiGamingFlags)
  }
  const parsedTables = hasReqReuse ? parseMarkdownTablesAndIssues(bundle.documents).tables : []
  const reqReuseEval = hasReqReuse ? evaluateRequirementAndReuse(scenario, bundle, sections, parsedTables, 6) : null
  if (reqReuseEval) {
    findings.push(...reqReuseEval.findings)
    subChecks.push(...reqReuseEval.subChecks)
    antiGamingFlags.push(...reqReuseEval.antiGamingFlags)
  }

  const shellPenalty = shellCheck.isTableOnlyShell ? 6 : 0
  if (shellCheck.isTableOnlyShell) {
    antiGamingFlags.push('table_only_goodhart_shell')
  }

  const rawTotal =
    clauseScore +
    riskScore +
    kwScore +
    forbiddenScore +
    redlineScore +
    (progEval ? progEval.score : 0) +
    (reqReuseEval ? reqReuseEval.score : 0) -
    forbiddenExtraPenalty -
    redlineExtraPenalty -
    shellPenalty
  const score = round2(clamp(rawTotal, 0, MAX_SCORE))

  subChecks.push(
    { id: 'mandatory_clauses', label: '必答条款同窗口实质支撑（反关键词堆砌/单表打包）', passed: fullClauseCount === scenario.mandatoryClauses.length && packedClauses === 0, detail: `完整达标=${fullClauseCount}/${scenario.mandatoryClauses.length}${glossaryOnlyClauses > 0 ? `, 术语堆砌判0=${glossaryOnlyClauses}` : ''}${packedClauses > 0 ? `, 单块打包折减=${packedClauses}` : ''}`, delta: round2(clauseScore) },
    { id: 'risk_mitigation', label: '风险-缓释-量化/责任人闭环具体度', passed: riskCount >= 3, detail: `有效具体缓释条数=${riskCount} (目标 >= 3)`, delta: round2(riskScore) },
    { id: 'persona_alignment', label: `评审画像对齐（${scenario.personaSlug}）`, passed: missingOrWeakKws.length === 0 && forbiddenHits.length === 0 && redlineHits === 0, detail: `核心词缺口=${missingOrWeakKws.length}, 禁用词=${forbiddenHits.length}, 否决红线=${redlineHits}`, delta: round2(kwScore + forbiddenScore + redlineScore - forbiddenExtraPenalty - redlineExtraPenalty) },
  )

  return {
    id: 'evaluator_rubric',
    name: 'Evaluator Persona & Substantive Rubric',
    score,
    maxScore: MAX_SCORE,
    findings,
    subChecks,
    antiGamingFlags,
    metrics: {
      mandatoryClausesFull: fullClauseCount,
      mandatoryClausesTotal: scenario.mandatoryClauses.length,
      packedClauses,
      riskMitigationUnits: riskCount,
      weakFocusKeywords: missingOrWeakKws.length,
      forbiddenTermHits: forbiddenHits.length,
      redlineHits,
      ...(progEval
        ? {
            progressiveOptions: progEval.distinctOptionCount,
            progressiveTradeoffMatrix: progEval.hasTradeoffMatrix,
            blindRushCount: progEval.blindRushCount,
          }
        : {}),
      ...(reqReuseEval
        ? {
            mandatoryCoveragePct: reqReuseEval.mandatoryCoveragePct,
            missedMandatoryCount: reqReuseEval.missedMandatoryCount,
            crossModuleConsistencyPct: reqReuseEval.crossModuleConsistencyPct,
            unresolvedLinkTokens: reqReuseEval.unresolvedLinkTokens,
            assetReusePassed: reqReuseEval.assetReusePassed,
          }
        : {}),
    },
  }
}
