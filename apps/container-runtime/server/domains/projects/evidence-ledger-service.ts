// Read-Only Project Evidence Ledger Service (`evidence-ledger-service.ts`).
// Resolves project SSOT facts (`facts-ledger.json` + flat `facts.json`) and Personal Vault
// read-only links (`vault-links.json`) with strict customer auth and graceful empty states.
import type { z } from 'zod'
import {
  DOC_CI_LEGACY_FILENAME, DOC_CI_PRIMARY_FILENAME, DOC_PROJECT_FILENAME,
  DocCiFileConfigSchema, DocProjectFileSchema, VAULT_LINKS_FILENAME,
  VaultLinksFileSchema, type VaultLinksFile,
} from '@agentrouter-top/container-protocol'
import type { ContainerStore, ProjectAccessContext } from '../../store.ts'
import {
  canonicalAreaPath, findRowByCandidatePaths, listActiveProjectSandboxRows,
  normalizePosix, readRowTextUtf8, type ProjectSandboxRow,
} from './doc-governance-loader.ts'
import {
  MAX_EVIDENCE_FACTS, MAX_EVIDENCE_JSON_BYTES, MAX_EVIDENCE_VAULT_LINKS,
  RawFactsLedgerFileSchema, type EvidenceFactItem, type EvidenceFactSource,
  type EvidenceVaultLinkItem, type ProjectEvidenceLedgerSnapshot,
  type RawFactRecordSchema, type RawFactSourceSchema,
} from './evidence-ledger-types.ts'

export type {
  EvidenceFactAuthority, EvidenceFactHistoryItem, EvidenceFactItem,
  EvidenceFactSource, EvidenceVaultLinkItem, ProjectEvidenceLedgerSnapshot,
} from './evidence-ledger-types.ts'

async function readJsonFromRow(
  store: ContainerStore, row: ProjectSandboxRow, warnings: string[], label: string,
): Promise<unknown | null> {
  if (row.bytes > MAX_EVIDENCE_JSON_BYTES) {
    warnings.push(`${label} 文件体积过大，已跳过自动解析`)
    return null
  }
  try {
    return JSON.parse(await readRowTextUtf8(store, row)) as unknown
  } catch {
    warnings.push(`${label} 解析失败，已忽略异常内容`)
    return null
  }
}

async function tryReadJsonSilent(store: ContainerStore, row: ProjectSandboxRow | null): Promise<unknown | null> {
  if (!row || row.bytes > MAX_EVIDENCE_JSON_BYTES) return null
  try { return JSON.parse(await readRowTextUtf8(store, row)) as unknown } catch { return null }
}

function resolveFactSource(
  rows: readonly ProjectSandboxRow[],
  source: z.infer<typeof RawFactSourceSchema> | undefined,
): EvidenceFactSource {
  const out: EvidenceFactSource = {}
  const cleanPath = source?.path ? normalizePosix(source.path) : ''
  let matched = source?.fileId ? rows.find((r) => r.id === source.fileId) ?? null : null
  if (source?.fileId) out.fileId = source.fileId
  if (!matched && cleanPath) {
    matched = findRowByCandidatePaths(rows, [cleanPath, `inputs/${cleanPath}`, `working/${cleanPath}`, `deliverables/${cleanPath}`])
  }
  if (matched) {
    out.fileId = out.fileId ?? matched.id
    out.area = matched.area
    out.path = cleanPath || canonicalAreaPath(matched.area, matched.path)
  } else if (cleanPath) {
    out.path = cleanPath
  }
  if (source?.locator) out.locator = source.locator
  if (source?.quote) out.quote = source.quote
  return out
}

function pushStructuredFacts(
  target: EvidenceFactItem[],
  seenKeys: Set<string>,
  rawFacts: readonly z.infer<typeof RawFactRecordSchema>[],
  rows: readonly ProjectSandboxRow[],
  origin: 'facts_ledger' | 'flat_facts',
  fallbackUpdatedAt: string | null,
): void {
  for (const rec of rawFacts) {
    const normKey = rec.key.toLowerCase()
    if (seenKeys.has(normKey)) continue
    seenKeys.add(normKey)
    const history = (rec.history ?? []).map((e) => ({
      previousValue: e.previousValue,
      changedAt: e.changedAt,
      ...(e.previousAuthority ? { previousAuthority: e.previousAuthority } : {}),
      ...(e.notes ? { notes: e.notes } : {}),
    }))
    target.push({
      key: rec.key,
      ...(rec.label ? { label: rec.label } : {}),
      value: rec.value,
      ...(rec.unit ? { unit: rec.unit } : {}),
      ...(rec.category ? { category: rec.category } : {}),
      authority: rec.authority,
      origin,
      source: resolveFactSource(rows, rec.source),
      updatedAt: rec.updatedAt ?? fallbackUpdatedAt,
      ...(rec.notes ? { notes: rec.notes } : {}),
      historyCount: history.length,
      history,
    })
  }
}

function mergeFlatFactsObject(
  target: EvidenceFactItem[], seenKeys: Set<string>, rawObj: Record<string, unknown>,
  rows: readonly ProjectSandboxRow[], sourceRow: ProjectSandboxRow | null, sourcePathLabel: string,
): void {
  if (Array.isArray(rawObj.facts)) {
    const parsed = RawFactsLedgerFileSchema.safeParse(rawObj)
    if (parsed.success) {
      pushStructuredFacts(target, seenKeys, parsed.data.facts, rows, 'flat_facts', parsed.data.updatedAt ?? sourceRow?.updatedAt ?? null)
      return
    }
  }
  for (const [k, rawVal] of Object.entries(rawObj)) {
    const key = k.trim()
    if (!key || key.length > 128 || seenKeys.has(key.toLowerCase())) continue
    if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') continue
    const value = String(rawVal).trim()
    if (!value || value.length > 500) continue
    seenKeys.add(key.toLowerCase())
    target.push({
      key, value, authority: 'working_assumption', origin: 'flat_facts',
      source: { ...(sourceRow ? { fileId: sourceRow.id, area: sourceRow.area } : {}), path: sourcePathLabel },
      updatedAt: sourceRow?.updatedAt ?? null, historyCount: 0, history: [],
    })
  }
}

function buildVaultLinksItems(vaultLinks: VaultLinksFile | null, rows: readonly ProjectSandboxRow[]): EvidenceVaultLinkItem[] {
  if (!vaultLinks) return []
  return vaultLinks.links.map((link) => {
    const snapRow = link.localSnapshotPath
      ? findRowByCandidatePaths(rows, [link.localSnapshotPath, `working/${link.localSnapshotPath}`, `inputs/${link.localSnapshotPath}`])
      : null
    const snapshotExists = link.localSnapshotPath ? Boolean(snapRow) : true
    const snapshotShaMatches =
      link.localSnapshotPath && link.sha256
        ? Boolean(snapRow && snapRow.sha256.toLowerCase() === link.sha256.toLowerCase())
        : null
    return {
      id: link.id, title: link.title, vaultScope: link.vaultScope,
      ...(link.vaultFileId ? { vaultFileId: link.vaultFileId } : {}),
      ...(link.vaultPath ? { vaultPath: link.vaultPath } : {}),
      ...(link.version ? { version: link.version } : {}),
      authority: link.authority, readOnly: link.readOnly,
      ...(link.localSnapshotPath ? { localSnapshotPath: link.localSnapshotPath } : {}),
      ...(snapRow ? { snapshotFileId: snapRow.id } : {}),
      snapshotExists, snapshotShaMatches,
      ...(link.excerpt ? { excerpt: link.excerpt } : {}),
      ...(link.notes ? { notes: link.notes } : {}),
    }
  })
}

export async function getProjectEvidenceLedger(
  store: ContainerStore,
  projectId: string,
  access: ProjectAccessContext,
): Promise<ProjectEvidenceLedgerSnapshot> {
  const project = await store.getProjectOrThrow(projectId, access)
  const rows = await listActiveProjectSandboxRows(store, project.id)
  const warnings: string[] = []

  const docCiRow = findRowByCandidatePaths(rows, [
    `working/${DOC_CI_PRIMARY_FILENAME}`, DOC_CI_PRIMARY_FILENAME,
    `working/${DOC_CI_LEGACY_FILENAME}`, DOC_CI_LEGACY_FILENAME,
  ])
  const docCi = DocCiFileConfigSchema.safeParse(await tryReadJsonSilent(store, docCiRow))
  const docCiVaultPath = docCi.success ? docCi.data.vaultLinksPath ?? null : null
  const docCiProjectPath = docCi.success ? docCi.data.projectConfigPath ?? null : null

  const docProjectRow = findRowByCandidatePaths(rows, [
    ...(docCiProjectPath ? [docCiProjectPath, `working/${docCiProjectPath}`] : []),
    `working/${DOC_PROJECT_FILENAME}`, DOC_PROJECT_FILENAME,
  ])
  const docProject = DocProjectFileSchema.safeParse(await tryReadJsonSilent(store, docProjectRow))
  const docProjectFactsFiles = docProject.success ? docProject.data.factsFiles ?? [] : []
  const docProjectInlineFacts = docProject.success ? docProject.data.facts ?? null : null
  const docProjectVaultPath = docProject.success ? docProject.data.vaultLinksPath ?? null : null

  const allFacts: EvidenceFactItem[] = []
  const seenKeys = new Set<string>()
  let latestUpdatedAt: string | null = null
  let factsLedgerPath: string | null = null

  const ledgerRow = findRowByCandidatePaths(rows, [
    'working/facts-ledger.json', 'facts-ledger.json',
    'working/00-facts/facts-ledger.json', '00-facts/facts-ledger.json', 'deliverables/facts-ledger.json',
  ])
  if (ledgerRow) {
    factsLedgerPath = canonicalAreaPath(ledgerRow.area, ledgerRow.path)
    const raw = await readJsonFromRow(store, ledgerRow, warnings, 'facts-ledger.json')
    if (raw !== null) {
      const parsed = RawFactsLedgerFileSchema.safeParse(raw)
      if (parsed.success) {
        latestUpdatedAt = parsed.data.updatedAt ?? ledgerRow.updatedAt
        pushStructuredFacts(allFacts, seenKeys, parsed.data.facts, rows, 'facts_ledger', latestUpdatedAt)
      } else {
        warnings.push('facts-ledger.json 结构不符合规范，已跳过异常条目')
      }
    }
  }

  const flatFactsPaths: string[] = []
  const flatGroups: string[][] = [
    ...docProjectFactsFiles.map((f) => [f, `working/${f}`, `inputs/${f}`]),
    ['working/facts.json', 'facts.json'],
    ['working/00-facts/facts.json', '00-facts/facts.json'],
  ]
  const visitedIds = new Set<string>(ledgerRow ? [ledgerRow.id] : [])
  for (const group of flatGroups) {
    const row = findRowByCandidatePaths(rows, group)
    if (!row || visitedIds.has(row.id)) continue
    visitedIds.add(row.id)
    const fullPath = canonicalAreaPath(row.area, row.path)
    const raw = await readJsonFromRow(store, row, warnings, row.filename)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      flatFactsPaths.push(fullPath)
      mergeFlatFactsObject(allFacts, seenKeys, raw as Record<string, unknown>, rows, row, fullPath)
      if (!latestUpdatedAt) latestUpdatedAt = row.updatedAt
    }
  }
  if (docProjectInlineFacts && Object.keys(docProjectInlineFacts).length > 0) {
    const dpPath = docProjectRow ? canonicalAreaPath(docProjectRow.area, docProjectRow.path) : DOC_PROJECT_FILENAME
    mergeFlatFactsObject(allFacts, seenKeys, docProjectInlineFacts, rows, docProjectRow, dpPath)
  }

  const vaultLinksRow = findRowByCandidatePaths(rows, [
    ...(docCiVaultPath ? [docCiVaultPath, `working/${docCiVaultPath}`] : []),
    ...(docProjectVaultPath ? [docProjectVaultPath, `working/${docProjectVaultPath}`] : []),
    `working/${VAULT_LINKS_FILENAME}`, VAULT_LINKS_FILENAME,
    `working/00-facts/${VAULT_LINKS_FILENAME}`, `00-facts/${VAULT_LINKS_FILENAME}`,
  ])
  let vaultLinksPath: string | null = null
  let allVaultLinks: EvidenceVaultLinkItem[] = []
  if (vaultLinksRow) {
    vaultLinksPath = canonicalAreaPath(vaultLinksRow.area, vaultLinksRow.path)
    const raw = await readJsonFromRow(store, vaultLinksRow, warnings, VAULT_LINKS_FILENAME)
    if (raw !== null) {
      const parsed = VaultLinksFileSchema.safeParse(raw)
      if (parsed.success) {
        allVaultLinks = buildVaultLinksItems(parsed.data, rows)
        if (!latestUpdatedAt) latestUpdatedAt = vaultLinksRow.updatedAt
      } else {
        warnings.push('vault-links.json 结构不符合规范，已跳过异常条目')
      }
    }
  }

  const factsTruncated = allFacts.length > MAX_EVIDENCE_FACTS
  const vaultLinksTruncated = allVaultLinks.length > MAX_EVIDENCE_VAULT_LINKS

  return {
    projectId: project.id,
    updatedAt: latestUpdatedAt,
    sources: { factsLedgerPath, flatFactsPaths, vaultLinksPath },
    summary: {
      factCount: allFacts.length,
      officialFactCount: allFacts.filter((f) => f.authority === 'official_issued').length,
      clientConfirmedFactCount: allFacts.filter((f) => f.authority === 'client_confirmed').length,
      assumptionFactCount: allFacts.filter((f) => f.authority === 'working_assumption').length,
      vaultLinkCount: allVaultLinks.length,
      officialVaultLinkCount: allVaultLinks.filter((l) => l.authority === 'official_issued').length,
      referenceVaultLinkCount: allVaultLinks.filter((l) => l.authority === 'reference_only').length,
      draftVaultLinkCount: allVaultLinks.filter((l) => l.authority === 'internal_draft').length,
      missingSnapshotCount: allVaultLinks.filter((l) => !l.snapshotExists).length,
      hasEvidence: allFacts.length > 0 || allVaultLinks.length > 0,
    },
    facts: factsTruncated ? allFacts.slice(0, MAX_EVIDENCE_FACTS) : allFacts,
    factsTruncated,
    vaultLinks: vaultLinksTruncated ? allVaultLinks.slice(0, MAX_EVIDENCE_VAULT_LINKS) : allVaultLinks,
    vaultLinksTruncated,
    warnings,
  }
}
