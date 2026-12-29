// Cloud Space structured data (`working/data/*.{json,csv}`) & Requirement Ledger
// (`working/data/requirements.json`) loader for MasterDocCompilerDomain.
// Shares pure CSV/table/compliance-matrix helpers from `@agentrouter-top/container-protocol`.
import path from 'node:path'
import {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  parseCsvTable,
  RequirementRecordSchema,
  RequirementsLedgerFileSchema,
  type RequirementRecord,
  type StructuredDataTable,
} from '@agentrouter-top/container-protocol'
import { flattenFactsValue, stripUtf8Bom } from './manifest-facts.ts'
import type { SpaceFileRecord } from './types.ts'

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface CloudMasterDocDataBindings {
  dataScalars: Record<string, string>
  dataTables: Map<string, StructuredDataTable>
  requirements: RequirementRecord[]
}

function isObjectRowArray(val: unknown): val is Array<Record<string, unknown>> {
  return (
    Array.isArray(val) &&
    val.length > 0 &&
    val.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
  )
}

function toTableFromObjects(arr: Array<Record<string, unknown>>): StructuredDataTable {
  const colSet = new Set<string>()
  for (const item of arr) for (const k of Object.keys(item)) if (!FORBIDDEN_PROTO_KEYS.has(k)) colSet.add(k)
  const columns = [...colSet]
  const rows = arr.map((item) => {
    const rec = Object.create(null) as Record<string, string>
    for (const col of columns) {
      const v = item[col]
      rec[col] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
    }
    return rec
  })
  return { columns, rows }
}

function registerTableAndScalars(
  tableKey: string,
  table: StructuredDataTable,
  scalars: Record<string, string>,
  tables: Map<string, StructuredDataTable>,
): void {
  tables.set(tableKey, table)
  scalars[`${tableKey}._count`] = String(table.rows.length)
  if (table.rows.length === 1) {
    for (const [k, v] of Object.entries(table.rows[0]!)) scalars[`${tableKey}.${k}`] = v
  }
  for (let i = 0; i < table.rows.length; i += 1) {
    for (const [k, v] of Object.entries(table.rows[i]!)) scalars[`${tableKey}.${i}.${k}`] = v
  }
  const lower = table.columns.map((c) => c.toLowerCase())
  const keyIdx = lower.findIndex((c) => c === 'key' || c === 'id')
  const valIdx = lower.findIndex((c) => c === 'value' || c === 'val')
  if (keyIdx !== -1 && valIdx !== -1) {
    const kCol = table.columns[keyIdx]!
    const vCol = table.columns[valIdx]!
    for (const r of table.rows) {
      const k = r[kCol]?.trim()
      if (k) scalars[`${tableKey}.${k}`] = r[vCol] ?? ''
    }
  }
}

function extractNestedTables(
  obj: unknown,
  prefix: string,
  scalars: Record<string, string>,
  tables: Map<string, StructuredDataTable>,
): void {
  if (isObjectRowArray(obj)) {
    registerTableAndScalars(prefix, toTableFromObjects(obj), scalars, tables)
    return
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue
    extractNestedTables(v, prefix ? `${prefix}.${k}` : k, scalars, tables)
  }
}

function deriveNamespace(relPath: string): string {
  const base = path.posix.basename(relPath, path.posix.extname(relPath))
  return base.replace(/[^a-zA-Z0-9_.\-\u4e00-\u9fff]+/g, '_') || 'data'
}

export async function loadCloudMasterDocDataBindings(
  allowedFiles: readonly SpaceFileRecord[],
  readText: (file: SpaceFileRecord) => Promise<string>,
): Promise<CloudMasterDocDataBindings> {
  const dataScalars: Record<string, string> = Object.create(null) as Record<string, string>
  const dataTables = new Map<string, StructuredDataTable>()
  let requirements: RequirementRecord[] = []

  const seenPaths = new Set<string>()
  for (const file of allowedFiles) {
    const fullRel = `${file.area}/${file.path}`.replace(/^\/+/, '').replace(/\\/g, '/')
    if (seenPaths.has(fullRel.toLowerCase())) continue

    // 1. Structured Requirement Ledger (`working/data/requirements.json`)
    if (fullRel.toLowerCase() === DEFAULT_REQUIREMENTS_LEDGER_PATH) {
      seenPaths.add(fullRel.toLowerCase())
      try {
        const raw = JSON.parse(stripUtf8Bom(await readText(file))) as unknown
        const parsed = Array.isArray(raw)
          ? raw.map((item) => RequirementRecordSchema.parse(item))
          : RequirementsLedgerFileSchema.parse(raw).requirements
        requirements = parsed
      } catch {
        // Non-fatal: malformed JSON handled by governance CI
      }
      continue
    }

    // 2. Structured data files under `working/data/*.{json,csv}` (or `deliverables/data/*.{json,csv}`)
    if (!/^(?:working|deliverables)\/data\/[^/]+\.(?:json|csv)$/i.test(fullRel)) continue
    seenPaths.add(fullRel.toLowerCase())
    const ext = path.posix.extname(fullRel).toLowerCase()
    const ns = deriveNamespace(fullRel)
    try {
      const text = stripUtf8Bom(await readText(file))
      if (ext === '.csv') {
        registerTableAndScalars(ns, parseCsvTable(text), dataScalars, dataTables)
      } else {
        const parsed = JSON.parse(text) as unknown
        if (isObjectRowArray(parsed)) {
          registerTableAndScalars(ns, toTableFromObjects(parsed), dataScalars, dataTables)
        } else {
          flattenFactsValue(parsed, ns, dataScalars)
          extractNestedTables(parsed, ns, dataScalars, dataTables)
        }
      }
    } catch {
      // Non-fatal on individual malformed data file
    }
  }

  return { dataScalars, dataTables, requirements }
}
