// Public-safe PR `Release-Notes:` markdown parser & sanitizer for XuZhang V5 `/changelog`.
//
// Security invariants:
//   - NEVER allow private customer/tenant/internal entity IDs (`gst_`, `prj_`, `fbk_`, `sig_`,
//     `thr_`, `tmg_`, `cust_`, `usr_`, `fil_`, `ann_`, `crd_`, `org_`, `wal_`, `hld_`, `ord_`)
//     into public release titles, summaries, or anchor IDs.
//   - NEVER allow secrets, API keys, JWTs, emails, phone numbers, CN national IDs, host paths,
//     or prompt-spoof tags into public `/changelog` entries.
//   - Supports `- [feature|improvement|fix] (#anchor-id) Title — Summary` inside a
//     `Release-Notes:` markdown block (with graceful handling of minor editorial variations).
import { sanitizeFeedbackText } from './domains/feedback/feedback-sanitizer.ts'
import { HttpError } from './errors.ts'

export const RELEASE_ITEM_CATEGORIES = ['feature', 'improvement', 'fix'] as const
export type ReleaseItemCategory = (typeof RELEASE_ITEM_CATEGORIES)[number]

export interface ReleaseItem {
  anchorId: string
  category: ReleaseItemCategory
  title: string
  summary: string
}

export interface SanitizePublicTextOptions {
  maxChars?: number
  preserveNewlines?: boolean
  strict?: boolean
  fieldName?: string
}

export interface SanitizePublicTextResult {
  text: string
  redactions: string[]
  scrubbed: boolean
  truncated: boolean
}

export interface RejectedReleaseItem {
  lineNumber?: number
  raw: string
  reason: string
}

export interface ParseReleaseNotesOptions {
  prNumber?: number | null
  strict?: boolean
}

export interface ParseReleaseNotesResult {
  items: ReleaseItem[]
  foundSection: boolean
  scrubApplied: boolean
  redactions: string[]
  rejectedItems: RejectedReleaseItem[]
  warnings: string[]
}

const PRIVATE_ID_PREFIXES = [
  'gst',
  'prj',
  'fbk',
  'sig',
  'thr',
  'tmg',
  'cust',
  'usr',
  'fil',
  'ann',
  'crd',
  'org',
  'wal',
  'hld',
  'ord',
] as const

const PRIVATE_ID_TOKEN_RE = new RegExp(
  `\\b(${PRIVATE_ID_PREFIXES.join('|')})_[A-Za-z0-9][A-Za-z0-9_-]{1,}\\b`,
  'gi',
)

// Also catch private IDs embedded inside an anchor slug such as `rel-fbk_123` or `gst_abc`
const PRIVATE_ANCHOR_RE = new RegExp(
  `(?:^|[-_])(${PRIVATE_ID_PREFIXES.join('|')})_[A-Za-z0-9]`,
  'i',
)

const ANCHOR_VALID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/

const RELEASE_NOTES_HEADER_RE =
  /^\s*(?:#{1,6}\s*|\*{2}\s*|__\s*)?release[\s_-]?notes\s*:?\s*(?:\*{2}|__)?\s*:?\s*$/i

const SECTION_BREAK_RE =
  /^\s*(?:#{1,6}\s+\S|(?:---+|___+|\*\*\*+)\s*$|[A-Za-z][A-Za-z0-9 _-]{1,32}:\s*$)/

const BULLET_LINE_RE =
  /^\s*[-*]\s*\[\s*([A-Za-z_-]+)\s*\]\s*(?:\(\s*#?([^\s)]+)\s*\)\s*)?(.+?)\s*$/

const CATEGORY_ALIASES: Readonly<Record<string, ReleaseItemCategory>> = {
  feature: 'feature',
  feat: 'feature',
  improvement: 'improvement',
  improve: 'improvement',
  perf: 'improvement',
  enhancement: 'improvement',
  fix: 'fix',
  bugfix: 'fix',
  hotfix: 'fix',
}

export function findPrivateIdPrefixes(raw: string): string[] {
  if (!raw) return []
  const found = new Set<string>()
  PRIVATE_ID_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PRIVATE_ID_TOKEN_RE.exec(raw)) !== null) {
    if (match[1]) found.add(`private_id:${match[1].toLowerCase()}_`)
  }
  return [...found]
}

export function isPrivateAnchorId(rawAnchor: string): boolean {
  const clean = rawAnchor.trim().replace(/^#/, '')
  if (!clean) return false
  PRIVATE_ID_TOKEN_RE.lastIndex = 0
  if (PRIVATE_ID_TOKEN_RE.test(clean)) return true
  return PRIVATE_ANCHOR_RE.test(clean)
}

function normalizeAnchorSlug(raw: string): string {
  return raw
    .trim()
    .replace(/^#/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function tidyStrippedCopy(input: string, preserveNewlines: boolean): string {
  let out = input
  // Remove empty parentheses/brackets left behind after stripping private IDs
  out = out
    .replace(/\(\s*[/,·•、|;:-]*\s*\)/g, ' ')
    .replace(/\[\s*[/,·•、|;:-]*\s*\]/g, ' ')
    .replace(/（\s*[/,·•、|;:-]*\s*）/g, ' ')
    .replace(/【\s*[/,·•、|;:-]*\s*】/g, ' ')
    .replace(/\s+([,.;:!?，。；：！？、])/g, '$1')
  if (preserveNewlines) {
    out = out
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  } else {
    out = out.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  }
  return out
}

/**
 * Sanitizes public `/changelog` text: strips private platform IDs (`gst_`, `prj_`, `fbk_`,
 * `sig_`, `thr_`, etc.) cleanly and applies full secret/PII/path/prompt-injection scrubbing.
 * When `strict: true`, throws `HttpError(400, 'unsafe_public_release_copy')` if any private ID
 * or PII/secret is detected.
 */
export function sanitizePublicReleaseText(
  raw: string | null | undefined,
  options: SanitizePublicTextOptions = {},
): SanitizePublicTextResult {
  if (!raw) {
    return { text: '', redactions: [], scrubbed: false, truncated: false }
  }

  const maxChars = Math.max(16, Math.floor(options.maxChars ?? 600))
  const preserveNewlines = options.preserveNewlines ?? false
  const redactionSet = new Set<string>()
  let working = String(raw)

  const privatePrefixes = findPrivateIdPrefixes(working)
  if (privatePrefixes.length > 0) {
    for (const tag of privatePrefixes) redactionSet.add(tag)
    PRIVATE_ID_TOKEN_RE.lastIndex = 0
    working = working.replace(PRIVATE_ID_TOKEN_RE, ' ')
  }

  const feedbackRes = sanitizeFeedbackText(working, {
    maxChars,
    preserveNewlines,
  })
  for (const r of feedbackRes.redactions) {
    redactionSet.add(r)
  }

  // Tidy dangling wrappers/spaces after private ID stripping
  const finalText = tidyStrippedCopy(feedbackRes.text, preserveNewlines)
  const redactions = [...redactionSet]
  const sensitiveRedactions = redactions.filter((r) => r !== 'truncated')

  if (options.strict && sensitiveRedactions.length > 0) {
    const label = options.fieldName ? ` in ${options.fieldName}` : ''
    throw new HttpError(
      400,
      'unsafe_public_release_copy',
      `Public release copy${label} contains forbidden private IDs or PII/secrets (${sensitiveRedactions.join(', ')})`,
      { redactions: sensitiveRedactions },
    )
  }

  return {
    text: finalText,
    redactions,
    scrubbed: redactions.length > 0,
    truncated: feedbackRes.truncated,
  }
}

function splitTitleAndSummary(rest: string): { title: string; summary: string } {
  // Prefer em-dash / en-dash / explicit spaced double-hyphen or hyphen separators
  const dashPatterns: readonly RegExp[] = [
    /\s+—\s+/,
    /\s*—\s*/,
    /\s+–\s+/,
    /\s+--\s+/,
    /\s+-\s+/,
  ]
  for (const re of dashPatterns) {
    const match = re.exec(rest)
    if (match && match.index > 0) {
      return {
        title: rest.slice(0, match.index).trim(),
        summary: rest.slice(match.index + match[0].length).trim(),
      }
    }
  }
  return { title: rest.trim(), summary: '' }
}

function extractReleaseNotesLines(prBody: string): {
  lines: Array<{ lineNumber: number; text: string }>
  foundSection: boolean
} {
  const allLines = prBody.replace(/\r\n?/g, '\n').split('\n')
  const headerIdx = allLines.findIndex((line) => RELEASE_NOTES_HEADER_RE.test(line))

  if (headerIdx >= 0) {
    const sectionLines: Array<{ lineNumber: number; text: string }> = []
    for (let i = headerIdx + 1; i < allLines.length; i += 1) {
      const line = allLines[i]!
      if (SECTION_BREAK_RE.test(line) && !BULLET_LINE_RE.test(line)) {
        break
      }
      sectionLines.push({ lineNumber: i + 1, text: line })
    }
    return { lines: sectionLines, foundSection: true }
  }

  // Fallback: if caller passed raw bullet lines without a header, collect only explicit bullet items
  const directLines: Array<{ lineNumber: number; text: string }> = []
  for (let i = 0; i < allLines.length; i += 1) {
    const line = allLines[i]!
    if (BULLET_LINE_RE.test(line)) {
      directLines.push({ lineNumber: i + 1, text: line })
    }
  }
  return { lines: directLines, foundSection: false }
}

function deduplicateAnchor(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let suffix = 2
  while (used.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  const unique = `${base}-${suffix}`
  used.add(unique)
  return unique
}

export function parseReleaseNotes(
  prBody: string,
  options: ParseReleaseNotesOptions = {},
): ParseReleaseNotesResult {
  const rawBody = typeof prBody === 'string' ? prBody : ''
  const { lines, foundSection } = extractReleaseNotesLines(rawBody)

  const items: ReleaseItem[] = []
  const redactionSet = new Set<string>()
  const rejectedItems: RejectedReleaseItem[] = []
  const warnings: string[] = []
  const usedAnchors = new Set<string>()

  if (!foundSection && lines.length === 0) {
    warnings.push('No Release-Notes: section or structured release-note bullets found')
  }

  for (const { lineNumber, text } of lines) {
    const trimmed = text.trim()
    if (!trimmed) continue

    const match = BULLET_LINE_RE.exec(trimmed)
    if (!match) {
      if (trimmed.startsWith('-') || trimmed.startsWith('*')) {
        rejectedItems.push({
          lineNumber,
          raw: trimmed.slice(0, 120),
          reason: 'unrecognized_bullet_format',
        })
      }
      continue
    }

    const rawCategory = (match[1] ?? '').toLowerCase()
    const category = CATEGORY_ALIASES[rawCategory]
    if (!category) {
      rejectedItems.push({
        lineNumber,
        raw: trimmed.slice(0, 120),
        reason: `unsupported_category:${rawCategory}`,
      })
      continue
    }

    const rawAnchor = match[2]?.trim()
    let anchorId: string
    if (rawAnchor) {
      if (isPrivateAnchorId(rawAnchor)) {
        const prefixes = findPrivateIdPrefixes(rawAnchor)
        for (const p of prefixes) redactionSet.add(p)
        redactionSet.add('private_id_anchor')
        if (options.strict) {
          throw new HttpError(
            400,
            'private_id_in_anchor',
            `Release note anchor "#${rawAnchor}" contains a forbidden private ID prefix`,
          )
        }
        rejectedItems.push({
          lineNumber,
          raw: trimmed.slice(0, 120),
          reason: 'private_id_in_anchor',
        })
        continue
      }
      const slug = normalizeAnchorSlug(rawAnchor)
      if (!slug || !ANCHOR_VALID_RE.test(slug)) {
        rejectedItems.push({
          lineNumber,
          raw: trimmed.slice(0, 120),
          reason: 'invalid_anchor_id',
        })
        continue
      }
      anchorId = deduplicateAnchor(slug, usedAnchors)
    } else {
      const prefix =
        typeof options.prNumber === 'number' && Number.isInteger(options.prNumber) && options.prNumber > 0
          ? `rel-${options.prNumber}`
          : 'rel'
      anchorId = deduplicateAnchor(`${prefix}-item-${items.length + 1}`, usedAnchors)
    }

    const { title: rawTitle, summary: rawSummary } = splitTitleAndSummary(match[3] ?? '')
    const titleRes = sanitizePublicReleaseText(rawTitle, {
      maxChars: 200,
      strict: options.strict,
      fieldName: `item[${anchorId}].title`,
    })
    const summaryRes = sanitizePublicReleaseText(rawSummary, {
      maxChars: 800,
      strict: options.strict,
      fieldName: `item[${anchorId}].summary`,
    })

    for (const r of titleRes.redactions) redactionSet.add(r)
    for (const r of summaryRes.redactions) redactionSet.add(r)

    if (!titleRes.text) {
      rejectedItems.push({
        lineNumber,
        raw: trimmed.slice(0, 120),
        reason: 'empty_title_after_redaction',
      })
      continue
    }

    items.push({
      anchorId,
      category,
      title: titleRes.text,
      summary: summaryRes.text,
    })
  }

  const redactions = [...redactionSet]
  return {
    items,
    foundSection,
    scrubApplied: redactions.length > 0 || rejectedItems.some((r) => r.reason === 'private_id_in_anchor'),
    redactions,
    rejectedItems,
    warnings,
  }
}

export function sanitizeReleaseItems(
  rawItems: ReadonlyArray<{
    anchorId: string
    category: ReleaseItemCategory
    title: string
    summary?: string
  }>,
  options: { strict?: boolean } = {},
): { items: ReleaseItem[]; scrubApplied: boolean; redactions: string[] } {
  const usedAnchors = new Set<string>()
  const redactionSet = new Set<string>()
  const items: ReleaseItem[] = []

  for (const raw of rawItems) {
    if (isPrivateAnchorId(raw.anchorId)) {
      throw new HttpError(
        400,
        'private_id_in_anchor',
        `Release item anchorId "${raw.anchorId}" contains a forbidden private ID prefix`,
      )
    }
    const slug = normalizeAnchorSlug(raw.anchorId)
    if (!slug || !ANCHOR_VALID_RE.test(slug)) {
      throw new HttpError(
        400,
        'invalid_anchor_id',
        `Invalid release item anchorId "${raw.anchorId}" (expected lowercase alphanumeric slug)`,
      )
    }
    const anchorId = deduplicateAnchor(slug, usedAnchors)
    const titleRes = sanitizePublicReleaseText(raw.title, {
      maxChars: 200,
      strict: options.strict,
      fieldName: `items[${anchorId}].title`,
    })
    const summaryRes = sanitizePublicReleaseText(raw.summary ?? '', {
      maxChars: 800,
      strict: options.strict,
      fieldName: `items[${anchorId}].summary`,
    })
    for (const r of titleRes.redactions) redactionSet.add(r)
    for (const r of summaryRes.redactions) redactionSet.add(r)

    if (!titleRes.text) {
      throw new HttpError(
        400,
        'empty_release_item_title',
        `Release item "${anchorId}" title is empty after public-safety redaction`,
      )
    }

    items.push({
      anchorId,
      category: raw.category,
      title: titleRes.text,
      summary: summaryRes.text,
    })
  }

  const redactions = [...redactionSet]
  return {
    items,
    scrubApplied: redactions.length > 0,
    redactions,
  }
}
