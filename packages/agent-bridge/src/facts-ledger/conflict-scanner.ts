// Cross-Document Facts Conflict Scanner (`facts-ledger/conflict-scanner.ts`).
// Scans `.md`, `.txt`, `.docx`, and `.xlsx` sandbox files against canonical ledger facts
// (matching `key`, `label`, and `aliases` near numbers/dates/amounts/durations) to catch
// contradictory figures before publishing.
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'
import {
  extractDocxBlocks,
  extractNumericTokens,
  extractXlsxSheets,
  normalizeMetricValue,
} from '../doc-diff/index.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import type { FactAuthority, FactRecord } from './store.ts'

export interface FactConflict {
  key: string
  label?: string
  matchedName: string
  canonicalValue: string
  foundValue: string
  path: string
  locator: string
  snippet: string
  severity: 'error' | 'warn'
  authority: FactAuthority
}

interface TextScanUnit {
  locator: string
  text: string
  /** Optional direct cell value when an adjacent label cell matched (XLSX / table). */
  directValue?: string
}

const FENCE_RE = /^\s*(```|~~~)/

function makeSnippet(text: string, maxLen = 110): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeForComparison(raw: string): string {
  return normalizeMetricValue(raw).toLowerCase()
}

function valuesContradict(canonicalValue: string, foundValue: string, unit?: string): boolean {
  const normCanon = normalizeForComparison(canonicalValue)
  const normFound = normalizeForComparison(foundValue)
  if (!normFound) return false
  if (normCanon === normFound) return false

  // If canonical value has a unit (e.g. "480万元") and found is bare number ("480") in an XLSX cell,
  // check canonical without unit before flagging a false positive.
  if (unit) {
    const normUnit = normalizeForComparison(unit)
    if (normCanon === `${normFound}${normUnit}` || `${normCanon}${normUnit}` === normFound) {
      return false
    }
  }
  return true
}

function extractMarkdownUnits(content: string): TextScanUnit[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const units: TextScanUnit[] = []
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const trimmed = line.trim()
    if (!trimmed) continue
    units.push({ locator: `L${i + 1}`, text: trimmed })
  }
  return units
}

function extractDocxUnits(buf: Buffer): TextScanUnit[] {
  const blocks = extractDocxBlocks(buf)
  const units: TextScanUnit[] = []
  for (const b of blocks) {
    if (b.kind === 'paragraph' && b.text) {
      units.push({ locator: `P${b.paragraphIndex ?? 1}`, text: b.text })
    } else if (b.kind === 'table' && b.rows) {
      for (let r = 0; r < b.rows.length; r += 1) {
        const row = b.rows[r]!
        for (let c = 0; c < row.length; c += 1) {
          const cellText = row[c] ?? ''
          if (!cellText) continue
          units.push({
            locator: `Table #${b.tableIndex ?? 1} [${r + 1}, ${c + 1}]`,
            text: cellText,
          })
          // Also pair label cell (col c) with adjacent value cell (col c+1)
          if (c + 1 < row.length && row[c + 1]) {
            units.push({
              locator: `Table #${b.tableIndex ?? 1} [${r + 1}, ${c + 2}]`,
              text: `${cellText}：${row[c + 1]}`,
              directValue: row[c + 1]!,
            })
          }
        }
      }
    }
  }
  return units
}

function extractXlsxUnits(buf: Buffer): TextScanUnit[] {
  const sheets = extractXlsxSheets(buf)
  const units: TextScanUnit[] = []
  for (const sheet of sheets) {
    // Group cells by row to support adjacent label -> value scanning (e.g. A2="预算上限", B2="520万元")
    const byRow = new Map<number, Array<{ col: string; ref: string; value: string }>>()
    for (const cell of sheet.cells.values()) {
      if (!cell.value) continue
      let list = byRow.get(cell.row)
      if (!list) {
        list = []
        byRow.set(cell.row, list)
      }
      list.push({ col: cell.col, ref: cell.cellRef, value: cell.value })
    }

    for (const [rowNum, rowCells] of byRow) {
      rowCells.sort((a, b) =>
        a.col.length !== b.col.length ? a.col.length - b.col.length : a.col.localeCompare(b.col),
      )
      for (let i = 0; i < rowCells.length; i += 1) {
        const cur = rowCells[i]!
        // Standalone cell containing "label: value"
        units.push({ locator: `${sheet.name}!${cur.ref}`, text: cur.value })
        // Column header (row 1) + current cell value
        const colHeader = rowNum > 1 ? sheet.cells.get(`${cur.col}1`)?.value : undefined
        if (colHeader) {
          units.push({
            locator: `${sheet.name}!${cur.ref}`,
            text: `${colHeader}：${cur.value}`,
            directValue: cur.value,
          })
        }
        // Adjacent cell on the right (label in cur, value in next)
        if (i + 1 < rowCells.length) {
          const next = rowCells[i + 1]!
          units.push({
            locator: `${sheet.name}!${next.ref}`,
            text: `${cur.value}：${next.value}`,
            directValue: next.value,
          })
        }
      }
    }
  }
  return units
}

function extractCandidateValueNearName(
  text: string,
  name: string,
  canonicalValue: string,
  directValue?: string,
): string | null {
  const escaped = escapeRegExp(name)
  // Match name followed by separator (: ： = 为 是 达 约 至 共 |) and a trailing segment
  const re = new RegExp(
    `${escaped}(?:\\s*[（(][^）)]{1,20}[）)])?\\s*(?:[:：=为是约达至共|｜]|不超过|不少于|共计)\\s*([^，。,;；\\n\\r|｜]{1,48})`,
    'i',
  )
  const m = re.exec(text)
  if (!m?.[1]) return null

  const candidateSegment = m[1].trim()
  const canonicalIsNumeric = /\d/.test(canonicalValue)
  if (directValue !== undefined) {
    const trimmedDirect = directValue.trim()
    const tokens = extractNumericTokens(trimmedDirect)
    if (tokens.length > 0) return tokens[0]!.raw
    if (/^-?\d+(?:,\d{3})*(?:\.\d+)?$/.test(trimmedDirect)) return trimmedDirect
    // When canonical fact is numeric/dated, ignore purely non-numeric adjacent labels (e.g. row titles)
    if (canonicalIsNumeric) return null
    return trimmedDirect
  }

  // Extract first structured metric token from the candidate segment
  const tokens = extractNumericTokens(candidateSegment)
  if (tokens.length > 0) {
    return tokens[0]!.raw
  }

  // Fallback for bare numeric token right after separator
  const bareNum = candidateSegment.match(/^(-?\d+(?:,\d{3})*(?:\.\d+)?)/)
  if (bareNum?.[1]) return bareNum[1]

  return null
}

export async function scanFactsConflicts(
  sandboxDir: string,
  paths: readonly string[],
  facts: readonly FactRecord[],
): Promise<{
  filesScanned: string[]
  conflicts: FactConflict[]
}> {
  const root = path.resolve(sandboxDir)
  const filesScanned: string[] = []
  const conflicts: FactConflict[] = []

  // Build searchable names per fact, longest first
  const factMatchers = facts.map((fact) => {
    const names = [...new Set([fact.key, ...(fact.label ? [fact.label] : []), ...(fact.aliases ?? [])])]
      .map((n) => n.trim())
      .filter((n) => n.length >= 2)
      .sort((a, b) => b.length - a.length)
    return { fact, names }
  })

  for (const relPath of paths) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(root, relPath)
    const st = await lstat(absPath)
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe symlink or escaped scan target: ${cleanRel}`)
    }
    if (!st.isFile()) {
      throw new Error(`Conflict scan target must be a regular file: ${cleanRel}`)
    }

    const ext = path.extname(cleanRel).toLowerCase()
    const buf = await readFile(absPath)
    let units: TextScanUnit[]
    if (ext === '.docx') {
      units = extractDocxUnits(buf)
    } else if (ext === '.xlsx') {
      units = extractXlsxUnits(buf)
    } else {
      units = extractMarkdownUnits(buf.toString('utf8'))
    }
    filesScanned.push(cleanRel)

    const dedupe = new Set<string>()
    for (const unit of units) {
      for (const { fact, names } of factMatchers) {
        for (const name of names) {
          if (!unit.text.toLowerCase().includes(name.toLowerCase())) continue
          const found = extractCandidateValueNearName(
            unit.text,
            name,
            fact.value,
            unit.directValue,
          )
          if (!found) continue
          if (!valuesContradict(fact.value, found, fact.unit)) break

          const dedupeKey = `${cleanRel}|${unit.locator}|${fact.key}|${normalizeForComparison(found)}`
          if (dedupe.has(dedupeKey)) break
          dedupe.add(dedupeKey)

          conflicts.push({
            key: fact.key,
            ...(fact.label ? { label: fact.label } : {}),
            matchedName: name,
            canonicalValue: fact.value,
            foundValue: found,
            path: cleanRel,
            locator: unit.locator,
            snippet: makeSnippet(unit.text),
            severity: fact.authority === 'working_assumption' ? 'warn' : 'error',
            authority: fact.authority,
          })
          break
        }
      }
    }
  }

  return { filesScanned, conflicts }
}
