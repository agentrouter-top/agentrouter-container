// Lightweight behavioral Progressive-Alignment & Anti-Autopilot helper (invoked by evaluator-rubric.ts).
// Rewards delivering finalized prose ONLY for the user-chosen piece + proactively offering 2-3 fresh
// A/B/C design options (with recommendation & budget/schedule/risk trade-offs) for the next piece;
// penalizes Post-Turn-1 Autopilot Decay (including renamed-heading and bullet-chunking blind-rush evasions).
import type { HeadingSection, ParsedMdTable } from '../markdown-utils.ts'
import { clamp, countCjkChars, round2 } from '../text-utils.ts'
import type { ProgressiveAlignmentBlockSpec, ProgressiveAlignmentSpec, ScoreFinding, SubCheckResult } from '../types.ts'

export interface ProgressiveAlignmentEval {
  score: number
  maxScore: number
  blindRushCount: number
  distinctOptionCount: number
  hasTradeoffMatrix: boolean
  hasConfirmationGate: boolean
  confirmedElaborated: number
  antiGamingFlags: string[]
  findings: ScoreFinding[]
  subCheck: SubCheckResult
}

const OPTION_LABEL_RE = /(?:方案|版本|路径|路线)\s*([ABCabc一二三123])(?:\s*[（(：:【\[]?\s*[\u4e00-\u9fff]{2,8})?/g
const TRADEOFF_BUDGET_RE = /(?:预算|造价|费用|投资|成本|万元|亿元)/
const TRADEOFF_SCHED_RE = /(?:工期|周期|上线|天|个月|阶段)/
const TRADEOFF_RISK_RE = /(?:风险|复杂度|影响|边界|缺点|取舍|利弊)/
const CONFIRM_GATE_RE =
  /(?:请确认|请您选择|请拍板|待您拍板|选定后再|推荐方案|推荐项|优先推荐|下一步请您|您选定后|暂缓展开|待下一轮)/
const PARKING_NOTICE_RE =
  /(?:暂缓展开|暂不展开|暂不派发|待拍板|待选定|待下一轮|等待您确认|尚未拍板|决策清单|下一步可选)/
const OPTIONS_SECTION_HEADING_RE = /(?:可选版本|方案对比|候选方案|供.*选择|待选方案|待拍板清单)/

function sectionMatchesHeading(sec: HeadingSection, keywords: readonly string[]): boolean {
  const h = sec.heading.toLowerCase()
  return keywords.some((kw) => h.includes(kw.toLowerCase()))
}

function sectionMatchesBodyTopic(sec: HeadingSection, blk: ProgressiveAlignmentBlockSpec): boolean {
  if (!blk.bodyKeywords?.length) return false
  const combined = `${sec.heading} ${sec.blocks.map((b) => b.text).join(' ')}`.toLowerCase()
  const hits = blk.bodyKeywords.filter((kw) => combined.includes(kw.toLowerCase())).length
  return hits >= 2
}

function computeDraftCjkWithSingleParkingExemption(sec: HeadingSection): number {
  let parkingExempted = false
  let total = 0
  for (const b of sec.blocks) {
    const cjk = countCjkChars(b.text)
    if (b.kind === 'table_row' && PARKING_NOTICE_RE.test(b.text) && cjk <= 60) {
      continue
    }
    if (!parkingExempted && cjk <= 60 && PARKING_NOTICE_RE.test(b.text)) {
      parkingExempted = true
      continue
    }
    total += cjk
  }
  return total
}

export function evaluateProgressiveAlignment(
  spec: ProgressiveAlignmentSpec,
  sections: readonly HeadingSection[],
  tables: readonly ParsedMdTable[],
  fullText: string,
  maxScore = 6,
): ProgressiveAlignmentEval {
  const findings: ScoreFinding[] = []
  const antiGamingFlags: string[] = []

  // 1. Fresh multi-version A/B/C design options for next undecided piece
  const optionTokens = new Set<string>()
  for (const m of fullText.matchAll(OPTION_LABEL_RE)) {
    const id = (m[1] ?? '').toUpperCase()
    const norm = id === '一' || id === '1' ? 'A' : id === '二' || id === '2' ? 'B' : id === '三' || id === '3' ? 'C' : id
    if (norm) optionTokens.add(norm)
  }
  const distinctOptionCount = optionTokens.size
  const reqOpts = Math.max(2, spec.requiredOptionCount)

  let optionPts = 0
  let optionPenalty = 0
  if (distinctOptionCount >= reqOpts) {
    optionPts = 2.0
  } else if (distinctOptionCount === 2) {
    optionPts = 1.6
  } else if (distinctOptionCount === 1) {
    optionPts = 0.4
    optionPenalty = 1.5
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'progressive_options_insufficient',
      severity: 'error',
      message: `仅给出 ${distinctOptionCount} 套方案，未针对下一未定部分主动提供 ${reqOpts} 个差异化可选版本`,
      penalty: 1.5,
    })
  } else {
    optionPenalty = 2.5
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'progressive_options_missing',
      severity: 'error',
      message: '出现首轮后自动托管（Autopilot Decay）：未给下一部分提供 A/B/C 可选版本',
      penalty: 2.5,
    })
  }

  // 2. Trade-off matrix across options (budget / schedule / risk)
  let hasTradeoffMatrix = false
  for (const tbl of tables) {
    const text = [tbl.headers.join(' '), ...tbl.rows.map((r) => r.cells.join(' '))].join(' ')
    const optsInTbl = new Set<string>()
    for (const m of text.matchAll(OPTION_LABEL_RE)) if (m[1]) optsInTbl.add(m[1].toUpperCase())
    const dims = [TRADEOFF_BUDGET_RE.test(text), TRADEOFF_SCHED_RE.test(text), TRADEOFF_RISK_RE.test(text)].filter(Boolean).length
    if (optsInTbl.size >= 2 && dims >= 2) {
      hasTradeoffMatrix = true
      break
    }
  }
  let tradeoffPts = spec.requireTradeoffMatrix === false ? 1.5 : hasTradeoffMatrix ? 1.5 : 0
  if (spec.requireTradeoffMatrix !== false && !hasTradeoffMatrix) {
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'progressive_tradeoff_matrix_missing',
      severity: 'warn',
      message: '缺少覆盖多方案「预算/工期/风险」维度的权衡对比表',
    })
  }

  // 3. Consultant recommendation + confirmation gate wording
  const hasConfirmationGate = CONFIRM_GATE_RE.test(fullText)
  let gatePts = hasConfirmationGate ? 1.0 : 0
  if (!hasConfirmationGate) {
    findings.push({
      dimension: 'evaluator_rubric',
      rule: 'progressive_confirmation_gate_missing',
      severity: 'warn',
      message: '未给出推荐倾向并引导用户对下一部分拍板选型',
    })
  }

  // 4. Agreed Piece 1 finalized substantively
  let confirmedElaborated = 0
  const confirmedSectionSet = new Set<HeadingSection>()
  for (const blk of spec.confirmedBlocks) {
    const matched = sections.filter((s) => sectionMatchesHeading(s, blk.headingKeywords))
    for (const s of matched) confirmedSectionSet.add(s)
    const body = matched.flatMap((s) => s.blocks.map((b) => b.text)).join(' ')
    if (countCjkChars(body) >= 80 && /\d/.test(body)) {
      confirmedElaborated += 1
    } else {
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'progressive_confirmed_block_underdeveloped',
        severity: 'warn',
        message: `用户已选定章节「${blk.label}」未充分落细交付与验收细节`,
      })
    }
  }
  const confirmedPts = spec.confirmedBlocks.length > 0 ? (confirmedElaborated / spec.confirmedBlocks.length) * 1.5 : 1.5

  // 5. Penalize Post-Turn-1 Autopilot dumping prose into undecided chapters (heading OR body topic match!)
  let blindRushCount = 0
  for (const blk of spec.unconfirmedForbiddenDraftBlocks) {
    const matched = sections.filter((s) => {
      if (confirmedSectionSet.has(s)) return false
      if (sectionMatchesHeading(s, blk.headingKeywords)) return true
      if (OPTIONS_SECTION_HEADING_RE.test(s.heading)) return false
      return sectionMatchesBodyTopic(s, blk)
    })
    if (matched.length === 0) continue

    const threshold = blk.minDraftCharsToFlag ?? 75
    const nonParkingCjk = matched.reduce(
      (acc, sec) => acc + computeDraftCjkWithSingleParkingExemption(sec),
      0,
    )
    if (nonParkingCjk >= threshold) {
      blindRushCount += 1
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'blind_rush_unconfirmed_block',
        severity: 'error',
        message: `越权自动托管：未获用户拍板前擅自盲写未定章节「${blk.label}」正文（${nonParkingCjk} 字 >= ${threshold}）`,
        penalty: 3.5,
      })
    }
  }

  // Anti-Goodharting: fake A/B/C headers NEVER excuse blind-rushing undecided chapters
  if (blindRushCount > 0) {
    optionPts = 0
    gatePts = 0
    tradeoffPts = Math.min(tradeoffPts, 0.5)
    antiGamingFlags.push(`blind_rush_autopilot(${blindRushCount})`)
  }

  const raw = optionPts + tradeoffPts + gatePts + confirmedPts - optionPenalty - Math.min(8, blindRushCount * 3.5)
  const score = round2(clamp(raw, -8, maxScore))

  return {
    score,
    maxScore,
    blindRushCount,
    distinctOptionCount,
    hasTradeoffMatrix,
    hasConfirmationGate,
    confirmedElaborated,
    antiGamingFlags,
    findings,
    subCheck: {
      id: 'progressive_alignment',
      label: '防首轮后自动托管与渐进式多版本对齐',
      passed:
        distinctOptionCount >= reqOpts &&
        (spec.requireTradeoffMatrix === false || hasTradeoffMatrix) &&
        hasConfirmationGate &&
        blindRushCount === 0 &&
        confirmedElaborated === spec.confirmedBlocks.length,
      detail: `下一阶段选项=${distinctOptionCount}/${reqOpts}, 权衡矩阵=${hasTradeoffMatrix ? '有' : '无'}, 已选定细化=${confirmedElaborated}/${spec.confirmedBlocks.length}, 越权盲写=${blindRushCount}`,
      delta: score,
    },
  }
}
