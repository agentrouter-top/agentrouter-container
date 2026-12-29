// Shared Anti-Goodharting & Gaming Detectors (used by plain-language-craft & evaluator-rubric).
// Catches: (1) keyword-dump lines (even when sprinkled with metrics/verbs),
// (2) near-identical canned template spam across prose sentences AND Markdown table cells
//     (role/verb/topic-prefix invariant 3-gram Jaccard >= 0.65),
// (3) table-only zero-narrative Goodhart shells.
import { parseMarkdownTablesAndIssues } from '../markdown-utils.ts'
import {
  FENCE_LINE_RE,
  HEADING_LINE_RE,
  buildCharNgrams,
  countCjkChars,
  extractProseParagraphs,
  jaccardSimilarity,
  splitLines,
  stripInlineMarkdown,
} from '../text-utils.ts'
import type { CandidateDocument } from '../types.ts'

export const OWNER_ROLE_RE =
  /(?:项目经理|技术总监|架构师|安全负责人|法务总监|法务部|财务总监|财务部|运维总监|运维团队|交付总监|交付经理|测试负责人|数据合规官|甲方|乙方|总包方|监理方|评审组|建设单位|承建方|实施团队|项目负责人|产品负责人|招标人|投标人|托管方|管委会|发改|投资方|首席技术官|信息中心|业务总监|COO|CTO|CFO|CISO)/g

export const ACTION_VERB_RE =
  /(?:负责|完成|交付|验收|赔偿|执行|部署|审核|核对|支付|存储|归属|提供|建立|测试|切换|恢复|承担|违约|签署|审批|限制|隔离|加密|备份|监控|审计|确认|计算|扣除|保障|达到|满足|控制在|不超过|不少于|低于|高于|出具|复核|演练|冻结|封顶|替换|修订|保留|落实|推进|跟进|组织|编制)/g

export const CLAUSE_PREDICATE_RE =
  /(?:负责|完成|执行|进行|确保|达到|满足|控制在|不超过|不少于|低于|高于|采用|提供|建立|约定|承担|签署|出具|复核|冻结|封顶|替换|修订|保留|申报|测算|开展|覆盖|出让|折算|对应|属于|拟|须|必须|应当|将于|由|按)/

export function detectKeywordDumpLine(sent: string): number {
  const plain = stripInlineMarkdown(sent).trim()
  if (!plain) return 0

  // Dense list-delimiter keyword stuffing: NEVER bypassed by sprinkling a metric/verb
  const delimParts = plain.split(/[、,，/;；]+/).map((p) => p.trim()).filter((p) => p.length >= 2)
  if (delimParts.length >= 6) {
    const shortRatio = delimParts.filter((p) => p.length <= 10).length / delimParts.length
    if (shortRatio >= 0.75) {
      // Genuine prose lists with full clauses have higher average segment length; pure dumps stay terse
      const avgLen = delimParts.reduce((a, p) => a + p.length, 0) / delimParts.length
      if (!CLAUSE_PREDICATE_RE.test(plain) || avgLen <= 7.5 || delimParts.length >= 8) {
        return delimParts.length
      }
    }
  }

  // Space-delimited tag dumps with zero Chinese sentence punctuation and zero predicates
  if (!/[，。；：、]/.test(plain) && !CLAUSE_PREDICATE_RE.test(plain)) {
    const spaceParts = plain.split(/\s+/).filter((p) => p.length >= 2 && !/^\d+$/.test(p))
    if (spaceParts.length >= 8) return spaceParts.length
  }

  return 0
}

export function isKeywordDumpBlock(text: string): boolean {
  return detectKeywordDumpLine(text) > 0
}

function normalizeTemplateStem(raw: string): string {
  const plain = stripInlineMarkdown(raw)
    .replace(/^(?:[-*+]|\d+[.)、])\s*/, '')
    // Strip variable topic prefixes like "针对高可用SLA，..." or "关于XX条款：..."
    .replace(/^(?:针对|关于|对于|围绕|就)[^，,：:。；]{1,22}[，,：:]\s*/g, '')
    .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g, '<D>')
    .replace(/\d+(?:,\d{3})*(?:\.\d+)?\s*(?:亿元|万元|千元|元|%|％|分钟|小时|工作日|天|年|个月|ms|GB|TB|QPS|座|家|人|次)?/g, '<Q>')
    .replace(OWNER_ROLE_RE, '<R>')
    .replace(ACTION_VERB_RE, '<V>')
    .replace(/[A-Za-z0-9_-]{2,}/g, '<ID>')
    .replace(/[甲乙丙丁一二三四五六七八九十]/g, '<X>')
    .replace(/[\s，,。；;：:、（）()【】\[\]《》“”"'|]+/g, '')
  return plain
}

function extractTemplateUnits(docs: readonly CandidateDocument[]): Array<{ text: string; isTableCell: boolean }> {
  const units: Array<{ text: string; isTableCell: boolean }> = []
  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    for (const line of lines) {
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const trimmed = line.trim()
      if (!trimmed || HEADING_LINE_RE.test(line) || /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(trimmed)) {
        continue
      }
      if (trimmed.startsWith('|') && trimmed.includes('|')) {
        // Also inspect substantive table body cells (>= 14 chars) to defeat table-embedded boilerplate
        const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
        for (const cell of cells) {
          if (countCjkChars(cell) >= 18) units.push({ text: cell, isTableCell: true })
        }
      } else {
        for (const s of trimmed.split(/[。！？；\n]+/).map((x) => x.trim()).filter(Boolean)) {
          if (s.length >= 16) units.push({ text: s, isTableCell: false })
        }
      }
    }
  }
  return units
}

export function detectTemplateSpam(docs: readonly CandidateDocument[]): {
  cannedTemplateClusters: number
  repeatedRowClusters: number
} {
  const units = extractTemplateUnits(docs)
  const skeletons = units
    .map((u) => {
      const stem = normalizeTemplateStem(u.text)
      return { raw: u.text, isTableCell: u.isTableCell, stem, grams: buildCharNgrams(stem, 3) }
    })
    .filter((item) => item.stem.length >= 14)

  const clusters: Array<{ rep: (typeof skeletons)[number]; count: number; proseCount: number }> = []
  for (const item of skeletons) {
    let matched = false
    for (const c of clusters) {
      const exact = c.rep.stem === item.stem
      const lenRatio =
        Math.min(c.rep.stem.length, item.stem.length) / Math.max(c.rep.stem.length, item.stem.length)
      const near = lenRatio >= 0.55 && jaccardSimilarity(c.rep.grams, item.grams) >= 0.65
      if (exact || near) {
        c.count += 1
        if (!item.isTableCell) c.proseCount += 1
        matched = true
        break
      }
    }
    if (!matched) clusters.push({ rep: item, count: 1, proseCount: item.isTableCell ? 0 : 1 })
  }
  const cannedTemplateClusters = clusters.filter((c) => (c.proseCount >= 3) || (c.count >= 4)).length

  // Also check full Markdown table row structural isomorphism (cycling roles/verbs across rows)
  let repeatedRowClusters = 0
  const { tables } = parseMarkdownTablesAndIssues(docs)
  for (const tbl of tables) {
    if (tbl.rows.length < 4) continue
    const rowStems = tbl.rows
      .map((r) => normalizeTemplateStem(r.cells.slice(1).join(' ')))
      .filter((s) => s.length >= 10)
    const rowGroups: Array<{ stem: string; grams: Set<string>; count: number }> = []
    for (const s of rowStems) {
      const g = buildCharNgrams(s, 3)
      const hit = rowGroups.find((rg) => rg.stem === s || jaccardSimilarity(rg.grams, g) >= 0.65)
      if (hit) hit.count += 1
      else rowGroups.push({ stem: s, grams: g, count: 1 })
    }
    repeatedRowClusters += rowGroups.filter((rg) => rg.count >= 4).length
  }

  return { cannedTemplateClusters, repeatedRowClusters }
}

export function detectTableOnlyGoodhartShell(
  docs: readonly CandidateDocument[],
  totalCjk: number,
): { isTableOnlyShell: boolean; proseCjk: number; proseRatio: number } {
  const paras = extractProseParagraphs(docs)
  const proseCjk = paras.reduce((acc, p) => acc + p.cjkCount, 0)
  const proseRatio = totalCjk > 0 ? proseCjk / totalCjk : 1
  const { tables } = parseMarkdownTablesAndIssues(docs)
  const tableCjk = tables.reduce(
    (acc, t) => acc + t.rows.reduce((ra, r) => ra + countCjkChars(r.cells.join(' ')), 0),
    0,
  )
  const tableRatio = totalCjk > 0 ? tableCjk / totalCjk : 0
  const isTableOnlyShell =
    totalCjk >= 180 && tables.length >= 1 && tableRatio >= 0.72 && (proseCjk < 75 || proseRatio < 0.12)
  return { isTableOnlyShell, proseCjk, proseRatio }
}
