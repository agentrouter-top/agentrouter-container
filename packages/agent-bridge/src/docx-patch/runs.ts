// Split-run XML coalescing and placeholder replacement engine for WordprocessingML (.docx).
// Safely replaces `{{key}}` placeholders or literal keys split across arbitrary `<w:r><w:t>` runs
// (including intervening `<w:proofErr>` / `<w:bookmarkStart>` nodes and inline `<w:sdt><w:sdtContent>`
// content controls) while preserving the first matched run's `<w:rPr>` formatting 100% intact.
import {
  firstChildElement,
  getElementText,
  setAttr,
  setElementText,
  walkElements,
  xmlLocalName,
  type XmlElement,
} from '../ooxml-zip-xml.ts'

export interface ReplacementPattern {
  search: string
  replacement: string
  reportKey: string
}

export interface RunReplaceSummary {
  total: number
  byKey: Record<string, number>
}

export interface RemainingPlaceholderHit {
  token: string
  part: string
  count: number
}

interface TextSegment {
  parentEl: XmlElement
  runEl: XmlElement
  textEl: XmlElement
  start: number
  end: number
  text: string
}

const IGNORABLE_BETWEEN_RUNS = new Set([
  'proofErr',
  'bookmarkStart',
  'bookmarkEnd',
  'commentRangeStart',
  'commentRangeEnd',
  'permStart',
  'permEnd',
])

const RUN_BREAK_ELEMENTS = new Set([
  'br',
  'cr',
  'tab',
  'drawing',
  'pict',
  'object',
  'sym',
  'footnoteReference',
  'endnoteReference',
])

const BLOCK_LEVEL_ELEMENTS = new Set(['p', 'tbl', 'tr', 'tc'])
const PLACEHOLDER_RE = /\{\{[^{}\r\n]{1,120}\}\}/g
const BOUNDARY_SENTINEL = '\uE000'

export function buildReplacementPatterns(
  replacements: Readonly<Record<string, string>>,
): ReplacementPattern[] {
  const seen = new Set<string>()
  const patterns: ReplacementPattern[] = []

  for (const [rawKey, value] of Object.entries(replacements)) {
    if (!rawKey) continue
    const repVal = String(value ?? '')
    if (rawKey.startsWith('{{') && rawKey.endsWith('}}')) {
      if (!seen.has(rawKey)) {
        seen.add(rawKey)
        patterns.push({ search: rawKey, replacement: repVal, reportKey: rawKey })
      }
    } else {
      const wrapped = `{{${rawKey}}}`
      if (!seen.has(wrapped)) {
        seen.add(wrapped)
        patterns.push({ search: wrapped, replacement: repVal, reportKey: rawKey })
      }
      if (!seen.has(rawKey)) {
        seen.add(rawKey)
        patterns.push({ search: rawKey, replacement: repVal, reportKey: rawKey })
      }
    }
  }

  // Longest search pattern first so `{{key}}` always takes precedence over bare `key`.
  patterns.sort((a, b) => b.search.length - a.search.length)
  return patterns
}

function runHasNonTextContent(runEl: XmlElement): boolean {
  for (const ch of runEl.children) {
    if (ch.kind !== 'element') continue
    const local = xmlLocalName(ch.name)
    if (local !== 'rPr' && local !== 't') return true
  }
  return false
}

function ensureXmlSpacePreserve(textEl: XmlElement, text: string): void {
  if (/^\s|\s$/.test(text)) {
    setAttr(textEl, 'xml:space', 'preserve')
  }
}

function sdtContentHasBlockElements(sdtContent: XmlElement): boolean {
  for (const ch of sdtContent.children) {
    if (ch.kind !== 'element') continue
    const local = xmlLocalName(ch.name)
    if (BLOCK_LEVEL_ELEMENTS.has(local)) return true
    if (local === 'sdt') {
      const nested = firstChildElement(ch, 'sdtContent')
      if (nested && sdtContentHasBlockElements(nested)) return true
    }
  }
  return false
}

function collectContainerSegments(containerEl: XmlElement): {
  logicalText: string
  segments: TextSegment[]
} {
  const segments: TextSegment[] = []
  let logicalText = ''

  const visitChildren = (parentEl: XmlElement): void => {
    for (const ch of parentEl.children) {
      if (ch.kind !== 'element') continue
      const local = xmlLocalName(ch.name)
      if (IGNORABLE_BETWEEN_RUNS.has(local)) continue

      if (local === 'r') {
        for (const rChild of ch.children) {
          if (rChild.kind !== 'element') continue
          const rLocal = xmlLocalName(rChild.name)
          if (rLocal === 't') {
            const text = getElementText(rChild)
            const start = logicalText.length
            logicalText += text
            segments.push({ parentEl, runEl: ch, textEl: rChild, start, end: logicalText.length, text })
          } else if (RUN_BREAK_ELEMENTS.has(rLocal)) {
            logicalText += BOUNDARY_SENTINEL
          }
        }
      } else if (local === 'sdt') {
        // Inline `<w:sdt><w:sdtContent><w:r>...</w:r></w:sdtContent></w:sdt>` inside `<w:p>` / `<w:hyperlink>` / `<w:ins>`
        const sdtContent = firstChildElement(ch, 'sdtContent')
        if (sdtContent && !sdtContentHasBlockElements(sdtContent)) {
          visitChildren(sdtContent)
        } else {
          logicalText += BOUNDARY_SENTINEL
        }
      } else if (local !== 'pPr' && local !== 'sdtPr' && local !== 'sdtEndPr') {
        // Non-run sibling (e.g. hyperlink / field) breaks direct run coalescing across it.
        logicalText += BOUNDARY_SENTINEL
      }
    }
  }

  visitChildren(containerEl)
  return { logicalText, segments }
}

interface MatchSpan {
  start: number
  end: number
  pattern: ReplacementPattern
}

function findNonOverlappingMatches(
  text: string,
  patterns: readonly ReplacementPattern[],
): MatchSpan[] {
  if (!text || patterns.length === 0) return []
  const matches: MatchSpan[] = []
  let pos = 0

  while (pos < text.length) {
    let best: MatchSpan | null = null
    for (const pat of patterns) {
      if (text.startsWith(pat.search, pos)) {
        best = { start: pos, end: pos + pat.search.length, pattern: pat }
        break // patterns are sorted longest-first
      }
    }
    if (best) {
      matches.push(best)
      pos = best.end
    } else {
      pos += 1
    }
  }
  return matches
}

function addToParentSet(map: Map<XmlElement, Set<XmlElement>>, parent: XmlElement, node: XmlElement): void {
  let set = map.get(parent)
  if (!set) {
    set = new Set<XmlElement>()
    map.set(parent, set)
  }
  set.add(node)
}

function applyPatternsToRunContainer(
  containerEl: XmlElement,
  patterns: readonly ReplacementPattern[],
  byKey: Record<string, number>,
): number {
  const { logicalText, segments } = collectContainerSegments(containerEl)
  if (segments.length === 0) return 0

  const matches = findNonOverlappingMatches(logicalText, patterns)
  if (matches.length === 0) return 0

  const runsToDropByParent = new Map<XmlElement, Set<XmlElement>>()
  const proofErrsToDropByParent = new Map<XmlElement, Set<XmlElement>>()

  // Apply right-to-left so earlier segment offsets stay exact.
  for (let mIdx = matches.length - 1; mIdx >= 0; mIdx -= 1) {
    const match = matches[mIdx]!
    const firstIdx = segments.findIndex((s) => s.start <= match.start && match.start < s.end)
    const lastIdx = segments.findIndex((s) => s.start < match.end && match.end <= s.end)
    if (firstIdx === -1 || lastIdx === -1) continue

    const firstSeg = segments[firstIdx]!
    const lastSeg = segments[lastIdx]!
    const prefix = firstSeg.text.slice(0, match.start - firstSeg.start)
    const suffix = lastSeg.text.slice(match.end - lastSeg.start)

    if (firstIdx === lastIdx) {
      firstSeg.text = `${prefix}${match.pattern.replacement}${suffix}`
      setElementText(firstSeg.textEl, firstSeg.text)
      ensureXmlSpacePreserve(firstSeg.textEl, firstSeg.text)
    } else {
      firstSeg.text = `${prefix}${match.pattern.replacement}`
      setElementText(firstSeg.textEl, firstSeg.text)
      ensureXmlSpacePreserve(firstSeg.textEl, firstSeg.text)

      for (let sIdx = firstIdx + 1; sIdx < lastIdx; sIdx += 1) {
        const midSeg = segments[sIdx]!
        midSeg.text = ''
        setElementText(midSeg.textEl, '')
        if (midSeg.runEl !== firstSeg.runEl && !runHasNonTextContent(midSeg.runEl)) {
          addToParentSet(runsToDropByParent, midSeg.parentEl, midSeg.runEl)
        }
      }

      lastSeg.text = suffix
      setElementText(lastSeg.textEl, lastSeg.text)
      if (lastSeg.text.length > 0) {
        ensureXmlSpacePreserve(lastSeg.textEl, lastSeg.text)
      } else if (lastSeg.runEl !== firstSeg.runEl && !runHasNonTextContent(lastSeg.runEl)) {
        addToParentSet(runsToDropByParent, lastSeg.parentEl, lastSeg.runEl)
      }

      if (firstSeg.parentEl === lastSeg.parentEl) {
        const firstChildPos = firstSeg.parentEl.children.indexOf(firstSeg.runEl)
        const lastChildPos = firstSeg.parentEl.children.indexOf(lastSeg.runEl)
        if (firstChildPos !== -1 && lastChildPos > firstChildPos) {
          for (let c = firstChildPos + 1; c < lastChildPos; c += 1) {
            const node = firstSeg.parentEl.children[c]
            if (node?.kind === 'element' && xmlLocalName(node.name) === 'proofErr') {
              addToParentSet(proofErrsToDropByParent, firstSeg.parentEl, node)
            }
          }
        }
      }
    }

    byKey[match.pattern.reportKey] = (byKey[match.pattern.reportKey] ?? 0) + 1
  }

  const affectedParents = new Set<XmlElement>([
    ...runsToDropByParent.keys(),
    ...proofErrsToDropByParent.keys(),
  ])
  for (const parentEl of affectedParents) {
    const runsToDrop = runsToDropByParent.get(parentEl)
    const proofErrsToDrop = proofErrsToDropByParent.get(parentEl)
    parentEl.children = parentEl.children.filter((ch) => {
      if (ch.kind !== 'element') return true
      if (proofErrsToDrop?.has(ch)) return false
      if (runsToDrop?.has(ch)) {
        // Only drop a run if all of its `<w:t>` children are now empty.
        const allEmpty = ch.children.every(
          (rc) => rc.kind !== 'element' || xmlLocalName(rc.name) !== 't' || getElementText(rc) === '',
        )
        return !allEmpty
      }
      return true
    })
  }

  return matches.length
}

export function replacePlaceholdersInXmlRoot(
  root: XmlElement,
  replacements: Readonly<Record<string, string>>,
): RunReplaceSummary {
  const patterns = buildReplacementPatterns(replacements)
  const byKey: Record<string, number> = {}
  if (patterns.length === 0) return { total: 0, byKey }

  let total = 0
  walkElements(root, (el) => {
    const local = xmlLocalName(el.name)
    if (local === 'p' || local === 'hyperlink' || local === 'ins') {
      total += applyPatternsToRunContainer(el, patterns, byKey)
    }
  })

  return { total, byKey }
}

export function scanRemainingPlaceholdersInXmlRoot(
  root: XmlElement,
  partName: string,
): RemainingPlaceholderHit[] {
  const counts = new Map<string, number>()

  walkElements(root, (el) => {
    const local = xmlLocalName(el.name)
    if (local !== 'p' && local !== 'hyperlink' && local !== 'ins') return
    const { logicalText } = collectContainerSegments(el)
    if (!logicalText.includes('{{')) return
    PLACEHOLDER_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = PLACEHOLDER_RE.exec(logicalText)) !== null) {
      const token = m[0]!
      counts.set(token, (counts.get(token) ?? 0) + 1)
    }
  })

  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([token, count]) => ({ token, part: partName, count }))
}
