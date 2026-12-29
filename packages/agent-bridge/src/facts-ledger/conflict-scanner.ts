// Cross-Document Facts Conflict Scanner (`facts-ledger/conflict-scanner.ts`).
// Scans `.md`, `.txt`, `.docx`, and `.xlsx` sandbox files against canonical ledger facts
// (matching `key`, `label`, and `aliases` near numbers/dates/amounts/durations) to catch
// contradictory figures before publishing.
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  extractUnitHintFromLabel,
  normalizeNumericValue,
  numericValuesEqual,
  stripMarkdownInlineForScan,
} from '@agentrouter-top/container-protocol'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'
import {
  extractDocxBlocks,
  extractNumericTokens,
  extractXlsxSheets,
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
const MD_TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/
const MD_TABLE_SEP_RE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/
const BARE_NUMBER_RE = /^-?\d+(?:,\d{3})*(?:\.\d+)?$/

function makeSnippet(text: string, maxLen = 110): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function attachUnitIfBare(rawVal: string, unitHint: string | null): string {
  const trimmed = rawVal.trim()
  if (unitHint && BARE_NUMBER_RE.test(trimmed)) return `${trimmed}${unitHint}`
  return trimmed
}

function valuesContradict(canonicalValue: string, foundValue: string, unit?: string): boolean {
  const trimmedFound = foundValue.trim()
  if (!trimmedFound) return false
  if (numericValuesEqual(canonicalValue, trimmedFound)) return false

  // If canonical value has a unit (e.g. "480万元") and found is a bare number ("480") without an
  // explicit conflicting unit (e.g. from an XLSX cell without a unit header), check with unit attached.
  if (unit && BARE_NUMBER_RE.test(trimmedFound)) {
    if (numericValuesEqual(canonicalValue, `${trimmedFound}${unit}`)) {
      return false
    }
  }
  return true
}

function extractMarkdownUnits(content: string): TextScanUnit[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const units: TextScanUnit[] = []
  let inFence = false
  let activeHeaders: string[] | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!
    if (FENCE_RE.test(rawLine)) {
      inFence = !inFence
      activeHeaders = null
      continue
    }
    if (inFence) continue

    const trimmed = rawLine.trim()
    if (!trimmed) {
      activeHeaders = null
      continue
    }

    const cleaned = stripMarkdownInlineForScan(trimmed)
    const locator = `L${i + 1}`

    if (MD_TABLE_SEP_RE.test(cleaned)) continue
    const tableMatch = MD_TABLE_ROW_RE.exec(cleaned)
    if (tableMatch) {
      const cells = tableMatch[1]!.split('|').map((c) => c.trim())
      const nextLine = lines[i + 1]
      if (nextLine !== undefined && MD_TABLE_SEP_RE.test(nextLine.trim())) {
        activeHeaders = cells
        continue
      }

      for (let c = 0; c < cells.length; c += 1) {
        const cellText = cells[c]!
        if (!cellText) continue
        units.push({ locator, text: cellText })

        const colHeader = activeHeaders?.[c]
        if (colHeader) {
          const headerUnit = extractUnitHintFromLabel(colHeader)
          const effectiveCell = attachUnitIfBare(cellText, headerUnit)
          units.push({
            locator,
            text: `${colHeader}：${effectiveCell}`,
            directValue: effectiveCell,
          })
        }

        if (c + 1 < cells.length && cells[c + 1]) {
          const nextCell = cells[c + 1]!
          const labelUnit = extractUnitHintFromLabel(cellText)
          const nextColUnit = activeHeaders?.[c + 1]
            ? extractUnitHintFromLabel(activeHeaders[c + 1]!)
            : null
          const effectiveNext = attachUnitIfBare(nextCell, labelUnit ?? nextColUnit)
          units.push({
            locator,
            text: `${cellText}：${effectiveNext}`,
            directValue: effectiveNext,
          })
        }
      }
      continue
    }

    activeHeaders = null
    units.push({ locator, text: cleaned })
  }
  return units
}

function extractDocxUnits(buf: Buffer): TextScanUnit[] {
  const blocks = extractDocxBlocks(buf)
  const units: TextScanUnit[] = []
  for (const b of blocks) {
    if (b.kind === 'paragraph' && b.text) {
      units.push({ locator: `P${b.paragraphIndex ?? 1}`, text: stripMarkdownInlineForScan(b.text) })
    } else if (b.kind === 'table' && b.rows) {
      const headerRow = b.rows[0] ?? []
      for (let r = 0; r < b.rows.length; r += 1) {
        const row = b.rows[r]!
        for (let c = 0; c < row.length; c += 1) {
          const cellText = stripMarkdownInlineForScan(row[c] ?? '').trim()
          if (!cellText) continue
          units.push({
            locator: `Table #${b.tableIndex ?? 1} [${r + 1}, ${c + 1}]`,
            text: cellText,
          })
          if (c + 1 < row.length && row[c + 1]) {
            const nextRaw = stripMarkdownInlineForScan(row[c + 1]!).trim()
            const labelUnit = extractUnitHintFromLabel(cellText)
            const colUnit = r > 0 && headerRow[c + 1] ? extractUnitHintFromLabel(headerRow[c + 1]!) : null
            const effectiveNext = attachUnitIfBare(nextRaw, labelUnit ?? colUnit)
            units.push({
              locator: `Table #${b.tableIndex ?? 1} [${r + 1}, ${c + 2}]`,
              text: `${cellText}：${effectiveNext}`,
              directValue: effectiveNext,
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
        units.push({ locator: `${sheet.name}!${cur.ref}`, text: cur.value })
        const colHeader = rowNum > 1 ? sheet.cells.get(`${cur.col}1`)?.value : undefined
        if (colHeader) {
          const effectiveVal = attachUnitIfBare(cur.value, extractUnitHintFromLabel(colHeader))
          units.push({
            locator: `${sheet.name}!${cur.ref}`,
            text: `${colHeader}：${effectiveVal}`,
            directValue: effectiveVal,
          })
        }
        if (i + 1 < rowCells.length) {
          const next = rowCells[i + 1]!
          const nextColHeader = rowNum > 1 ? sheet.cells.get(`${next.col}1`)?.value : undefined
          const unitHint =
            extractUnitHintFromLabel(cur.value) ??
            (nextColHeader ? extractUnitHintFromLabel(nextColHeader) : null)
          const effectiveNext = attachUnitIfBare(next.value, unitHint)
          units.push({
            locator: `${sheet.name}!${next.ref}`,
            text: `${cur.value}：${effectiveNext}`,
            directValue: effectiveNext,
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
  const re = new RegExp(
    `${escaped}(?:\\s*[（(]([^）)]{1,20})[）)])?\\s*(?:[:：=为是约达至共|｜]|不超过|不少于|共计)\\s*([^，。,;；\\n\\r|｜]{1,48})`,
    'i',
  )
  const m = re.exec(text)
  if (!m?.[2]) return null

  const parenUnit = m[1] ? extractUnitHintFromLabel(`(${m[1]})`) : null
  const candidateSegment = stripMarkdownInlineForScan(m[2]).trim()
  const canonicalIsNumeric = /\d/.test(canonicalValue)

  if (directValue !== undefined) {
    const trimmedDirect = stripMarkdownInlineForScan(directValue).trim()
    const tokens = extractNumericTokens(trimmedDirect)
    if (tokens.length > 0) return tokens[0]!.raw
    if (BARE_NUMBER_RE.test(trimmedDirect)) return attachUnitIfBare(trimmedDirect, parenUnit)
    if (canonicalIsNumeric) return null
    return trimmedDirect
  }

  const tokens = extractNumericTokens(candidateSegment)
  if (tokens.length > 0) {
    return tokens[0]!.raw
  }

  const bareNum = candidateSegment.match(/^(-?\d+(?:,\d{3})*(?:\.\d+)?)/)
  if (bareNum?.[1]) return attachUnitIfBare(bareNum[1], parenUnit)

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

          const dedupeKey = `${cleanRel}|${unit.locator}|${fact.key}|${normalizeNumericValue(found)}`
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
