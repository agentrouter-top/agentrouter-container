// Pure text normalization, legacy `.doc-ci.json` rule synthesis, and Markdown Audience Persona
// card parsing helpers for the Shared Document CI Core (`@agentrouter-top/container-protocol`).
// ZERO Node-FS / Node-only dependencies.
import type {
  AudiencePersonaCard,
  DocCiDocument,
  DocCiFileConfig,
  DocCiFinding,
  DocCiLocale,
  DocCiRuleConfig,
} from './types.ts'

export const FENCE_RE = /^\s*(```|~~~)/
export const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
export const DEFAULT_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|\[(?:TBD|TODO|FIXME)\]|【(?:TBD|TODO|FIXME)】|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|\[(?:待(?:替换|确认|补充|完善|核实|填写?|定|提供|明确|更新|核定|录入)|请(?:填写?|补充|替换|确认)|此处(?:填写?|补充))[^\]\r\n]{0,80}\](?!\()|【(?:待(?:替换|确认|补充|完善|核实|填写?|定|提供|明确|更新|核定|录入)|请(?:填写?|补充|替换|确认)|此处(?:填写?|补充))[^】\r\n]{0,80}】|(?<![A-Za-z0-9_])(?:[Xx]{4}年[Xx]{1,2}月(?:[Xx]{1,2}[日号])?|[Xx]{4}-[Xx]{2}-[Xx]{2})|(?<![A-Za-z0-9_])[Xx]{2,4}\s*(?:万元|亿元|人民币元|元|%|个?工作日|自然日|个月|年|月|日|号|天|小时|分钟|人|名|台|套|个|项|家|座|辆|条|次|份|页|(?:GB|TB|MB|Mbps|Gbps)(?![A-Za-z0-9_])|公司|集团|单位|部门|省|市|区|县|银行|医院|学校|园区|项目|系统|平台))/g
export const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g
export const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
export const NUMERIC_ASSERTION_RE =
  /([\u4e00-\u9fffA-Za-z][A-Za-z0-9_\-\u4e00-\u9fff]{1,24})(?:\s*[（(]([^）)\r\n]{1,20})[）)])?\s*[:：=为是]\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|人民币元|元|%|个?工作日|自然日|个月|个|台|套|项|天|小时|ms|s|GB|TB|MB|Mbps|Gbps|年|月|人)?)/g

export interface NormalizedDocCiDocument {
  label: string
  fileId: string | null | undefined
  content: string
  lines: string[]
}

export interface DocCiRuleContext {
  locale: DocCiLocale
  includeSuggestions: boolean
}

export interface ParsedNumericQuantity {
  dimension: 'currency_cny' | 'ratio' | 'unit' | 'bare'
  value: number
  unit?: string
}

export function normalizeDocCiDocument(doc: DocCiDocument): NormalizedDocCiDocument {
  return {
    label: doc.label,
    fileId: doc.fileId,
    content: doc.content,
    lines: doc.lines ?? doc.content.replace(/\r\n/g, '\n').split('\n'),
  }
}

export function pushDocCiFinding(
  findings: DocCiFinding[],
  ctx: DocCiRuleContext,
  finding: Omit<DocCiFinding, 'fileId' | 'suggestion'> & {
    fileId?: string | null
    suggestion?: string
  },
): void {
  const { fileId, suggestion, ...rest } = finding
  const entry: DocCiFinding = {
    ...rest,
    ...(fileId !== undefined ? { fileId } : {}),
    ...(ctx.includeSuggestions && suggestion ? { suggestion } : {}),
  }
  findings.push(entry)
}

export function makeSnippet(text: string, maxLen = 96): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

export function normalizeBlockText(text: string): string {
  const matches = text.replace(MD_LINK_RE, '$1').match(NORM_KEEP_RE)
  return matches ? matches.join('').toLowerCase() : ''
}

export function stripPlaceholderTokens(text: string): string {
  return text.replace(DEFAULT_PLACEHOLDER_RE, ' ')
}

/** Strip Markdown inline formatting (**bold**, __bold__, `code`, *italic*, links) while preserving snake_case `_`. */
export function stripMarkdownInlineForScan(text: string): string {
  return text
    .replace(MD_LINK_RE, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/\*([^*\r\n]+)\*/g, '$1')
}

export function extractUnitHintFromLabel(label: string): string | null {
  const paren = label.match(
    /[（(]\s*(?:单位\s*[:：]\s*)?(亿元|万元|人民币元|元|%|个?工作日|自然日|天|小时|个月|年|月|人|台|套|项|GB|TB|MB|Mbps|Gbps)\s*[）)]/i,
  )
  if (paren?.[1]) return paren[1] === '人民币元' ? '元' : paren[1]
  const colon = label.match(/单位\s*[:：]\s*(亿元|万元|人民币元|元|%)/i)
  if (colon?.[1]) return colon[1] === '人民币元' ? '元' : colon[1]
  return null
}

export function charNgrams(norm: string, n: number): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i <= norm.length - n; i += 1) {
    out.add(norm.slice(i, i + n))
  }
  return out
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter += 1
  return inter / (a.size + b.size - inter)
}

function compactNumericRaw(raw: string): string {
  return raw
    .replace(/￥/g, '¥')
    .replace(/,/g, '')
    .replace(/\s+/g, '')
    .replace(/人民币元/g, '元')
    .trim()
}

export function parseNormalizedQuantity(raw: string): ParsedNumericQuantity | null {
  const compact = compactNumericRaw(raw)
  if (!compact) return null

  const cnySuffix = compact.match(/^(?:(?:rmb|cny|¥))?(-?\d+(?:\.\d+)?)(亿元|万元|元)$/i)
  if (cnySuffix) {
    const num = Number(cnySuffix[1])
    if (!Number.isFinite(num)) return null
    const unit = cnySuffix[2]!
    const mult = unit === '亿元' ? 1e8 : unit === '万元' ? 1e4 : 1
    return { dimension: 'currency_cny', value: num * mult }
  }

  const cnyPrefix = compact.match(/^(?:rmb|cny|¥)(-?\d+(?:\.\d+)?)(亿|万)?$/i)
  if (cnyPrefix) {
    const num = Number(cnyPrefix[1])
    if (!Number.isFinite(num)) return null
    const mult = cnyPrefix[2] === '亿' ? 1e8 : cnyPrefix[2] === '万' ? 1e4 : 1
    return { dimension: 'currency_cny', value: num * mult }
  }

  const pct = compact.match(/^(-?\d+(?:\.\d+)?)%$/)
  if (pct) {
    const num = Number(pct[1])
    if (!Number.isFinite(num)) return null
    return { dimension: 'ratio', value: num * 0.01 }
  }

  const bare = compact.match(/^(-?\d+(?:\.\d+)?)$/)
  if (bare) {
    const num = Number(bare[1])
    if (!Number.isFinite(num)) return null
    return { dimension: 'bare', value: num }
  }

  const withUnit = compact.match(/^(-?\d+(?:\.\d+)?)([^\d.,\-/:]+)$/)
  if (withUnit) {
    const num = Number(withUnit[1])
    if (!Number.isFinite(num)) return null
    return { dimension: 'unit', value: num, unit: withUnit[2]!.toLowerCase() }
  }

  return null
}

function numbersNearlyEqual(a: number, b: number): boolean {
  const scale = Math.max(1, Math.abs(a), Math.abs(b))
  return Math.abs(a - b) <= 1e-11 * scale
}

export function normalizeNumericValue(raw: string): string {
  const q = parseNormalizedQuantity(raw)
  if (!q) return compactNumericRaw(raw).toLowerCase()
  const canonNum = Number(q.value.toPrecision(12))
  if (q.dimension === 'currency_cny') return `cny:${canonNum}`
  if (q.dimension === 'ratio') return `ratio:${canonNum}`
  if (q.dimension === 'unit') return `${canonNum}${q.unit ?? ''}`
  return `${canonNum}`
}

/** Compare two metric/numeric strings with Chinese currency (亿元/万元/元) & percent (% <-> decimal) normalization. */
export function numericValuesEqual(a: string, b: string): boolean {
  const compactA = compactNumericRaw(a).toLowerCase()
  const compactB = compactNumericRaw(b).toLowerCase()
  if (compactA === compactB) return true

  const qa = parseNormalizedQuantity(a)
  const qb = parseNormalizedQuantity(b)
  if (!qa || !qb) return false

  if (qa.dimension === qb.dimension) {
    if (qa.dimension === 'unit' && qa.unit !== qb.unit) return false
    return numbersNearlyEqual(qa.value, qb.value)
  }
  if (
    (qa.dimension === 'ratio' && qb.dimension === 'bare') ||
    (qa.dimension === 'bare' && qb.dimension === 'ratio')
  ) {
    return numbersNearlyEqual(qa.value, qb.value)
  }
  return false
}

export function synthesizeLegacyDocCiRules(cfg: DocCiFileConfig): DocCiRuleConfig[] {
  const rules: DocCiRuleConfig[] = []
  const hasLegacyTerminology =
    Boolean(cfg.forbiddenTerms?.length) || Boolean(cfg.glossary?.length)
  if (hasLegacyTerminology) {
    const terms = (cfg.glossary ?? []).map((item) =>
      typeof item === 'string'
        ? { canonical: item }
        : {
            canonical: item.canonical,
            aliases: item.aliases,
            forbiddenVariants: item.forbiddenVariants ?? item.forbidden_variants,
          },
    )
    rules.push({
      id: 'legacy-terminology',
      type: 'terminology_consistency',
      severity: 'error',
      enabled: true,
      options: {
        terms,
        forbiddenTerms: cfg.forbiddenTerms ?? [],
        allowedTerms: cfg.allowedTerms ?? [],
      },
    })
  }
  if (cfg.maxAdjacentOverlap !== undefined) {
    rules.push({
      id: 'legacy-duplicate-blocks',
      type: 'no_duplicate_blocks',
      severity: 'warn',
      enabled: true,
      options: {
        similarityThreshold: cfg.maxAdjacentOverlap,
      },
    })
  }
  return rules
}

export function parseMarkdownAudiencePersonaCard(md: string): Partial<AudiencePersonaCard> {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const readSectionBullets = (headingPattern: RegExp): string[] => {
    const items: string[] = []
    let active = false
    for (const line of lines) {
      const hm = HEADING_RE.exec(line)
      if (hm) {
        active = headingPattern.test(hm[2] ?? '')
        continue
      }
      if (!active) continue
      const bm = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
      if (bm?.[1]?.trim()) items.push(bm[1].trim())
    }
    return items
  }
  const readKeyValue = (keyPattern: RegExp): string | undefined => {
    for (const line of lines) {
      const m = line.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?([^:*：]+)(?:\*\*)?\s*[:：]\s*(.+)$/)
      if (m && keyPattern.test(m[1]!.trim()) && m[2]!.trim()) {
        return m[2]!.trim()
      }
    }
    return undefined
  }
  const splitTerms = (raw: string | undefined): string[] =>
    raw
      ? raw
          .split(/[,，、;；]/)
          .map((s) => s.replace(/[`"'“”]/g, '').trim())
          .filter(Boolean)
      : []

  const targetAudience =
    readKeyValue(/^(?:目标群体|目标读者|受众|Target Audience|Audience)$/i) ??
    readSectionBullets(/目标群体|目标读者|受众|Target Audience/i).join('；')
  const evaluators = [
    ...splitTerms(readKeyValue(/^(?:评审人|审批人|决策者|Evaluators|Approvers)$/i)),
    ...readSectionBullets(/(?:评审(?!标准)|审批|决策者|Evaluators|Approvers)/i),
  ]
  const decisionCriteria = readSectionBullets(/评审标准|决策标准|关注点|Decision Criteria/i)
  const redLines = readSectionBullets(/红线|禁忌|底线|Red Lines/i)
  const forbiddenTerms = [
    ...splitTerms(readKeyValue(/^(?:禁用词|避免词汇|Forbidden Terms)$/i)),
    ...readSectionBullets(/禁用词|避免词汇|Forbidden Terms/i),
  ]
  const requiredFocusKeywords = splitTerms(
    readKeyValue(/^(?:核心关键词|必答关键词|Required Keywords|Focus Keywords)$/i),
  )
  const tone = readKeyValue(/^(?:语气|风格|表达偏好|Tone)$/i)

  return {
    ...(targetAudience ? { targetAudience } : {}),
    ...(evaluators.length > 0 ? { evaluators: [...new Set(evaluators)] } : {}),
    ...(decisionCriteria.length > 0 ? { decisionCriteria } : {}),
    ...(redLines.length > 0 ? { redLines } : {}),
    ...(forbiddenTerms.length > 0 ? { forbiddenTerms: [...new Set(forbiddenTerms)] } : {}),
    ...(requiredFocusKeywords.length > 0 ? { requiredFocusKeywords } : {}),
    ...(tone ? { tone } : {}),
  }
}
