// Local Sandbox Requirement Ledger Store (`working/data/requirements.json` or optional `.sqlite`/`.db`).
// Reuses pure schemas, stats & compliance matrix renderer from `@agentrouter-top/container-protocol`.
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  renderComplianceMatrixMarkdown,
  RequirementInputSchema,
  RequirementRecordSchema,
  RequirementsLedgerFileSchema,
  RequirementStatusSchema,
  summarizeRequirements,
  type RequirementInput,
  type RequirementRecord,
  type RequirementsLedgerFile,
  type RequirementStatus,
  type RequirementSummaryStats,
} from '@agentrouter-top/container-protocol'
import { resolveSafeSandboxFile, writeAtomicUtf8 } from '../doc-assembler-helpers.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import {
  isSqliteLedgerPath,
  loadRequirementsFromSqlite,
  saveRequirementsToSqlite,
} from './requirements-sqlite.ts'

export {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  renderComplianceMatrixMarkdown,
  RequirementInputSchema,
  RequirementRecordSchema,
  RequirementsLedgerFileSchema,
  RequirementStatusSchema,
  summarizeRequirements,
  type RequirementInput,
  type RequirementRecord,
  type RequirementsLedgerFile,
  type RequirementStatus,
  type RequirementSummaryStats,
}

export interface RequirementQueryFilter {
  reqId?: string
  reqIds?: readonly string[]
  mandatory?: boolean
  status?: RequirementStatus
  ownerModule?: string
  category?: string
  query?: string
}

export async function loadRequirementsLedger(
  sandboxDir: string,
  requirementsPath = DEFAULT_REQUIREMENTS_LEDGER_PATH,
): Promise<{ requirementsPath: string; exists: boolean; ledger: RequirementsLedgerFile }> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, requirementsPath)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        requirementsPath: cleanRel,
        exists: false,
        ledger: { version: 1, updatedAt: new Date().toISOString(), requirements: [] },
      }
    }
    throw err
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
    throw new Error(`Refusing unsafe symlink or escaped requirements ledger: ${cleanRel}`)
  }
  if (isSqliteLedgerPath(cleanRel)) {
    return { requirementsPath: cleanRel, exists: true, ledger: loadRequirementsFromSqlite(absPath) }
  }
  const raw = JSON.parse((await readFile(absPath, 'utf8')).replace(/^\uFEFF/, '')) as unknown
  const parsed = Array.isArray(raw)
    ? RequirementsLedgerFileSchema.parse({ version: 1, updatedAt: new Date().toISOString(), requirements: raw })
    : RequirementsLedgerFileSchema.parse(raw)
  return { requirementsPath: cleanRel, exists: true, ledger: parsed }
}

export async function saveRequirementsLedger(
  sandboxDir: string,
  requirementsPath: string,
  ledger: RequirementsLedgerFile,
): Promise<string> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, requirementsPath)
  try {
    const st = await lstat(absPath)
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe symlink or escaped requirements ledger: ${cleanRel}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  const normalized: RequirementsLedgerFile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    requirements: ledger.requirements,
  }
  if (isSqliteLedgerPath(cleanRel)) {
    await saveRequirementsToSqlite(absPath, normalized)
  } else {
    await writeAtomicUtf8(absPath, `${JSON.stringify(normalized, null, 2)}\n`)
  }
  return cleanRel
}

export function upsertRequirementsInLedger(
  ledger: RequirementsLedgerFile,
  rawInputs: readonly RequirementInput[],
): {
  ledger: RequirementsLedgerFile
  added: number
  updated: number
  unchanged: number
  records: RequirementRecord[]
} {
  const byId = new Map<string, RequirementRecord>(ledger.requirements.map((r) => [r.reqId, r]))
  const now = new Date().toISOString()
  let added = 0
  let updated = 0
  let unchanged = 0
  const touched: RequirementRecord[] = []

  for (const raw of rawInputs) {
    const inp = RequirementInputSchema.parse(raw)
    const prev = byId.get(inp.reqId)
    if (!prev) {
      if (!inp.sourceRef) {
        throw new Error(`sourceRef is required when inserting new requirement "${inp.reqId}"`)
      }
      const created = RequirementRecordSchema.parse({
        ...inp,
        sourceRef: inp.sourceRef,
        mandatory: inp.mandatory ?? false,
        status: inp.status ?? 'unmapped',
        updatedAt: now,
      })
      byId.set(created.reqId, created)
      touched.push(created)
      added += 1
      continue
    }

    const merged = RequirementRecordSchema.parse({
      ...prev,
      ...(inp.title !== undefined ? { title: inp.title } : {}),
      ...(inp.requirement !== undefined ? { requirement: inp.requirement } : {}),
      ...(inp.sourceRef !== undefined ? { sourceRef: inp.sourceRef } : {}),
      ...(inp.mandatory !== undefined ? { mandatory: inp.mandatory } : {}),
      ...(inp.weight !== undefined ? { weight: inp.weight } : {}),
      ...(inp.category !== undefined ? { category: inp.category } : {}),
      ...(inp.ownerModule !== undefined ? { ownerModule: inp.ownerModule } : {}),
      ...(inp.status !== undefined ? { status: inp.status } : {}),
      ...(inp.responseSummary !== undefined ? { responseSummary: inp.responseSummary } : {}),
      ...(inp.deviationNote !== undefined ? { deviationNote: inp.deviationNote } : {}),
      ...(inp.evidenceRef !== undefined ? { evidenceRef: inp.evidenceRef } : {}),
      ...(inp.keywords !== undefined ? { keywords: inp.keywords } : {}),
      updatedAt: prev.updatedAt,
    })

    if (JSON.stringify(merged) === JSON.stringify(prev)) {
      touched.push(prev)
      unchanged += 1
    } else {
      const next = { ...merged, updatedAt: now }
      byId.set(next.reqId, next)
      touched.push(next)
      updated += 1
    }
  }

  const sorted = [...byId.values()].sort((a, b) => {
    if (a.mandatory !== b.mandatory) return a.mandatory ? -1 : 1
    return a.reqId.localeCompare(b.reqId)
  })
  return {
    ledger: { version: 1, updatedAt: now, requirements: sorted },
    added,
    updated,
    unchanged,
    records: touched,
  }
}

export function queryRequirementsInLedger(
  ledger: RequirementsLedgerFile,
  filter: RequirementQueryFilter,
): RequirementRecord[] {
  const idSet = filter.reqIds ? new Set(filter.reqIds) : null
  const q = filter.query?.trim().toLowerCase() ?? ''
  return ledger.requirements.filter((r) => {
    if (filter.reqId && r.reqId !== filter.reqId) return false
    if (idSet && !idSet.has(r.reqId)) return false
    if (filter.mandatory !== undefined && r.mandatory !== filter.mandatory) return false
    if (filter.status && r.status !== filter.status) return false
    if (filter.ownerModule && r.ownerModule !== filter.ownerModule) return false
    if (filter.category && r.category !== filter.category) return false
    if (q) {
      const hay = [r.reqId, r.title, r.requirement, r.sourceRef, r.ownerModule, r.evidenceRef, r.responseSummary]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

export function deleteRequirementFromLedger(
  ledger: RequirementsLedgerFile,
  reqId: string,
): { ledger: RequirementsLedgerFile; deleted: boolean } {
  const next = ledger.requirements.filter((r) => r.reqId !== reqId)
  return {
    ledger: { version: 1, updatedAt: new Date().toISOString(), requirements: next },
    deleted: next.length !== ledger.requirements.length,
  }
}
