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
  /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|\[待补充\]|【待补充】|\[TBD\])/g
export const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g
export const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
export const NUMERIC_ASSERTION_RE =
  /([\u4e00-\u9fffA-Za-z][A-Za-z0-9_\-\u4e00-\u9fff]{1,24})\s*[:：=为是]\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|元|%|个|台|套|项|天|小时|ms|s|GB|TB|MB|Mbps|Gbps|年|月|人)?)/g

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

export function normalizeNumericValue(raw: string): string {
  return raw.replace(/,/g, '').replace(/\s+/g, '').trim()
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
