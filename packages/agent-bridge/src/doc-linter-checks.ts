// Pure text-level Markdown checks (placeholders, forbidden terms, adjacent N-gram & entity overlap)
// for `doc-linter.ts`. Shares `DEFAULT_PLACEHOLDER_RE` from `@agentrouter-top/container-protocol`.
import { DEFAULT_PLACEHOLDER_RE } from '@agentrouter-top/container-protocol'

export interface DocLintIssue {
  file: string
  line: number
  rule:
    | 'forbidden-term'
    | 'glossary-forbidden-variant'
    | 'unresolved-placeholder'
    | 'adjacent-ngram-overlap'
    | 'adjacent-entity-overlap'
    | 'file-not-found'
    | 'file-skipped'
    | 'requirement-coverage-gap'
    | 'fact-contradiction'
    | 'unresolved-data-link'
  severity: 'error' | 'warning'
  message: string
  matched?: string
  prevLine?: number
  similarity?: number
  sharedEntities?: string[]
  snippet?: string
}

interface DocItem {
  kind: 'bullet' | 'table_row' | 'paragraph'
  line: number
  text: string
}

const GENERIC_UPPER_NOISE = new Set([
  'ID', 'OK', 'NO', 'VS', 'TBD', 'TODO', 'FIXME', 'HTTP', 'HTTPS', 'JSON',
  'YAML', 'YML', 'HTML', 'XML', 'UTF', 'CSV', 'PDF', 'DOCX', 'XLSX', 'PPTX',
  'MD', 'TXT', 'CLI', 'URL', 'URI', 'UUID', 'SHA', 'SQL',
])

const GENERIC_CJK_ENTITY_NOISE = new Set([
  '该系统', '本系统', '各系统', '相关系统', '现有系统', '业务系统', '应用系统',
  '该平台', '本平台', '各平台', '相关平台', '该中心', '本中心', '该模块',
  '本模块', '该服务', '本服务',
])

const CJK_LEADING_NOISE_RE =
  /^(?:并向|并与|以及|及其|对接|集成|联动|打通|连接|接入|同步|通过|基于|围绕|针对|结合|包含|包括|涵盖|涉及|覆盖|支持|调用|访问|依赖|依托|使用|采用|面向|用于|实现|完成|建立|向|与|和|及|将|把|对|在|从|为|由|等|的)+/
const ASCII_ENTITY_RE =
  /(?<![A-Za-z0-9_-])([A-Z][A-Za-z0-9_-]{1,24}(?:系统|平台|中心|引擎|中台|网关|总线|库|服务)?)(?![A-Za-z0-9_-])/g
const CJK_ENTITY_RE =
  /([\u4e00-\u9fffA-Za-z0-9]{2,16}(?:系统|平台|中心|引擎|中台|网关|数据库|总线|门户|底座|应用|模块|服务))/g

const BULLET_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.*)$/
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/
const TABLE_SEP_RE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/
const FENCE_RE = /^\s*(```|~~~)/
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g

function makeSnippet(text: string, maxLen = 80): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

function normalizeForNgrams(text: string): string {
  const matches = text.replace(MD_LINK_RE, '$1').match(NORM_KEEP_RE)
  return matches ? matches.join('').toLowerCase() : ''
}

function charNgrams(normText: string, n: number): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i <= normText.length - n; i += 1) out.add(normText.slice(i, i + n))
  return out
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const g of a) if (b.has(g)) inter += 1
  return inter / (a.size + b.size - inter)
}

export function extractEntities(
  text: string,
  glossaryAliasToCanonical: ReadonlyMap<string, string>,
): Set<string> {
  const found = new Set<string>()
  for (const [term, canonical] of glossaryAliasToCanonical.entries()) {
    if (term && text.includes(term)) found.add(canonical)
  }
  for (const m of text.matchAll(ASCII_ENTITY_RE)) {
    const tok = m[1]
    if (tok && tok.length >= 2 && !GENERIC_UPPER_NOISE.has(tok.toUpperCase())) found.add(tok)
  }
  for (const m of text.matchAll(CJK_ENTITY_RE)) {
    const cleaned = (m[1] ?? '').replace(CJK_LEADING_NOISE_RE, '').trim()
    if (cleaned.length >= 3 && !GENERIC_CJK_ENTITY_NOISE.has(cleaned)) found.add(cleaned)
  }
  return found
}

function segmentMarkdownGroups(lines: readonly string[]): DocItem[][] {
  const groups: DocItem[][] = []
  let currentGroup: DocItem[] = []
  let currentKind: DocItem['kind'] | null = null
  let inFence = false

  const flushGroup = () => {
    if (currentGroup.length > 0) {
      groups.push(currentGroup)
      currentGroup = []
      currentKind = null
    }
  }

  let paraLines: string[] = []
  let paraStartLine: number | null = null
  const flushPara = () => {
    if (paraLines.length > 0 && paraStartLine !== null) {
      const text = paraLines.map((p) => p.trim()).filter(Boolean).join(' ')
      if (text) {
        if (currentKind !== 'paragraph') {
          flushGroup()
          currentKind = 'paragraph'
        }
        currentGroup.push({ kind: 'paragraph', line: paraStartLine, text })
      }
    }
    paraLines = []
    paraStartLine = null
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1
    const raw = lines[idx]!
    if (FENCE_RE.test(raw)) {
      flushPara()
      flushGroup()
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const stripped = raw.trim()
    if (!stripped) {
      flushPara()
      if (currentKind === 'bullet' || currentKind === 'table_row') flushGroup()
      continue
    }
    if (HEADING_RE.test(raw)) {
      flushPara()
      flushGroup()
      continue
    }
    if (TABLE_SEP_RE.test(raw)) {
      flushPara()
      if (currentKind === 'table_row' && currentGroup.length === 1) currentGroup = []
      continue
    }
    const tm = TABLE_ROW_RE.exec(raw)
    if (tm) {
      flushPara()
      if (lines[idx + 1] !== undefined && TABLE_SEP_RE.test(lines[idx + 1]!)) {
        flushGroup()
        currentKind = 'table_row'
        continue
      }
      if (currentKind !== 'table_row') {
        flushGroup()
        currentKind = 'table_row'
      }
      currentGroup.push({
        kind: 'table_row',
        line: lineNo,
        text: tm[1]!.split('|').map((c) => c.trim()).join(' | '),
      })
      continue
    }
    const bm = BULLET_RE.exec(raw)
    if (bm) {
      flushPara()
      if (currentKind !== 'bullet') {
        flushGroup()
        currentKind = 'bullet'
      }
      currentGroup.push({ kind: 'bullet', line: lineNo, text: bm[1]!.trim() })
      continue
    }
    if (
      currentKind === 'bullet' &&
      currentGroup.length > 0 &&
      (raw.startsWith('  ') || raw.startsWith('\t'))
    ) {
      currentGroup[currentGroup.length - 1]!.text += ` ${stripped}`
      continue
    }
    if (currentKind === 'bullet' || currentKind === 'table_row') flushGroup()
    if (paraStartLine === null) paraStartLine = lineNo
    paraLines.push(stripped)
  }

  flushPara()
  flushGroup()
  return groups
}

export function lintMarkdownText(params: {
  fileLabel: string
  content: string
  forbiddenTerms: readonly string[]
  glossaryAliasMap: ReadonlyMap<string, string>
  forbiddenVariants: ReadonlyArray<readonly [string, string]>
  ngramSize: number
  ngramThreshold: number
  entityOverlapMin: number
  checkPlaceholders: boolean
}): DocLintIssue[] {
  const issues: DocLintIssue[] = []
  const lines = params.content.replace(/\r\n/g, '\n').split('\n')

  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const line = lines[i]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (params.checkPlaceholders) {
      for (const m of line.matchAll(DEFAULT_PLACEHOLDER_RE)) {
        const token = m[0]
        issues.push({
          file: params.fileLabel,
          line: lineNo,
          rule: 'unresolved-placeholder',
          severity: 'error',
          matched: token,
          message: `Unresolved placeholder detected: '${token}'`,
          snippet: makeSnippet(line),
        })
      }
    }

    for (const phrase of params.forbiddenTerms) {
      if (phrase && line.includes(phrase)) {
        issues.push({
          file: params.fileLabel,
          line: lineNo,
          rule: 'forbidden-term',
          severity: 'error',
          matched: phrase,
          message: `Forbidden term detected: '${phrase}'`,
          snippet: makeSnippet(line),
        })
      }
    }

    for (const [variant, canonical] of params.forbiddenVariants) {
      if (variant && line.includes(variant)) {
        issues.push({
          file: params.fileLabel,
          line: lineNo,
          rule: 'glossary-forbidden-variant',
          severity: 'error',
          matched: variant,
          message: `Forbidden glossary variant '${variant}' (use canonical '${canonical}')`,
          snippet: makeSnippet(line),
        })
      }
    }
  }

  const groups = segmentMarkdownGroups(lines)
  const severeNgramThreshold = Math.max(params.ngramThreshold + 0.15, 0.6)
  const minNormChars = Math.max(params.ngramSize + 1, 12)

  for (const group of groups) {
    for (let i = 1; i < group.length; i += 1) {
      const prev = group[i - 1]!
      const curr = group[i]!

      const normPrev = normalizeForNgrams(prev.text)
      const normCurr = normalizeForNgrams(curr.text)
      if (normPrev.length >= minNormChars && normCurr.length >= minNormChars) {
        const sim = jaccardSimilarity(
          charNgrams(normPrev, params.ngramSize),
          charNgrams(normCurr, params.ngramSize),
        )
        if (sim >= params.ngramThreshold) {
          issues.push({
            file: params.fileLabel,
            line: curr.line,
            prevLine: prev.line,
            rule: 'adjacent-ngram-overlap',
            severity: sim >= severeNgramThreshold ? 'error' : 'warning',
            similarity: Number(sim.toFixed(3)),
            message: `Adjacent ${curr.kind}s (lines ${prev.line} & ${curr.line}) have high ${params.ngramSize}-gram Jaccard overlap (${sim.toFixed(2)} >= ${params.ngramThreshold.toFixed(2)})`,
            snippet: makeSnippet(curr.text),
          })
        }
      }

      const prevEnts = extractEntities(prev.text, params.glossaryAliasMap)
      const currEnts = extractEntities(curr.text, params.glossaryAliasMap)
      const shared = [...prevEnts].filter((e) => currEnts.has(e)).sort()
      if (shared.length >= params.entityOverlapMin) {
        issues.push({
          file: params.fileLabel,
          line: curr.line,
          prevLine: prev.line,
          rule: 'adjacent-entity-overlap',
          severity: 'error',
          sharedEntities: shared,
          message: `Adjacent ${curr.kind}s (lines ${prev.line} & ${curr.line}) repeat ${shared.length} entities/systems: ${shared.join(', ')}`,
          snippet: makeSnippet(curr.text),
        })
      }
    }
  }

  return issues
}
