// Provenance-Backed Project Facts Ledger Storage & Flat-Facts Interop (`facts-ledger/store.ts`).
// Provides atomic JSON persistence with serialized in-process mutex + cross-process lockfile,
// bounded 10-revision value history, querying, and 100% compatible `facts.json` export for
// `doc-project.json` (`factsFiles`) + `doc_assemble` + `doc_ci`.
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'
import { DOC_PROJECT_FILENAME } from '../doc-engineering-types.ts'
import { renameFileWithRetry } from '../fetch-cache.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
export { withFactsLedgerLock } from './lock.ts'

export const DEFAULT_FACTS_LEDGER_PATH = 'facts-ledger.json'
export const DEFAULT_FLAT_FACTS_PATH = 'facts.json'
const MAX_HISTORY_REVISIONS = 10
export const FactAuthoritySchema = z.enum([
  'official_issued',
  'client_confirmed',
  'working_assumption',
])
export type FactAuthority = z.infer<typeof FactAuthoritySchema>

export const FactSourceSchema = z.object({
  fileId: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(512).optional(),
  locator: z.string().trim().min(1).max(120).optional(),
  quote: z.string().max(200).optional(),
})
export type FactSource = z.infer<typeof FactSourceSchema>

export const FactHistoryEntrySchema = z.object({
  previousValue: z.string(),
  changedAt: z.string(),
  previousAuthority: FactAuthoritySchema.optional(),
  previousSource: FactSourceSchema.optional(),
  notes: z.string().max(500).optional(),
})
export type FactHistoryEntry = z.infer<typeof FactHistoryEntrySchema>

export const FactRecordSchema = z.object({
  key: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(160).optional(),
  value: z.string().trim().min(1).max(500),
  unit: z.string().trim().min(1).max(40).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  aliases: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  authority: FactAuthoritySchema.default('working_assumption'),
  source: FactSourceSchema.default({}),
  updatedAt: z.string(),
  notes: z.string().max(500).optional(),
  history: z.array(FactHistoryEntrySchema).max(MAX_HISTORY_REVISIONS).optional(),
})
export type FactRecord = z.infer<typeof FactRecordSchema>

export const FactInputSchema = z.object({
  key: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(160).optional(),
  value: z.string().trim().min(1).max(500),
  unit: z.string().trim().min(1).max(40).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  aliases: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  // Optional on input so partial updates preserve existing authority instead of silently downgrading.
  authority: FactAuthoritySchema.optional(),
  source: FactSourceSchema.optional(),
  notes: z.string().max(500).optional(),
})
export type FactInput = z.input<typeof FactInputSchema>

export const FactsLedgerFileSchema = z.object({
  version: z.literal(1).default(1),
  updatedAt: z.string(),
  facts: z.array(FactRecordSchema).default([]),
})
export type FactsLedgerFile = z.infer<typeof FactsLedgerFileSchema>

export interface FactQueryFilter {
  key?: string
  keys?: readonly string[]
  category?: string
  authority?: FactAuthority
  query?: string
}

export interface ExportFlatFactsResult {
  outputPath: string
  factCount: number
  facts: Record<string, string>
  docProjectCompatibility: {
    exists: boolean
    projectConfigPath: string
    referencedInFactsFiles: boolean
    updated: boolean
  }
}

async function writeAtomicJson(absPath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await renameFileWithRetry(tmpPath, absPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function loadFactsLedger(
  sandboxDir: string,
  ledgerPath = DEFAULT_FACTS_LEDGER_PATH,
): Promise<{ ledgerPath: string; exists: boolean; ledger: FactsLedgerFile }> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, ledgerPath)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        ledgerPath: cleanRel,
        exists: false,
        ledger: { version: 1, updatedAt: new Date().toISOString(), facts: [] },
      }
    }
    throw err
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
    throw new Error(`Refusing unsafe symlink or escaped ledger file: ${cleanRel}`)
  }
  const raw = JSON.parse(await readFile(absPath, 'utf8')) as unknown
  return {
    ledgerPath: cleanRel,
    exists: true,
    ledger: FactsLedgerFileSchema.parse(raw),
  }
}

export async function saveFactsLedger(
  sandboxDir: string,
  ledgerPath: string,
  ledger: FactsLedgerFile,
): Promise<string> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, ledgerPath)
  const toSave: FactsLedgerFile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    facts: ledger.facts,
  }
  await writeAtomicJson(absPath, toSave)
  return cleanRel
}

export function upsertFactsInLedger(
  ledger: FactsLedgerFile,
  rawInputs: readonly FactInput[],
): {
  ledger: FactsLedgerFile
  added: string[]
  updated: string[]
  unchanged: string[]
  records: FactRecord[]
} {
  const now = new Date().toISOString()
  const byKey = new Map<string, FactRecord>()
  for (const rec of ledger.facts) byKey.set(rec.key, rec)

  const added: string[] = []
  const updated: string[] = []
  const unchanged: string[] = []
  const touched: FactRecord[] = []

  for (const rawInput of rawInputs) {
    const parsed = FactInputSchema.parse(rawInput)
    const existing = byKey.get(parsed.key)
    const cleanSource: FactSource = {
      ...(parsed.source ?? existing?.source ?? {}),
    }
    if (cleanSource.quote && cleanSource.quote.length > 200) {
      cleanSource.quote = cleanSource.quote.slice(0, 200)
    }

    if (!existing) {
      const created: FactRecord = {
        key: parsed.key,
        ...(parsed.label ? { label: parsed.label } : {}),
        value: parsed.value,
        ...(parsed.unit ? { unit: parsed.unit } : {}),
        ...(parsed.category ? { category: parsed.category } : {}),
        ...(parsed.aliases && parsed.aliases.length > 0 ? { aliases: [...new Set(parsed.aliases)] } : {}),
        authority: parsed.authority ?? 'working_assumption',
        source: cleanSource,
        updatedAt: now,
        ...(parsed.notes ? { notes: parsed.notes } : {}),
      }
      byKey.set(created.key, created)
      added.push(created.key)
      touched.push(created)
      continue
    }

    const valueChanged = existing.value !== parsed.value
    let nextHistory = existing.history ? [...existing.history] : []
    if (valueChanged) {
      nextHistory.unshift({
        previousValue: existing.value,
        changedAt: now,
        previousAuthority: existing.authority,
        previousSource: existing.source,
        ...(existing.notes ? { notes: existing.notes } : {}),
      })
      if (nextHistory.length > MAX_HISTORY_REVISIONS) {
        nextHistory = nextHistory.slice(0, MAX_HISTORY_REVISIONS)
      }
    }

    const nextRecord: FactRecord = {
      key: parsed.key,
      ...(parsed.label ?? existing.label ? { label: parsed.label ?? existing.label } : {}),
      value: parsed.value,
      ...(parsed.unit ?? existing.unit ? { unit: parsed.unit ?? existing.unit } : {}),
      ...(parsed.category ?? existing.category ? { category: parsed.category ?? existing.category } : {}),
      ...(parsed.aliases
        ? parsed.aliases.length > 0
          ? { aliases: [...new Set(parsed.aliases)] }
          : {}
        : existing.aliases
          ? { aliases: existing.aliases }
          : {}),
      authority: parsed.authority ?? existing.authority,
      source: cleanSource,
      updatedAt: now,
      ...(parsed.notes !== undefined ? { notes: parsed.notes } : existing.notes ? { notes: existing.notes } : {}),
      ...(nextHistory.length > 0 ? { history: nextHistory } : {}),
    }

    const metadataChanged =
      valueChanged ||
      existing.label !== nextRecord.label ||
      existing.unit !== nextRecord.unit ||
      existing.category !== nextRecord.category ||
      existing.authority !== nextRecord.authority ||
      existing.notes !== nextRecord.notes ||
      JSON.stringify(existing.aliases ?? []) !== JSON.stringify(nextRecord.aliases ?? []) ||
      JSON.stringify(existing.source) !== JSON.stringify(nextRecord.source)

    byKey.set(nextRecord.key, nextRecord)
    if (metadataChanged) updated.push(nextRecord.key)
    else unchanged.push(nextRecord.key)
    touched.push(nextRecord)
  }

  return {
    ledger: {
      version: 1,
      updatedAt: now,
      facts: [...byKey.values()],
    },
    added,
    updated,
    unchanged,
    records: touched,
  }
}

export function queryFactsInLedger(
  ledger: FactsLedgerFile,
  filter: FactQueryFilter,
): FactRecord[] {
  const keySet = filter.keys && filter.keys.length > 0 ? new Set(filter.keys) : null
  const needle = filter.query?.trim().toLowerCase() ?? ''

  return ledger.facts.filter((rec) => {
    if (filter.key && rec.key !== filter.key) return false
    if (keySet && !keySet.has(rec.key)) return false
    if (filter.category && rec.category !== filter.category) return false
    if (filter.authority && rec.authority !== filter.authority) return false
    if (needle) {
      const hay = [
        rec.key,
        rec.label ?? '',
        rec.value,
        rec.category ?? '',
        rec.notes ?? '',
        rec.source.path ?? '',
        ...(rec.aliases ?? []),
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(needle)) return false
    }
    return true
  })
}

export function deleteFactFromLedger(
  ledger: FactsLedgerFile,
  key: string,
): { ledger: FactsLedgerFile; deleted: boolean; previous: FactRecord | null } {
  const idx = ledger.facts.findIndex((f) => f.key === key)
  if (idx === -1) return { ledger, deleted: false, previous: null }
  const previous = ledger.facts[idx]!
  const nextFacts = [...ledger.facts.slice(0, idx), ...ledger.facts.slice(idx + 1)]
  return {
    ledger: { version: 1, updatedAt: new Date().toISOString(), facts: nextFacts },
    deleted: true,
    previous,
  }
}

export async function exportFlatFactsFile(
  sandboxDir: string,
  ledger: FactsLedgerFile,
  outputPath = DEFAULT_FLAT_FACTS_PATH,
  options?: { projectConfigPath?: string; ensureDocProjectLinked?: boolean },
): Promise<ExportFlatFactsResult> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, outputPath)

  const flat: Record<string, string> = {}
  for (const rec of ledger.facts) {
    flat[rec.key] = rec.value
  }
  await writeAtomicJson(absPath, flat)

  const projectConfigRel = options?.projectConfigPath ?? DOC_PROJECT_FILENAME
  const docProjectCompatibility = {
    exists: false,
    projectConfigPath: projectConfigRel,
    referencedInFactsFiles: false,
    updated: false,
  }

  try {
    const { cleanRel: cfgRel, absPath: cfgAbs } = await resolveSafeSandboxFile(root, projectConfigRel)
    docProjectCompatibility.projectConfigPath = cfgRel
    const st = await lstat(cfgAbs)
    if (!st.isSymbolicLink() && (await isPathSafelyInsideRoot(root, cfgAbs))) {
      docProjectCompatibility.exists = true
      const cfgRaw = JSON.parse(await readFile(cfgAbs, 'utf8')) as Record<string, unknown>
      const existingList = Array.isArray(cfgRaw.factsFiles)
        ? cfgRaw.factsFiles.filter((x): x is string => typeof x === 'string')
        : []
      const normalizedOut = cleanRel.replace(/\\/g, '/')
      const alreadyLinked = existingList.some((p) => p.replace(/\\/g, '/') === normalizedOut)
      if (alreadyLinked) {
        docProjectCompatibility.referencedInFactsFiles = true
      } else if (options?.ensureDocProjectLinked) {
        cfgRaw.factsFiles = [...existingList, normalizedOut]
        await writeAtomicJson(cfgAbs, cfgRaw)
        docProjectCompatibility.referencedInFactsFiles = true
        docProjectCompatibility.updated = true
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  return {
    outputPath: cleanRel,
    factCount: Object.keys(flat).length,
    facts: flat,
    docProjectCompatibility,
  }
}
