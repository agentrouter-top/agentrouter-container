// Local Sandbox Structured Data Source Binding (`working/data/*.{json,csv}` + read-only `node:sqlite`),
// canonical `master_doc.yaml` reader (aligning local `doc_assemble` with Cloud `MasterDocCompilerDomain`),
// and recursive JSON diagram data-token interpolation.
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  COMPLIANCE_MATRIX_TOKEN_RE,
  DATA_TABLE_TOKEN_RE,
  DATA_TOKEN_RE,
  FACT_TOKEN_SCAN_RE,
  parseCsvTable,
  renderMarkdownDataTable,
  scanUnresolvedDataLinks,
  type DocAssembleDataSourceRecord,
  type DocDataSource,
  type DocProjectConfig,
  type StructuredDataTable,
} from '@agentrouter-top/container-protocol'
import {
  flattenFactObject,
  resolveSafeSandboxFile,
  sha256Hex,
} from './doc-assembler-helpers.ts'
import { isPathSafelyInsideRoot } from './path-safety.ts'

export {
  COMPLIANCE_MATRIX_TOKEN_RE,
  DATA_TABLE_TOKEN_RE,
  DATA_TOKEN_RE,
  parseCsvTable,
  renderMarkdownDataTable,
  scanUnresolvedDataLinks,
  type StructuredDataTable,
}

export const DEFAULT_WORKING_DATA_DIR = 'working/data'
const MAX_DATA_FILE_BYTES = 2 * 1024 * 1024
const MAX_SQLITE_ROWS = 500
const MASTER_DOC_CANDIDATES = ['working/master_doc.yaml', 'master_doc.yaml', 'deliverables/master_doc.yaml']

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_SQL_VERB_RE =
  /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|LOAD_EXTENSION)\b/i

export interface LoadedSandboxDataBindings {
  scalars: Map<string, string>
  tables: Map<string, StructuredDataTable>
  sources: DocAssembleDataSourceRecord[]
}

/** Strict single-statement read-only SELECT validator for SQLite query snapshots. */
export function assertSafeReadOnlySelectSql(rawSql: string): string {
  const stripped = rawSql
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
    .replace(/;+\s*$/, '')
  if (!stripped) throw new Error('SQLite snapshot query cannot be empty')
  if (stripped.includes(';')) {
    throw new Error('SQLite snapshot query must be a single SELECT statement (no stacked statements)')
  }
  if (!/^(?:SELECT|WITH)\b/i.test(stripped)) {
    throw new Error('SQLite snapshot query must start with SELECT or WITH')
  }
  if (FORBIDDEN_SQL_VERB_RE.test(stripped)) {
    throw new Error('SQLite snapshot query contains a disallowed non-read-only SQL keyword')
  }
  return stripped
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
  scalars: Map<string, string>,
  tables: Map<string, StructuredDataTable>,
): number {
  tables.set(tableKey, table)
  scalars.set(`${tableKey}._count`, String(table.rows.length))
  if (table.rows.length === 1) {
    for (const [k, v] of Object.entries(table.rows[0]!)) scalars.set(`${tableKey}.${k}`, v)
  }
  for (let i = 0; i < table.rows.length; i += 1) {
    for (const [k, v] of Object.entries(table.rows[i]!)) scalars.set(`${tableKey}.${i}.${k}`, v)
  }
  const lower = table.columns.map((c) => c.toLowerCase())
  const keyIdx = lower.findIndex((c) => c === 'key' || c === 'id')
  const valIdx = lower.findIndex((c) => c === 'value' || c === 'val')
  if (keyIdx !== -1 && valIdx !== -1) {
    const kCol = table.columns[keyIdx]!
    const vCol = table.columns[valIdx]!
    for (const r of table.rows) {
      const k = r[kCol]?.trim()
      if (k) scalars.set(`${tableKey}.${k}`, r[vCol] ?? '')
    }
  }
  return 1
}

function extractNestedTables(
  obj: unknown,
  prefix: string,
  scalars: Map<string, string>,
  tables: Map<string, StructuredDataTable>,
): number {
  if (isObjectRowArray(obj)) {
    return registerTableAndScalars(prefix, toTableFromObjects(obj), scalars, tables)
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 0
  let count = 0
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue
    count += extractNestedTables(v, prefix ? `${prefix}.${k}` : k, scalars, tables)
  }
  return count
}

async function readSafeDataBuffer(
  sandboxRoot: string,
  relPath: string,
): Promise<{ cleanRel: string; absPath: string; buf: Buffer }> {
  const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, relPath)
  const st = await lstat(absPath)
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
    throw new Error(`Refusing unsafe symlink or escaped data source: ${cleanRel}`)
  }
  if (!st.isFile()) throw new Error(`Data source must be a regular file: ${cleanRel}`)
  if (st.size > MAX_DATA_FILE_BYTES) {
    throw new Error(`Data source exceeds ${MAX_DATA_FILE_BYTES} bytes limit: ${cleanRel}`)
  }
  return { cleanRel, absPath, buf: await readFile(absPath) }
}

function namespaceFromRelPath(relPath: string): string {
  const base = path.basename(relPath, path.extname(relPath))
  return base.replace(/[^a-zA-Z0-9_.\-\u4e00-\u9fff]+/g, '_') || 'data'
}

export async function loadSandboxDataBindings(opts: {
  sandboxRoot: string
  dataFiles?: readonly string[]
  dataSources?: readonly DocDataSource[]
  autoDiscoverWorkingData?: boolean
}): Promise<LoadedSandboxDataBindings> {
  const scalars = new Map<string, string>()
  const tables = new Map<string, StructuredDataTable>()
  const sources: DocAssembleDataSourceRecord[] = []
  const loadedKeys = new Set<string>()
  const queue: DocDataSource[] = []

  if (opts.autoDiscoverWorkingData !== false) {
    const dataDirAbs = path.resolve(opts.sandboxRoot, DEFAULT_WORKING_DATA_DIR)
    try {
      const st = await lstat(dataDirAbs)
      if (!st.isSymbolicLink() && st.isDirectory() && (await isPathSafelyInsideRoot(opts.sandboxRoot, dataDirAbs))) {
        const entries = (await readdir(dataDirAbs, { withFileTypes: true })).sort((a, b) =>
          a.name.localeCompare(b.name),
        )
        for (const entry of entries) {
          if (entry.isSymbolicLink() || !entry.isFile() || entry.name.startsWith('.')) continue
          const lower = entry.name.toLowerCase()
          if (lower === 'requirements.json') continue
          const ext = path.extname(lower)
          if (ext !== '.json' && ext !== '.csv') continue
          const rel = `${DEFAULT_WORKING_DATA_DIR}/${entry.name}`
          queue.push({ namespace: namespaceFromRelPath(rel), type: ext === '.csv' ? 'csv' : 'json', path: rel })
        }
      }
    } catch {
      // No working/data dir — normal for non-data projects
    }
  }

  for (const rel of opts.dataFiles ?? []) {
    const ext = path.extname(rel).toLowerCase()
    const type: DocDataSource['type'] =
      ext === '.csv' ? 'csv' : ext === '.sqlite' || ext === '.db' ? 'sqlite' : 'json'
    queue.push({ namespace: namespaceFromRelPath(rel), type, path: rel })
  }
  for (const ds of opts.dataSources ?? []) queue.push(ds)

  for (const item of queue) {
    const dedupe = `${item.type}:${item.namespace}:${item.path.replace(/\\/g, '/')}`
    if (loadedKeys.has(dedupe)) continue
    loadedKeys.add(dedupe)

    const { cleanRel, absPath, buf } = await readSafeDataBuffer(opts.sandboxRoot, item.path)
    const fileSha = sha256Hex(buf)
    const beforeKeys = scalars.size
    let tablesLoaded = 0

    if (item.type === 'json') {
      const parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')) as unknown
      if (isObjectRowArray(parsed)) {
        tablesLoaded += registerTableAndScalars(item.namespace, toTableFromObjects(parsed), scalars, tables)
      } else {
        flattenFactObject(parsed, item.namespace, scalars)
        tablesLoaded += extractNestedTables(parsed, item.namespace, scalars, tables)
      }
    } else if (item.type === 'csv') {
      tablesLoaded += registerTableAndScalars(item.namespace, parseCsvTable(buf.toString('utf8')), scalars, tables)
    } else if (item.type === 'sqlite') {
      const queries = item.queries ?? {}
      const db = new DatabaseSync(absPath, { readOnly: true })
      try {
        for (const [qName, sql] of Object.entries(queries)) {
          const safeSql = assertSafeReadOnlySelectSql(sql)
          const rawRows = db.prepare(safeSql).all() as Array<Record<string, unknown>>
          const tbl = toTableFromObjects(rawRows.slice(0, MAX_SQLITE_ROWS))
          tablesLoaded += registerTableAndScalars(`${item.namespace}.${qName}`, tbl, scalars, tables)
        }
      } finally {
        db.close()
      }
    }

    sources.push({
      namespace: item.namespace,
      path: cleanRel,
      type: item.type,
      sha256: fileSha,
      keysLoaded: scalars.size - beforeKeys,
      tablesLoaded,
    })
  }

  return { scalars, tables, sources }
}

/** Recursively interpolate `{{fact.*}}` and `{{data.*}}` inside parsed JSON objects (e.g., diagram specs). */
export function interpolateJsonDataTokens(
  value: unknown,
  facts: ReadonlyMap<string, string>,
  dataScalars: ReadonlyMap<string, string>,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    let changed = false
    let next = value.replace(
      new RegExp(FACT_TOKEN_SCAN_RE.source, FACT_TOKEN_SCAN_RE.flags),
      (full, key: string) => {
        if (!facts.has(key)) return full
        changed = true
        return facts.get(key)!
      },
    )
    next = next.replace(new RegExp(DATA_TOKEN_RE.source, DATA_TOKEN_RE.flags), (full, key: string) => {
      if (!dataScalars.has(key)) return full
      changed = true
      return dataScalars.get(key)!
    })
    return { value: next, changed }
  }
  if (Array.isArray(value)) {
    let anyChanged = false
    const mapped = value.map((item) => {
      const r = interpolateJsonDataTokens(item, facts, dataScalars)
      if (r.changed) anyChanged = true
      return r.value
    })
    return { value: anyChanged ? mapped : value, changed: anyChanged }
  }
  if (value && typeof value === 'object') {
    let anyChanged = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue
      const r = interpolateJsonDataTokens(v, facts, dataScalars)
      if (r.changed) anyChanged = true
      out[k] = r.value
    }
    return { value: anyChanged ? out : value, changed: anyChanged }
  }
  return { value, changed: false }
}

/**
 * Lightweight zero-dep reader for canonical `master_doc.yaml` manifests inside a local sandbox,
 * so `container_doc_assemble` seamlessly uses the same `master_doc.yaml` contract as Cloud `MasterDocCompilerDomain`.
 */
export async function loadMasterDocYamlAsProjectConfig(
  sandboxRoot: string,
  explicitPath?: string,
): Promise<{ path: string; config: DocProjectConfig } | null> {
  const candidates = explicitPath ? [explicitPath] : MASTER_DOC_CANDIDATES
  for (const rel of candidates) {
    let resolved
    try {
      resolved = await resolveSafeSandboxFile(sandboxRoot, rel)
      const st = await lstat(resolved.absPath)
      if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, resolved.absPath)) || !st.isFile()) {
        continue
      }
    } catch {
      continue
    }
    const raw = (await readFile(resolved.absPath, 'utf8')).replace(/^\uFEFF/, '')
    const baseDir = path.posix.dirname(resolved.cleanRel)
    const resolveRelToManifest = (p: string) => {
      const clean = p.replace(/\\/g, '/').replace(/^\/+/, '').trim()
      if (/^(?:working|deliverables|inputs)\//i.test(clean) || baseDir === '.') return clean
      return path.posix.normalize(`${baseDir}/${clean}`)
    }

    let title: string | undefined
    const factsFiles: string[] = []
    const sources: DocProjectConfig['sources'] = []
    let activeList: 'facts' | 'sections' | null = null
    let pendingSec: { id?: string; title?: string; path?: string } | null = null
    const flushSec = () => {
      if (pendingSec?.path) {
        sources.push({
          id: pendingSec.id,
          title: pendingSec.title,
          path: resolveRelToManifest(pendingSec.path),
          kind: 'chapter',
          optional: false,
        })
      }
      pendingSec = null
    }

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.replace(/\s+#.*$/, '')
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const topKv = line.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/)
      if (topKv) {
        flushSec()
        const [, k, vRaw] = topKv
        const v = (vRaw ?? '').trim().replace(/^["']|["']$/g, '')
        if (k === 'title' && v) title = v
        if (k === 'facts_import' || k === 'factsImport') {
          activeList = 'facts'
          if (v && !v.startsWith('[')) factsFiles.push(resolveRelToManifest(v))
        } else if (k === 'sections' || k === 'modules') {
          activeList = 'sections'
        } else {
          activeList = null
        }
        continue
      }
      if (activeList === 'facts') {
        const m = trimmed.match(/^-\s+(?:(?:path|file)\s*:\s*)?["']?([^"']+)["']?$/)
        if (m?.[1]) factsFiles.push(resolveRelToManifest(m[1]))
      } else if (activeList === 'sections') {
        const itemInline = trimmed.match(/^-\s+([a-zA-Z0-9_]+)\s*:\s*(.+)$/)
        if (itemInline) {
          flushSec()
          pendingSec = {}
          const k = itemInline[1]!
          const v = itemInline[2]!.trim().replace(/^["']|["']$/g, '')
          if (k === 'path' || k === 'file' || k === 'src') pendingSec.path = v
          else if (k === 'title' || k === 'label') pendingSec.title = v
          else if (k === 'id' || k === 'moduleId' || k === 'module_id') pendingSec.id = v
        } else if (trimmed.startsWith('- ')) {
          flushSec()
          const v = trimmed.slice(2).trim().replace(/^["']|["']$/g, '')
          if (v) sources.push({ path: resolveRelToManifest(v), kind: 'chapter', optional: false })
        } else if (pendingSec) {
          const kv = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*(.+)$/)
          if (kv) {
            const k = kv[1]!
            const v = kv[2]!.trim().replace(/^["']|["']$/g, '')
            if (k === 'path' || k === 'file' || k === 'src') pendingSec.path = v
            else if (k === 'title' || k === 'label') pendingSec.title = v
            else if (k === 'id' || k === 'moduleId' || k === 'module_id') pendingSec.id = v
          }
        }
      }
    }
    flushSec()
    if (sources.length === 0) return null
    return {
      path: resolved.cleanRel,
      config: {
        version: 1,
        ...(title ? { title } : {}),
        facts: {},
        factsFiles,
        dataFiles: [],
        dataSources: [],
        sources,
      },
    }
  }
  return null
}
