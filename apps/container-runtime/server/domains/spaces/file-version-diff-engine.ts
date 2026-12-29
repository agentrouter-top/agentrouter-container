// Pure Deliverable Diff Engine: LCS line diff, section grouping, numeric/amount delta
// extraction, and zero-dependency pure-Node `.docx` OOXML text extraction.
import { inflateRawSync } from 'node:zlib'

const MAX_DOCX_XML_BYTES = 4 * 1024 * 1024
const MAX_LCS_CELLS = 1_500_000
const MAX_NUMERIC_CHANGES = 120

export interface FileVersionDiffLine {
  type: 'context' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
  section?: string
  hasNumericChange?: boolean
}

export interface FileDiffNumericChange {
  id: string
  section: string
  contextLabel: string
  beforeRaw: string
  afterRaw: string
  unit: string
  kind: 'amount' | 'percent' | 'quantity' | 'number'
  beforeValue: number | null
  afterValue: number | null
  delta: number | null
  deltaPct: number | null
  direction: 'up' | 'down' | 'changed'
  oldLine?: number
  newLine?: number
  diffLineIndex: number
}

export interface FileDiffSectionSummary {
  title: string
  added: number
  removed: number
  numericChanges: number
  firstLineIndex: number
}

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.sql', '.sh', '.py', '.toml', '.ini', '.conf', '.log', '.tex', '.rst',
])

export function detectDiffFormat(filename: string, mimeType?: string | null): 'text' | 'docx' | 'binary' {
  const lower = String(filename || '').trim().toLowerCase()
  const mime = String(mimeType || '').trim().toLowerCase()
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot) : ''
  if (ext === '.docx' || mime.includes('wordprocessingml.document')) return 'docx'
  if (TEXT_EXTENSIONS.has(ext)) return 'text'
  if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml') || mime.includes('yaml')) {
    return 'text'
  }
  return 'binary'
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&amp;/g, '&')
}

function extractXmlRunText(xmlFragment: string): string {
  const parts: string[] = []
  const re = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xmlFragment)) !== null) {
    if (m[1] !== undefined) parts.push(decodeXmlEntities(m[1]))
    else if (m[0].startsWith('<w:tab')) parts.push(' ')
    else parts.push('\n')
  }
  return parts.join('')
}

export function extractTextFromDocxBuffer(buf: Uint8Array): string | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (buf.byteLength < 22 || view.getUint32(0, true) !== 0x04034b50) return null

  const minEocd = Math.max(0, buf.byteLength - 65557)
  let eocdOffset = -1
  for (let i = buf.byteLength - 22; i >= minEocd; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocdOffset = i; break }
  }
  if (eocdOffset < 0) return null

  const cdCount = Math.min(view.getUint16(eocdOffset + 10, true), 4096)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  let cursor = cdOffset
  let docXmlBuf: Uint8Array | null = null

  for (let i = 0; i < cdCount && cursor + 46 <= buf.byteLength; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break
    const method = view.getUint16(cursor + 10, true)
    const compSize = view.getUint32(cursor + 20, true)
    const uncompSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOff = view.getUint32(cursor + 42, true)
    const name = Buffer.from(buf.subarray(cursor + 46, cursor + 46 + nameLen)).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen
    if (name.toLowerCase() !== 'word/document.xml') continue
    if (compSize > MAX_DOCX_XML_BYTES || uncompSize > MAX_DOCX_XML_BYTES) return null
    if (localOff + 30 > buf.byteLength || view.getUint32(localOff, true) !== 0x04034b50) return null
    const dataStart = localOff + 30 + view.getUint16(localOff + 26, true) + view.getUint16(localOff + 28, true)
    if (dataStart + compSize > buf.byteLength) return null
    const rawSlice = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) docXmlBuf = rawSlice
    else if (method === 8) {
      try { docXmlBuf = inflateRawSync(rawSlice, { maxOutputLength: MAX_DOCX_XML_BYTES }) } catch { return null }
    } else return null
    break
  }

  if (!docXmlBuf) return null
  const xml = Buffer.from(docXmlBuf).toString('utf8')
  const outLines: string[] = []
  const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g
  let bm: RegExpExecArray | null
  while ((bm = blockRe.exec(xml)) !== null) {
    const block = bm[0]
    if (block.startsWith('<w:tbl')) {
      const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g
      let rm: RegExpExecArray | null
      while ((rm = rowRe.exec(block)) !== null) {
        const cells: string[] = []
        const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g
        let cm: RegExpExecArray | null
        while ((cm = cellRe.exec(rm[1] ?? '')) !== null) {
          cells.push(extractXmlRunText(cm[1] ?? '').replace(/\s+/g, ' ').trim())
        }
        if (cells.some((c) => c.length > 0)) outLines.push(`| ${cells.join(' | ')} |`)
      }
      continue
    }
    const rawPara = extractXmlRunText(block)
    const subLines = rawPara.split('\n').map((s) => s.trim()).filter(Boolean)
    if (subLines.length === 0) continue
    const styleMatch = block.match(/<w:pStyle\s+w:val="([^"]+)"/i)
    const headingMatch = styleMatch?.[1]?.match(/(?:heading|标题)\s*([1-4])/i)
    if (headingMatch) outLines.push(`${'#'.repeat(Number(headingMatch[1]))} ${subLines.join(' ')}`)
    else outLines.push(...subLines)
  }
  return outLines.join('\n')
}

function detectSectionTitle(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const md = trimmed.match(/^#{1,4}\s+(.+)$/)
  if (md) return md[1]!.replace(/[*`]/g, '').trim().slice(0, 60)
  const zh = trimmed.match(/^(第[一二三四五六七八九十百0-9]+[章节部分条款][^|]{0,45}|[一二三四五六七八九十]+[、.．]\s*[^|]{2,40})$/)
  if (zh && trimmed.length <= 48 && !/[。；！]$/.test(trimmed)) return zh[1]!.trim().slice(0, 60)
  return null
}

interface ParsedNumToken {
  raw: string
  value: number
  unit: string
  kind: 'amount' | 'percent' | 'quantity' | 'number'
  index: number
}

const CURRENCY_PREFIX_RE = /^(?:¥|￥|RMB\s*|CNY\s*|\$|USD\s*|€|EUR\s*)/i
const AMOUNT_UNIT_SET = new Set(['元', '万元', '亿元', '千元', '美元', '万美元', '元/年', '元/月', '元/天', '元/人天'])
const NUM_TOKEN_RE =
  /(?:¥|￥|RMB\s*|CNY\s*|\$|USD\s*|€)?(?<![A-Za-z0-9_vV])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s*(?:万元|亿元|千元|万美元|元\/人天|元\/年|元\/月|元\/天|元|美元|%|％|个百分点|工作日|自然日|人天|人月|人年|个月|小时|平方米|万㎡|㎡|天|日|月|年|倍|台|套|项|家|人|个|份|张|次|吨|km|GB|TB|MB))?/g

function isNoiseNumber(line: string, matchStart: number, raw: string, unit: string): boolean {
  const before = line.slice(0, matchStart)
  const after = line.slice(matchStart + raw.length)
  if (!unit && /^\s*(?:[-*]\s*)?$/.test(before) && /^[.)、\s]/.test(after)) return true
  if (!unit && (/^\s*#{1,6}\s+$/.test(before) || /\d\.$/.test(before) || /^\.\d/.test(after))) return true
  if (/[vV]$/.test(before)) return true
  if (!unit && (/-$/.test(before) || /^-\d{1,2}/.test(after))) return true
  if (unit === '年' && /^(19|20)\d{2}$/.test(raw.trim().replace(/年$/, '').trim())) return true
  return false
}

export function extractNumericTokens(line: string): ParsedNumToken[] {
  const tokens: ParsedNumToken[] = []
  const isTableRow = line.trim().startsWith('|') && line.includes('|')
  NUM_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = NUM_TOKEN_RE.exec(line)) !== null) {
    const raw = m[0].trim()
    const numPart = `${m[1]}${m[2] !== undefined ? `.${m[2]}` : ''}`
    const value = Number(numPart.replace(/,/g, ''))
    if (!Number.isFinite(value)) continue
    const prefixMatch = raw.match(CURRENCY_PREFIX_RE)
    const afterNum = raw.replace(CURRENCY_PREFIX_RE, '').slice(numPart.length).trim()
    const unit = afterNum || (prefixMatch ? prefixMatch[0].trim() : '')
    if (isNoiseNumber(line, m.index, raw, afterNum)) continue
    if (!afterNum && !prefixMatch && !numPart.includes(',') && m[2] === undefined && !isTableRow) continue
    const kind: ParsedNumToken['kind'] =
      afterNum === '%' || afterNum === '％' || afterNum === '个百分点'
        ? 'percent'
        : prefixMatch || AMOUNT_UNIT_SET.has(afterNum)
          ? 'amount'
          : afterNum
            ? 'quantity'
            : 'number'
    tokens.push({ raw, value, unit, kind, index: m.index })
  }
  return tokens
}

function extractContextLabel(line: string, tokenIndex: number): string {
  const trimmed = line.trim()
  if (trimmed.startsWith('|')) {
    const cells = trimmed.replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/[*`]/g, '').trim()).filter(Boolean)
    const labelCell = cells.find((c) => !/^[¥￥$]?\d[\d.,\s%％万元天月年]*$/.test(c))
    if (labelCell) return labelCell.slice(0, 28)
  }
  const before = line
    .slice(Math.max(0, tokenIndex - 32), tokenIndex)
    .replace(/^.*[\n。；，,]/, '')
    .replace(/^[#*>\-\s•]+/, '')
    .replace(/[*`]/g, '')
    .replace(/[:：=\s]+$/, '')
    .trim()
  if (before) return before.slice(-28)
  return trimmed.replace(/^[#*>\-\s•|]+/, '').replace(/[*`]/g, '').trim().slice(0, 28) || '数值项'
}

function lineSkeleton(line: string): string {
  return line.replace(NUM_TOKEN_RE, '#').replace(/[*`|:\s：，。、\-—]+/g, '').toLowerCase()
}

function skeletonSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  const setA = new Set(a.split(''))
  let hit = 0
  for (const ch of b) if (setA.has(ch)) hit += 1
  return (2 * hit) / (a.length + b.length)
}

export function extractNumericChangesFromDiff(lines: FileVersionDiffLine[]): FileDiffNumericChange[] {
  const out: FileDiffNumericChange[] = []
  let i = 0
  while (i < lines.length && out.length < MAX_NUMERIC_CHANGES) {
    if (lines[i]!.type !== 'del') { i += 1; continue }
    const delIndices: number[] = []
    while (i < lines.length && lines[i]!.type === 'del') { delIndices.push(i); i += 1 }
    const addIndices: number[] = []
    while (i < lines.length && lines[i]!.type === 'add') { addIndices.push(i); i += 1 }
    if (addIndices.length === 0) continue

    const pairs: Array<{ delIdx: number; addIdx: number }> = []
    if (delIndices.length === 1 && addIndices.length === 1) {
      pairs.push({ delIdx: delIndices[0]!, addIdx: addIndices[0]! })
    } else if (delIndices.length <= 24 && addIndices.length <= 24) {
      const used = new Set<number>()
      for (const dIdx of delIndices) {
        const skD = lineSkeleton(lines[dIdx]!.text)
        let bestAdd = -1
        let bestScore = 0.45
        for (const aIdx of addIndices) {
          if (used.has(aIdx)) continue
          const score = skeletonSimilarity(skD, lineSkeleton(lines[aIdx]!.text))
          if (score > bestScore) { bestScore = score; bestAdd = aIdx }
        }
        if (bestAdd >= 0) { used.add(bestAdd); pairs.push({ delIdx: dIdx, addIdx: bestAdd }) }
      }
    }

    for (const pair of pairs) {
      if (out.length >= MAX_NUMERIC_CHANGES) break
      const oldRow = lines[pair.delIdx]!
      const newRow = lines[pair.addIdx]!
      const oldNums = extractNumericTokens(oldRow.text)
      const newNums = extractNumericTokens(newRow.text)
      const count = Math.min(oldNums.length, newNums.length)
      for (let k = 0; k < count && out.length < MAX_NUMERIC_CHANGES; k += 1) {
        const before = oldNums[k]!
        const after = newNums[k]!
        if (before.raw === after.raw) continue
        const sameUnit = before.unit === after.unit
        const delta = sameUnit ? Number((after.value - before.value).toFixed(4)) : null
        const deltaPct =
          sameUnit && before.value !== 0
            ? Number((((after.value - before.value) / Math.abs(before.value)) * 100).toFixed(1))
            : null
        const direction: FileDiffNumericChange['direction'] =
          delta === null ? 'changed' : delta > 0 ? 'up' : delta < 0 ? 'down' : 'changed'
        oldRow.hasNumericChange = true
        newRow.hasNumericChange = true
        out.push({
          id: `num_${out.length + 1}`,
          section: newRow.section || oldRow.section || '正文',
          contextLabel: extractContextLabel(newRow.text, after.index),
          beforeRaw: before.raw,
          afterRaw: after.raw,
          unit: sameUnit ? after.unit : '',
          kind: after.kind !== 'number' ? after.kind : before.kind,
          beforeValue: before.value,
          afterValue: after.value,
          delta,
          deltaPct,
          direction,
          oldLine: oldRow.oldLine,
          newLine: newRow.newLine,
          diffLineIndex: pair.addIdx,
        })
      }
    }
  }
  return out
}

export function computeDeliverableLineDiff(fromText: string, toText: string): {
  lines: FileVersionDiffLine[]
  sections: FileDiffSectionSummary[]
  numericChanges: FileDiffNumericChange[]
  stats: { added: number; removed: number; changedSections: number; numericChanges: number }
} {
  const a = fromText ? fromText.replace(/\r\n/g, '\n').split('\n') : []
  const b = toText ? toText.replace(/\r\n/g, '\n').split('\n') : []
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const lines: FileVersionDiffLine[] = []
  let added = 0
  let removed = 0

  for (let i = 0; i < prefix; i += 1) lines.push({ type: 'context', text: a[i]!, oldLine: i + 1, newLine: i + 1 })

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (let i = 0; i < midA.length; i += 1) { removed += 1; lines.push({ type: 'del', text: midA[i]!, oldLine: prefix + i + 1 }) }
    for (let j = 0; j < midB.length; j += 1) { added += 1; lines.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 }) }
  } else {
    const n = midA.length
    const m = midB.length
    const stride = m + 1
    const dp = new Uint32Array((n + 1) * stride)
    for (let i = n - 1; i >= 0; i -= 1) {
      const row = i * stride
      const nextRow = (i + 1) * stride
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[row + j] = midA[i] === midB[j]
          ? dp[nextRow + j + 1]! + 1
          : Math.max(dp[nextRow + j]!, dp[row + j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        lines.push({ type: 'context', text: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 })
        i += 1; j += 1
      } else if (i < n && (j === m || dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!)) {
        removed += 1; lines.push({ type: 'del', text: midA[i]!, oldLine: prefix + i + 1 }); i += 1
      } else {
        added += 1; lines.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 }); j += 1
      }
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const oi = a.length - suffix + s
    const ni = b.length - suffix + s
    lines.push({ type: 'context', text: a[oi]!, oldLine: oi + 1, newLine: ni + 1 })
  }

  let currentSection = '正文'
  for (const row of lines) {
    if (row.type !== 'del') {
      const detected = detectSectionTitle(row.text)
      if (detected) currentSection = detected
    }
    row.section = currentSection
  }

  const numericChanges = extractNumericChangesFromDiff(lines)
  const sectionMap = new Map<string, FileDiffSectionSummary>()
  for (let idx = 0; idx < lines.length; idx += 1) {
    const row = lines[idx]!
    if (row.type === 'context') continue
    const title = row.section || '正文'
    let sec = sectionMap.get(title)
    if (!sec) {
      sec = { title, added: 0, removed: 0, numericChanges: 0, firstLineIndex: idx }
      sectionMap.set(title, sec)
    }
    if (row.type === 'add') sec.added += 1
    else if (row.type === 'del') sec.removed += 1
  }
  for (const nc of numericChanges) {
    const sec = sectionMap.get(nc.section)
    if (sec) sec.numericChanges += 1
  }
  const sections = [...sectionMap.values()]

  return {
    lines,
    sections,
    numericChanges,
    stats: { added, removed, changedSections: sections.length, numericChanges: numericChanges.length },
  }
}
