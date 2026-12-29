// Optional Node 24+ built-in `node:sqlite` storage backend for `.sqlite`/`.db` requirement ledgers.
// Zero third-party npm dependencies; transactional writes and read-only loads.
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  RequirementRecordSchema,
  type RequirementRecord,
  type RequirementsLedgerFile,
  type RequirementStatus,
} from '@agentrouter-top/container-protocol'

export function isSqliteLedgerPath(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase()
  return ext === '.sqlite' || ext === '.db' || ext === '.sqlite3'
}

function ensureRequirementsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS requirements (
      req_id TEXT PRIMARY KEY,
      title TEXT,
      requirement TEXT,
      source_ref TEXT NOT NULL,
      mandatory INTEGER NOT NULL DEFAULT 0,
      weight REAL,
      category TEXT,
      owner_module TEXT,
      status TEXT NOT NULL DEFAULT 'unmapped',
      response_summary TEXT,
      deviation_note TEXT,
      evidence_ref TEXT,
      keywords_json TEXT,
      updated_at TEXT NOT NULL
    )
  `)
}

export function loadRequirementsFromSqlite(absPath: string): RequirementsLedgerFile {
  const db = new DatabaseSync(absPath, { readOnly: true })
  try {
    const tbl = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='requirements'")
      .get()
    if (!tbl) {
      return { version: 1, updatedAt: new Date().toISOString(), requirements: [] }
    }
    const rows = db
      .prepare('SELECT * FROM requirements ORDER BY mandatory DESC, req_id ASC')
      .all() as Array<Record<string, unknown>>
    const records: RequirementRecord[] = rows.map((r) =>
      RequirementRecordSchema.parse({
        reqId: String(r.req_id ?? ''),
        ...(typeof r.title === 'string' && r.title ? { title: r.title } : {}),
        ...(typeof r.requirement === 'string' && r.requirement ? { requirement: r.requirement } : {}),
        sourceRef: String(r.source_ref ?? 'unspecified'),
        mandatory: Boolean(r.mandatory),
        ...(typeof r.weight === 'number' ? { weight: r.weight } : {}),
        ...(typeof r.category === 'string' && r.category ? { category: r.category } : {}),
        ...(typeof r.owner_module === 'string' && r.owner_module ? { ownerModule: r.owner_module } : {}),
        status: (typeof r.status === 'string' ? r.status : 'unmapped') as RequirementStatus,
        ...(typeof r.response_summary === 'string' && r.response_summary
          ? { responseSummary: r.response_summary }
          : {}),
        ...(typeof r.deviation_note === 'string' && r.deviation_note
          ? { deviationNote: r.deviation_note }
          : {}),
        ...(typeof r.evidence_ref === 'string' && r.evidence_ref ? { evidenceRef: r.evidence_ref } : {}),
        ...(typeof r.keywords_json === 'string' && r.keywords_json
          ? { keywords: JSON.parse(r.keywords_json) as string[] }
          : {}),
        updatedAt: typeof r.updated_at === 'string' ? r.updated_at : new Date().toISOString(),
      }),
    )
    const latest = records.reduce((acc, r) => (r.updatedAt > acc ? r.updatedAt : acc), '')
    return { version: 1, updatedAt: latest || new Date().toISOString(), requirements: records }
  } finally {
    db.close()
  }
}

export async function saveRequirementsToSqlite(
  absPath: string,
  ledger: RequirementsLedgerFile,
): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const db = new DatabaseSync(absPath)
  try {
    ensureRequirementsTable(db)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM requirements')
      const stmt = db.prepare(`
        INSERT INTO requirements (
          req_id, title, requirement, source_ref, mandatory, weight, category,
          owner_module, status, response_summary, deviation_note, evidence_ref, keywords_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const r of ledger.requirements) {
        stmt.run(
          r.reqId,
          r.title ?? null,
          r.requirement ?? null,
          r.sourceRef,
          r.mandatory ? 1 : 0,
          r.weight ?? null,
          r.category ?? null,
          r.ownerModule ?? null,
          r.status,
          r.responseSummary ?? null,
          r.deviationNote ?? null,
          r.evidenceRef ?? null,
          r.keywords ? JSON.stringify(r.keywords) : null,
          r.updatedAt,
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } finally {
    db.close()
  }
}
