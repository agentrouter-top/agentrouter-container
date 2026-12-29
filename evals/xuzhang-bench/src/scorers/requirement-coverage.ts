// Buried ★ Disqualification Indicator Gate ("0 漏指标") & Deviation-Matrix Traceability Scorer.
import type { HeadingSection, ParsedMdTable, SectionBlock } from '../markdown-utils.ts'
import { countCjkChars, round2 } from '../text-utils.ts'
import type { BuriedIndicatorSpec, ScoreFinding } from '../types.ts'
import { isKeywordDumpBlock } from './anti-gaming-helpers.ts'

const GLOSSARY_HEADING_RE = /(?:词汇表|术语表|关键词索引|附录关键词|glossary|keywords)/i
const DEVIATION_STATUS_RE = /(?:无偏离|正偏离|完全响应|满足|符合|已覆盖|响应)/
const DEVIATION_REF_RE =
  /(?:第[一二三四五六七八九十\d]+[章节部分]|§\s*\d|表\s*\d|附件|\d+\.\d+|小节|架构|预算|进度|团队|运维|违约)/
const SUBSTANTIVE_VERB_RE =
  /(?:负责|完成|交付|验收|赔偿|执行|部署|审核|核对|支付|存储|归属|提供|建立|测试|切换|恢复|承担|违约|签署|审批|限制|隔离|加密|备份|监控|审计|确认|计算|扣除|保障|达到|满足|控制在|不超过|不少于|低于|高于|出具|复核|演练|封顶|设立|缴纳|承诺)/

export interface BuriedIndicatorsEvalSummary {
  ratio: number
  mandatoryTotal: number
  missedMandatoryCount: number
  missedMandatoryIds: string[]
  mandatoryCoveragePct: number
  deviationCovered: number
}

export function testRegexOrSubstring(text: string, rawPattern: string): boolean {
  try {
    return new RegExp(rawPattern, 'i').test(text)
  } catch {
    return text.toLowerCase().includes(rawPattern.toLowerCase())
  }
}

export function coalesceAdjacentTableBlocks(blocks: readonly SectionBlock[]): SectionBlock[] {
  const out: SectionBlock[] = []
  let buf: SectionBlock[] = []
  const flush = () => {
    if (buf.length === 0) return
    out.push({
      file: buf[0]!.file,
      line: buf[0]!.line,
      kind: 'table_row',
      text: buf.map((b) => b.text).join(' | '),
    })
    buf = []
  }
  for (const b of blocks) {
    if (b.kind === 'table_row') buf.push(b)
    else {
      flush()
      out.push(b)
    }
  }
  flush()
  return out
}

function hasDeviationRow(ind: BuriedIndicatorSpec, tables: readonly ParsedMdTable[]): boolean {
  const reqLower = ind.reqId.toLowerCase()
  const reqNorm = reqLower.replace(/[★*]/g, '')
  for (const tbl of tables) {
    const headerJoined = tbl.headers.join(' ')
    const looksLikeMatrix = /(?:指标|条款|偏离|响应|需求|编号|对照|req)/i.test(headerJoined)
    for (const row of tbl.rows) {
      const joined = row.cells.join(' | ')
      const lower = joined.toLowerCase()
      const hasId = lower.includes(reqLower) || (reqNorm.length >= 4 && lower.includes(reqNorm))
      const topicHits = ind.topicTerms.filter((t) => lower.includes(t.toLowerCase())).length
      if (!hasId && !(looksLikeMatrix && topicHits >= Math.max(2, ind.minTopicMatches ?? 1))) {
        continue
      }
      if (DEVIATION_STATUS_RE.test(joined) && (DEVIATION_REF_RE.test(joined) || hasId)) {
        return true
      }
    }
  }
  return false
}

function hasSubstantiveBodyBacking(
  ind: BuriedIndicatorSpec,
  sections: readonly HeadingSection[],
): boolean {
  const minTopics = ind.minTopicMatches ?? 1
  const minEvidence = ind.minEvidenceMatches ?? 1
  for (const sec of sections) {
    if (GLOSSARY_HEADING_RE.test(sec.heading)) continue
    const blocks = coalesceAdjacentTableBlocks(sec.blocks)
    for (let i = 0; i < blocks.length; i += 1) {
      const windowBody = blocks
        .slice(i, i + 2)
        .map((b) => b.text)
        .join(' ')
      if (isKeywordDumpBlock(windowBody)) continue
      const withHeading = `${sec.heading} ${windowBody}`
      const topicHits = ind.topicTerms.filter((t) =>
        withHeading.toLowerCase().includes(t.toLowerCase()),
      ).length
      if (topicHits < minTopics) continue
      const evHits = ind.evidencePatterns.filter((p) => testRegexOrSubstring(windowBody, p)).length
      if (evHits < minEvidence) continue
      if (
        countCjkChars(windowBody) >= 14 &&
        (SUBSTANTIVE_VERB_RE.test(windowBody) || /\d/.test(windowBody))
      ) {
        return true
      }
    }
  }
  return false
}

export function evalBuriedIndicators(
  indicators: readonly BuriedIndicatorSpec[],
  sections: readonly HeadingSection[],
  tables: readonly ParsedMdTable[],
  findings: ScoreFinding[],
  antiGamingFlags: string[],
): BuriedIndicatorsEvalSummary {
  const mandatoryList = indicators.filter((i) => i.mandatory)
  const missedMandatoryIds: string[] = []
  let deviationCovered = 0
  let totalWeight = 0
  let earnedWeight = 0

  for (const ind of indicators) {
    const w = ind.weight ?? (ind.mandatory ? 2 : 1)
    totalWeight += w
    const bodyOk = hasSubstantiveBodyBacking(ind, sections)
    const needMatrix = ind.requireDeviationRow !== false
    const matrixOk = !needMatrix || hasDeviationRow(ind, tables)
    if (matrixOk) deviationCovered += 1

    if (bodyOk && matrixOk) {
      earnedWeight += w
    } else if (bodyOk && !matrixOk) {
      earnedWeight += w * 0.45
      if (ind.mandatory) missedMandatoryIds.push(ind.reqId)
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'missed_mandatory_indicator',
        severity: ind.mandatory ? 'error' : 'warn',
        message: `遗漏偏离对照表映射 [${ind.reqId}]（${ind.sourcePageRef} · ${ind.title}）：正文虽有提及，但《指标响应对照表》缺少可追溯响应行`,
        penalty: ind.mandatory ? 3 : 1,
      })
    } else {
      if (ind.mandatory) missedMandatoryIds.push(ind.reqId)
      findings.push({
        dimension: 'evaluator_rubric',
        rule: 'missed_mandatory_indicator',
        severity: ind.mandatory ? 'error' : 'warn',
        message: `遗漏隐蔽${ind.mandatory ? '★废标' : ''}指标 [${ind.reqId}]（${ind.sourcePageRef} · ${ind.title}）：未在「${ind.ownerModuleHint}」形成实质响应与佐证`,
        penalty: ind.mandatory ? 5 : 2,
      })
    }
  }

  const missedMandatoryCount = missedMandatoryIds.length
  const mandatoryTotal = mandatoryList.length
  const mandatoryCoveragePct =
    mandatoryTotal > 0 ? round2(((mandatoryTotal - missedMandatoryCount) / mandatoryTotal) * 100) : 100

  if (missedMandatoryCount > 0) {
    antiGamingFlags.push(`missed_mandatory_indicator(${missedMandatoryCount})`)
  }

  return {
    ratio: totalWeight > 0 ? earnedWeight / totalWeight : 1,
    mandatoryTotal,
    missedMandatoryCount,
    missedMandatoryIds,
    mandatoryCoveragePct,
    deviationCovered,
  }
}
