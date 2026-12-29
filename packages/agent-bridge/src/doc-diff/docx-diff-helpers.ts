// Styles.xml heading resolution, LCS key-based table row alignment, and section reorder detection
// for pure-Node Word (.docx) cross-version diffing.
import {
  childElements,
  firstChildElement,
  getAttr,
  parseXmlDocument,
  type XmlElement,
} from '../ooxml-zip-xml.ts'

interface RawStyleInfo {
  name: string
  basedOn: string
  outlineLvl: number | null
}

function parseHeadingLevelFromLabel(label: string): number | null {
  const trimmed = label.trim()
  if (!trimmed || /^toc\b/i.test(trimmed)) return null
  const m = trimmed.match(/^(?:Heading|标题|Title)\s*([1-6])$/i) ?? trimmed.match(/^([1-6])$/)
  if (m?.[1]) return Number(m[1])
  if (/^title$/i.test(trimmed)) return 1
  return null
}

/**
 * Parses `word/styles.xml` and resolves paragraph styleIds (including custom Word/WPS IDs like `a3`)
 * to heading levels 1..6 via direct `outlineLvl`, style `name`, or `basedOn` inheritance.
 */
export function parseDocxStyleHeadingLevels(stylesXml: string | undefined): Map<string, number> {
  const result = new Map<string, number>()
  if (!stylesXml) return result

  const root = parseXmlDocument(stylesXml)
  const rawStyles = new Map<string, RawStyleInfo>()

  for (const styleEl of childElements(root, 'style')) {
    const type = (getAttr(styleEl, 'type') ?? 'paragraph').toLowerCase()
    if (type !== 'paragraph') continue
    const styleId = getAttr(styleEl, 'styleId') ?? ''
    if (!styleId) continue

    const nameEl = firstChildElement(styleEl, 'name')
    const basedOnEl = firstChildElement(styleEl, 'basedOn')
    const pPr = firstChildElement(styleEl, 'pPr')
    const outlineEl = pPr ? firstChildElement(pPr, 'outlineLvl') : undefined
    const lvlRaw = outlineEl ? getAttr(outlineEl, 'val') : undefined
    const outlineLvl = lvlRaw !== undefined && /^[0-5]$/.test(lvlRaw) ? Number(lvlRaw) + 1 : null

    rawStyles.set(styleId, {
      name: nameEl ? (getAttr(nameEl, 'val') ?? '') : '',
      basedOn: basedOnEl ? (getAttr(basedOnEl, 'val') ?? '') : '',
      outlineLvl,
    })
  }

  const resolveStyle = (styleId: string, visited = new Set<string>()): number | null => {
    if (!styleId || visited.has(styleId)) return null
    visited.add(styleId)
    const info = rawStyles.get(styleId)
    if (!info) return parseHeadingLevelFromLabel(styleId)
    if (info.outlineLvl !== null) return info.outlineLvl
    const byName = parseHeadingLevelFromLabel(info.name)
    if (byName !== null) return byName
    const byId = parseHeadingLevelFromLabel(styleId)
    if (byId !== null) return byId
    if (info.basedOn) return resolveStyle(info.basedOn, visited)
    return null
  }

  for (const styleId of rawStyles.keys()) {
    const lvl = resolveStyle(styleId)
    if (lvl !== null) result.set(styleId, lvl)
  }
  return result
}

export function detectDocxHeadingLevel(
  pEl: XmlElement,
  styleHeadingLevels: ReadonlyMap<string, number>,
): number | null {
  const pPr = firstChildElement(pEl, 'pPr')
  if (!pPr) return null

  const outlineLvl = firstChildElement(pPr, 'outlineLvl')
  const lvlVal = outlineLvl ? getAttr(outlineLvl, 'val') : undefined
  if (lvlVal !== undefined && /^[0-5]$/.test(lvlVal)) {
    return Number(lvlVal) + 1
  }

  const pStyle = firstChildElement(pPr, 'pStyle')
  const val = pStyle ? (getAttr(pStyle, 'val') ?? '') : ''
  if (!val) return null

  const fromStyles = styleHeadingLevels.get(val)
  if (fromStyles !== undefined) return fromStyles
  return parseHeadingLevelFromLabel(val)
}

export interface AlignedTableRowPair {
  beforeRow: string[] | null
  afterRow: string[] | null
  displayRowIndex: number
}

function normalizeRowKey(cell: string | undefined): string {
  return (cell ?? '').replace(/\s+/g, ' ').trim()
}

function rowSignature(row: readonly string[]): string {
  return row.map((c) => normalizeRowKey(c)).join('\u001f')
}

function pickRowKeyColumn(
  bData: readonly string[][],
  aData: readonly string[][],
  headers: readonly string[],
): number {
  const allRows = [...bData, ...aData]
  if (allRows.length === 0) return 0
  const maxCols = Math.max(...allRows.map((r) => r.length), headers.length)
  if (maxCols < 2) return 0

  const h0 = normalizeRowKey(headers[0])
  const seqHeader = /^(序号|编号|项号|行号|No\.?|#)$/i.test(h0)
  const col0NonEmpty = allRows.map((r) => normalizeRowKey(r[0])).filter(Boolean)
  const seqLikeCount = col0NonEmpty.filter((v) => /^(?:\d+|第?\d+项?|#?\d+)$/.test(v)).length
  const col0IsSequential =
    col0NonEmpty.length > 0 && (seqHeader || seqLikeCount / col0NonEmpty.length >= 0.7)

  if (col0IsSequential) {
    const col1NonEmpty = allRows.filter((r) => normalizeRowKey(r[1]).length > 0).length
    if (col1NonEmpty > 0) return 1
  }
  return 0
}

function countUniqueKeys(rows: readonly string[][], keyCol: number): Set<string> {
  const counts = new Map<string, number>()
  for (const r of rows) {
    const k = normalizeRowKey(r[keyCol])
    if (!k) continue
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const unique = new Set<string>()
  for (const [k, c] of counts.entries()) {
    if (c === 1) unique.add(k)
  }
  return unique
}

function rowsHaveHighCellOverlap(bRow: readonly string[], aRow: readonly string[]): boolean {
  const cols = Math.max(bRow.length, aRow.length)
  if (cols === 0) return false
  let same = 0
  let compared = 0
  for (let c = 0; c < cols; c += 1) {
    const bv = normalizeRowKey(bRow[c])
    const av = normalizeRowKey(aRow[c])
    if (!bv && !av) continue
    compared += 1
    if (bv === av) same += 1
  }
  return compared >= 2 && same / compared >= 0.5
}

/**
 * Aligns two tables row-by-row using header-row anchor + key/signature LCS so inserting or deleting
 * a middle row produces clean row-level diffs instead of cascading false diffs across trailing rows.
 */
export function alignDocxTableRows(
  beforeRows: readonly string[][],
  afterRows: readonly string[][],
): AlignedTableRowPair[] {
  const pairs: AlignedTableRowPair[] = []
  if (beforeRows.length === 0 && afterRows.length === 0) return pairs

  // Keep header row (row 0) anchored when both tables have at least 1 row
  if (beforeRows.length > 0 && afterRows.length > 0) {
    pairs.push({ beforeRow: beforeRows[0]!, afterRow: afterRows[0]!, displayRowIndex: 1 })
  } else if (beforeRows.length > 0) {
    beforeRows.forEach((r, idx) => pairs.push({ beforeRow: r, afterRow: null, displayRowIndex: idx + 1 }))
    return pairs
  } else {
    afterRows.forEach((r, idx) => pairs.push({ beforeRow: null, afterRow: r, displayRowIndex: idx + 1 }))
    return pairs
  }

  const bData = beforeRows.slice(1)
  const aData = afterRows.slice(1)
  if (bData.length === 0 && aData.length === 0) return pairs

  const headers = afterRows[0] ?? beforeRows[0] ?? []
  const keyCol = pickRowKeyColumn(bData, aData, headers)
  const bUniqueKeys = countUniqueKeys(bData, keyCol)
  const aUniqueKeys = countUniqueKeys(aData, keyCol)

  const bSigs = bData.map(rowSignature)
  const aSigs = aData.map(rowSignature)
  const bKeys = bData.map((r) => normalizeRowKey(r[keyCol]))
  const aKeys = aData.map((r) => normalizeRowKey(r[keyCol]))

  const rowsMatch = (i: number, j: number): boolean => {
    if (bSigs[i] === aSigs[j]) return true
    const bk = bKeys[i]!
    const ak = aKeys[j]!
    return bk.length > 0 && bk === ak && bUniqueKeys.has(bk) && aUniqueKeys.has(ak)
  }

  // Standard O(N*M) LCS DP (table data rows are compact in formal Word documents; guard extreme sizes)
  const n = bData.length
  const m = aData.length
  const anchors: Array<[number, number]> = []
  if (n * m <= 250_000) {
    const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i]![j] = rowsMatch(i, j)
          ? 1 + dp[i + 1]![j + 1]!
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (rowsMatch(i, j)) {
        anchors.push([i, j])
        i += 1
        j += 1
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        i += 1
      } else {
        j += 1
      }
    }
  }
  anchors.push([n, m])

  let bi = 0
  let ai = 0
  for (const [nextBi, nextAi] of anchors) {
    const bGap = bData.slice(bi, nextBi)
    const aGap = aData.slice(ai, nextAi)

    if (bGap.length === aGap.length) {
      for (let k = 0; k < bGap.length; k += 1) {
        pairs.push({ beforeRow: bGap[k]!, afterRow: aGap[k]!, displayRowIndex: ai + k + 2 })
      }
    } else {
      const usedA = new Set<number>()
      const bMatched = new Map<number, number>()
      for (let bk = 0; bk < bGap.length; bk += 1) {
        for (let ak = 0; ak < aGap.length; ak += 1) {
          if (usedA.has(ak)) continue
          if (rowsHaveHighCellOverlap(bGap[bk]!, aGap[ak]!)) {
            bMatched.set(bk, ak)
            usedA.add(ak)
            break
          }
        }
      }
      for (let bk = 0; bk < bGap.length; bk += 1) {
        const ak = bMatched.get(bk)
        if (ak !== undefined) {
          pairs.push({ beforeRow: bGap[bk]!, afterRow: aGap[ak]!, displayRowIndex: ai + ak + 2 })
        } else {
          pairs.push({ beforeRow: bGap[bk]!, afterRow: null, displayRowIndex: bi + bk + 2 })
        }
      }
      for (let ak = 0; ak < aGap.length; ak += 1) {
        if (!usedA.has(ak)) {
          pairs.push({ beforeRow: null, afterRow: aGap[ak]!, displayRowIndex: ai + ak + 2 })
        }
      }
    }

    if (nextBi < n && nextAi < m) {
      pairs.push({ beforeRow: bData[nextBi]!, afterRow: aData[nextAi]!, displayRowIndex: nextAi + 2 })
    }
    bi = nextBi + 1
    ai = nextAi + 1
  }

  return pairs
}

export interface ReorderedSectionInfo {
  headingPath: string
  beforePosition: number
  afterPosition: number
}

/**
 * Detects common sections whose relative ordering changed between `beforeOrder` and `afterOrder`
 * using Longest Increasing Subsequence (so pure additions/deletions never trigger false reorders).
 */
export function detectReorderedSections(
  beforeOrder: readonly string[],
  afterOrder: readonly string[],
): ReorderedSectionInfo[] {
  const beforePosMap = new Map<string, number>()
  beforeOrder.forEach((sec, idx) => beforePosMap.set(sec, idx))
  const afterPosMap = new Map<string, number>()
  afterOrder.forEach((sec, idx) => afterPosMap.set(sec, idx))

  const commonAfter = afterOrder.filter((sec) => beforePosMap.has(sec))
  if (commonAfter.length <= 1) return []

  const seq = commonAfter.map((sec) => beforePosMap.get(sec)!)
  const n = seq.length
  const dp = new Array<number>(n).fill(1)
  const prev = new Array<number>(n).fill(-1)
  let bestLen = 1
  let bestEnd = 0

  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (seq[j]! < seq[i]! && dp[j]! + 1 > dp[i]!) {
        dp[i] = dp[j]! + 1
        prev[i] = j
      }
    }
    if (dp[i]! > bestLen) {
      bestLen = dp[i]!
      bestEnd = i
    }
  }

  if (bestLen === n) return []

  const inLis = new Set<number>()
  for (let cur = bestEnd; cur !== -1; cur = prev[cur]!) {
    inLis.add(cur)
  }

  const moved: ReorderedSectionInfo[] = []
  for (let i = 0; i < n; i += 1) {
    if (!inLis.has(i)) {
      const sec = commonAfter[i]!
      moved.push({
        headingPath: sec,
        beforePosition: beforePosMap.get(sec)!,
        afterPosition: afterPosMap.get(sec)!,
      })
    }
  }
  return moved
}
