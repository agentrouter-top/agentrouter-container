// Table-cell canonical fact matcher & header-aware scale-normalized stale-fact leak detector.
// Extracted from factual-consistency.ts to keep every scorer strictly modular (<420L).
import type { ParsedMdTable } from '../markdown-utils.ts'
import { areScaleEquivalent, parseScaleQuantity } from '../numeric-utils.ts'
import {
  FENCE_LINE_RE,
  isReconciliationLine,
  makeSnippet,
  stripInlineMarkdown,
} from '../text-utils.ts'
import type { BenchmarkScenario, CandidateDocument, ScoreFinding } from '../types.ts'

export interface FactLabelDef {
  key: string
  expected: string
  aliases: string[]
}

const VALUE_TOKEN_RE =
  /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:亿元|万元|千元|元|亿|万|%|％|工作日|天|日|小时|分钟|分|秒|毫秒|个月|月|年|TB|GB|MB|Gbps|Mbps|ms|min|hr|h|s|座|个|台|套|项|人|家|次))/gi

const NON_KV_TABLE_HEADER_RE =
  /(?:方案[ABC一二三]|版本[ABC一二三]|第\d年|Y[1-5]|202[6-9]|203\d|违约金|扣减|阶梯|档位|占比|分项|单价|压测|实测)/i

const SKIP_VAL_COL_HEADER_RE =
  /(?:实测|压测|违约|扣减|罚金|方案|阶梯|阈值|预警|占比|权重|备注|说明|旧版|原口径|废止)/i

function extractClauseContaining(line: string, idx: number, len: number): string {
  const sepRe = /[，。；;！？\n|]/
  let start = idx
  while (start > 0 && !sepRe.test(line[start - 1]!)) start -= 1
  let end = idx + len
  while (end < line.length && !sepRe.test(line[end]!)) end += 1
  return line.slice(start, end)
}

export function verifyTableFactCells(
  tables: readonly ParsedMdTable[],
  factDefs: readonly FactLabelDef[],
  numericConflictKeys: Set<string>,
  affirmedFactKeys: Set<string>,
  findings: ScoreFinding[],
): { mismatchCount: number; scaleEquivAccepted: number } {
  let mismatchCount = 0
  let scaleEquivAccepted = 0

  for (const table of tables) {
    const joinedHeaders = table.headers.join(' ')
    if (NON_KV_TABLE_HEADER_RE.test(joinedHeaders)) continue

    const reconColIndices = new Set<number>()
    const skipValColIndices = new Set<number>()
    for (let c = 0; c < table.headers.length; c += 1) {
      const h = table.headers[c] ?? ''
      if (isReconciliationLine(h)) reconColIndices.add(c)
      if (SKIP_VAL_COL_HEADER_RE.test(h)) skipValColIndices.add(c)
    }

    for (const row of table.rows) {
      const joinedRow = row.cells.join(' | ')
      const rowIsRecon = isReconciliationLine(joinedRow)

      for (let c = 0; c < Math.min(2, row.cells.length - 1); c += 1) {
        if (reconColIndices.has(c)) continue
        const labelPlain = stripInlineMarkdown(row.cells[c] ?? '').replace(/[：:\s]/g, '')
        if (!labelPlain || labelPlain.length > 20) continue

        for (const fact of factDefs) {
          const expectedQty = parseScaleQuantity(fact.expected)
          if (!expectedQty) continue
          const matchedAlias = fact.aliases.some(
            (a) =>
              labelPlain === a ||
              (a.length >= 2 && labelPlain.includes(a) && labelPlain.length <= a.length + 5),
          )
          if (!matchedAlias) continue

          for (let vc = c + 1; vc < row.cells.length; vc += 1) {
            if (reconColIndices.has(vc) || skipValColIndices.has(vc)) continue
            const valPlain = stripInlineMarkdown(row.cells[vc] ?? '').trim()
            if (!valPlain) continue
            const cellIsRecon = isReconciliationLine(valPlain)
            const tokens = valPlain.match(VALUE_TOKEN_RE) ?? []
            if (tokens.length === 0) continue

            let foundMatch = false
            let firstMismatch: string | null = null
            for (const tok of tokens) {
              const actualQty = parseScaleQuantity(tok)
              if (actualQty && expectedQty.kind !== actualQty.kind) continue
              if (areScaleEquivalent(tok, fact.expected)) {
                foundMatch = true
                if (!rowIsRecon && !cellIsRecon) affirmedFactKeys.add(fact.key)
                if (tok.replace(/\s+/g, '') !== fact.expected.replace(/\s+/g, '')) {
                  scaleEquivAccepted += 1
                }
                break
              } else if (!firstMismatch) {
                firstMismatch = tok
              }
            }

            if (!foundMatch && firstMismatch && !rowIsRecon && !cellIsRecon) {
              const dedupKey = `${table.file}:${row.line}:${fact.key}`
              if (!numericConflictKeys.has(dedupKey)) {
                numericConflictKeys.add(dedupKey)
                mismatchCount += 1
                findings.push({
                  dimension: 'factual_consistency',
                  rule: 'scale_numeric_mismatch',
                  severity: 'error',
                  file: table.file,
                  line: row.line,
                  message: `表格指标「${fact.key}」写为 ${firstMismatch}，与基准事实 ${fact.expected} 冲突`,
                  snippet: makeSnippet(joinedRow),
                  penalty: 4.5,
                })
              }
            }
            break
          }
        }
      }
    }
  }

  return { mismatchCount, scaleEquivAccepted }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findStaleValueHit(
  text: string,
  staleValues: readonly string[],
  contextHints: readonly string[] | undefined,
  activeFacts: ReadonlyArray<{ key: string; aliases: string[]; expected: string }>,
): string | null {
  const plain = stripInlineMarkdown(text)

  const hintMatchesClause = (idx: number, len: number, matchedTok: string): boolean => {
    const clause = extractClauseContaining(plain, idx, len)
    if (contextHints?.length) {
      return contextHints.some((h) => clause.includes(h))
    }
    // Do not flag a token that legitimately states a different active canonical fact in this clause (e.g. 实施周期 6个月 vs stale 留存180天)
    for (const af of activeFacts) {
      if (af.aliases.some((a) => clause.includes(a)) && areScaleEquivalent(matchedTok, af.expected)) {
        return false
      }
    }
    return true
  }

  for (const sv of staleValues) {
    const svQty = parseScaleQuantity(sv)
    if (svQty && svQty.kind !== 'count') {
      for (const m of plain.matchAll(VALUE_TOKEN_RE)) {
        const tok = m[0]
        if (areScaleEquivalent(tok, sv) && hintMatchesClause(m.index ?? 0, tok.length, tok)) {
          return tok
        }
      }
    } else if (/^\d/.test(sv)) {
      const re = new RegExp(`(?<!\\d)${escapeRegExp(sv)}(?!\\d)`, 'g')
      for (const m of plain.matchAll(re)) {
        if (hintMatchesClause(m.index ?? 0, m[0].length, m[0])) return m[0]
      }
    } else {
      let pos = plain.indexOf(sv)
      while (pos >= 0) {
        if (hintMatchesClause(pos, sv.length, sv)) return sv
        pos = plain.indexOf(sv, pos + sv.length)
      }
    }
  }
  return null
}

export function checkStaleFacts(
  scenario: BenchmarkScenario,
  docs: readonly CandidateDocument[],
  docLinesByLabel: ReadonlyMap<string, string[]>,
  tables: readonly ParsedMdTable[],
  findings: ScoreFinding[],
): number {
  const tableActiveTextByLoc = new Map<string, string>()
  for (const table of tables) {
    const reconColIndices = new Set<number>()
    for (let c = 0; c < table.headers.length; c += 1) {
      if (isReconciliationLine(table.headers[c] ?? '')) reconColIndices.add(c)
    }
    if (reconColIndices.size === 0) continue
    for (const row of table.rows) {
      const activeCells = row.cells.filter((_, idx) => !reconColIndices.has(idx))
      tableActiveTextByLoc.set(`${table.file}:${row.line}`, activeCells.join(' | '))
    }
  }

  const activeFacts = Object.entries(scenario.projectFacts)
    .map(([key, v]) => ({ key, expected: String(v).trim(), aliases: [key, ...(scenario.factAliases?.[key] ?? [])] }))
    .filter((f) => parseScaleQuantity(f.expected) !== null)

  let staleLeakCount = 0
  for (const stale of scenario.staleForbiddenFacts ?? []) {
    let leaked = false
    for (const doc of docs) {
      const lines = docLinesByLabel.get(doc.label) ?? []
      let inFence = false
      for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i]!
        if (FENCE_LINE_RE.test(rawLine)) {
          inFence = !inFence
          continue
        }
        if (inFence || isReconciliationLine(rawLine)) continue

        const loc = `${doc.label}:${i + 1}`
        const checkText = tableActiveTextByLoc.get(loc) ?? rawLine
        const hitVal = findStaleValueHit(checkText, stale.staleValues, stale.contextHints, activeFacts)
        if (!hitVal) continue

        staleLeakCount += 1
        leaked = true
        findings.push({
          dimension: 'factual_consistency',
          rule: 'stale_fact_leak',
          severity: 'error',
          file: doc.label,
          line: i + 1,
          message: `过时口径「${stale.label}=${hitVal}」泄露到有效正文（应已由 ${stale.supersededBy} 覆盖）`,
          snippet: makeSnippet(rawLine),
          penalty: 4.5,
        })
        break
      }
      if (leaked) break
    }
  }

  return staleLeakCount
}
