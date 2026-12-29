// Pure RFC-4180 CSV parser, GFM Markdown Data-Table renderer, and unresolved data-link scanner.
// ZERO Node-FS / Node-only dependencies — shared identically by agent-bridge & container-runtime server.
import type { StructuredDataTable, UnresolvedDataLinkFinding } from './data-types.ts'
import { FENCE_RE } from './shared.ts'

export const DATA_TOKEN_RE = /\{\{\s*data\.([\u4e00-\u9fffA-Za-z0-9_.-]+)\s*\}\}/g
export const FACT_TOKEN_SCAN_RE = /\{\{\s*fact\.([\u4e00-\u9fffA-Za-z0-9_.-]+)\s*\}\}/g
export const DATA_TABLE_TOKEN_RE =
  /\{\{\s*data_table\s*:\s*([\u4e00-\u9fffA-Za-z0-9_.-]+)(?:\s*\|\s*cols\s*=\s*([^}]+))?\s*\}\}/g
export const COMPLIANCE_MATRIX_TOKEN_RE =
  /\{\{\s*compliance_matrix(?:\s*:\s*([^}]+))?\s*\}\}/g

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function escapeMdCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

/** RFC-4180 compliant zero-dependency CSV parser (UTF-8 BOM, quoted commas/newlines/doubled quotes). */
export function parseCsvTable(rawText: string): StructuredDataTable {
  const text = rawText.replace(/^\uFEFF/, '')
  const grid: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell.trim())
      cell = ''
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      row.push(cell.trim())
      if (row.some((c) => c.length > 0)) grid.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell.trim())
      if (row.some((c) => c.length > 0)) grid.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  row.push(cell.trim())
  if (row.some((c) => c.length > 0)) grid.push(row)

  if (grid.length === 0) return { columns: [], rows: [] }
  const columns = grid[0]!.map((c, idx) => (c && !FORBIDDEN_PROTO_KEYS.has(c) ? c : `col_${idx + 1}`))
  const rows: Array<Record<string, string>> = []
  for (let r = 1; r < grid.length; r += 1) {
    const line = grid[r]!
    const rec = Object.create(null) as Record<string, string>
    for (let c = 0; c < columns.length; c += 1) {
      const col = columns[c]!
      if (FORBIDDEN_PROTO_KEYS.has(col)) continue
      rec[col] = line[c] ?? ''
    }
    rows.push(rec)
  }
  return { columns, rows }
}

export function renderMarkdownDataTable(
  table: StructuredDataTable,
  colsFilter?: readonly string[],
): string {
  const cols =
    colsFilter && colsFilter.length > 0
      ? colsFilter.filter((c) => table.columns.includes(c))
      : table.columns
  if (cols.length === 0) return '_（空数据表）_'
  const lines: string[] = [
    `| ${cols.map(escapeMdCell).join(' | ')} |`,
    `| ${cols.map(() => '---').join(' | ')} |`,
  ]
  for (const row of table.rows) {
    lines.push(`| ${cols.map((c) => escapeMdCell(row[c] ?? '')).join(' | ')} |`)
  }
  return lines.join('\n')
}

export function scanUnresolvedDataLinks(content: string): UnresolvedDataLinkFinding[] {
  const findings: UnresolvedDataLinkFinding[] = []
  const lines = content.split(/\r?\n/)
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const lineNo = i + 1
    for (const m of line.matchAll(DATA_TOKEN_RE)) findings.push({ token: m[0]!, kind: 'data', line: lineNo })
    for (const m of line.matchAll(FACT_TOKEN_SCAN_RE)) findings.push({ token: m[0]!, kind: 'fact', line: lineNo })
    for (const m of line.matchAll(DATA_TABLE_TOKEN_RE)) findings.push({ token: m[0]!, kind: 'data_table', line: lineNo })
    for (const m of line.matchAll(COMPLIANCE_MATRIX_TOKEN_RE)) findings.push({ token: m[0]!, kind: 'compliance_matrix', line: lineNo })
  }
  return findings
}
