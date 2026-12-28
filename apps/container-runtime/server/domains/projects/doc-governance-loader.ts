// Cloud-Space / S3 File Loading, Snapshot Inspection & Last-CI-Run Cache Helpers
// for XuZhang Studio Project Document Governance.
import path from 'node:path'
import { CHECKABLE_DOC_EXTENSIONS } from '@agentrouter-top/container-protocol'
import type { ContainerStore } from '../../store.ts'
import {
  parseMarkdownAudiencePersonaCard,
  type InMemorySnapshotInfo,
} from './doc-governance-engine.ts'
import {
  AUDIENCE_PERSONA_JSON_REL_PATH,
  AUDIENCE_PERSONA_MD_REL_PATH,
  AudiencePersonaCardSchema,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DOC_PROJECT_FILENAME,
  DocCiFileConfigSchema,
  DocProjectFileSchema,
  VAULT_LINKS_FILENAME,
  VaultLinksFileSchema,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocProjectFile,
  type GovernanceDocCiRunResult,
  type VaultLinkEntry,
  type VaultLinkStatusView,
  type VaultLinksFile,
} from './doc-governance-types.ts'

export interface ProjectSandboxRow {
  id: string
  area: string
  path: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  storageRelPath: string
  updatedAt: string
}

export interface ResolvedGovernanceFiles {
  rows: ProjectSandboxRow[]
  docCiRow: ProjectSandboxRow | null
  docCi: DocCiFileConfig | null
  docProjectRow: ProjectSandboxRow | null
  docProject: DocProjectFile | null
  audiencePersona: AudiencePersonaCard | null
  audiencePersonaSource: string | null
  vaultLinksRow: ProjectSandboxRow | null
  vaultLinks: VaultLinksFile | null
  vaultById: Map<string, VaultLinkEntry>
  vaultSnapshotInfo: Map<string, InMemorySnapshotInfo>
}

export function normalizePosix(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim()
}

export function canonicalAreaPath(area: string, relPath: string): string {
  const cleanArea = normalizePosix(area)
  const cleanRel = normalizePosix(relPath)
  if (!cleanArea) return cleanRel
  if (cleanRel === cleanArea || cleanRel.startsWith(`${cleanArea}/`)) return cleanRel
  return `${cleanArea}/${cleanRel}`
}

export function stripAreaPrefix(relPath: string): string {
  return normalizePosix(relPath).replace(/^(?:inputs|working|deliverables)\//i, '')
}

export function isHiddenSystemDoc(row: ProjectSandboxRow): boolean {
  const name = row.filename.toLowerCase()
  const full = canonicalAreaPath(row.area, row.path).toLowerCase()
  if (name.startsWith('.ar-') || full.includes('/.ar-')) return true
  if (
    name === DOC_CI_PRIMARY_FILENAME ||
    name === DOC_CI_LEGACY_FILENAME ||
    name === DOC_PROJECT_FILENAME ||
    name === VAULT_LINKS_FILENAME
  ) {
    return true
  }
  if (full.endsWith('/audience-persona.md') || full.endsWith('/audience-persona.json')) {
    return true
  }
  if (full.startsWith('working/specialists/')) return true
  return false
}

export async function listActiveProjectSandboxRows(
  store: ContainerStore,
  projectId: string,
): Promise<ProjectSandboxRow[]> {
  const { rows } = await store.pool.query(
    `SELECT id, area, path, filename, mime_type, bytes, sha256, storage_rel_path,
            COALESCE(updated_at, created_at) AS effective_updated_at
       FROM sandbox_files
      WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
      ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC`,
    [projectId],
  )
  return rows.map((r) => ({
    id: String(r.id),
    area: String(r.area),
    path: normalizePosix(String(r.path)),
    filename: String(r.filename),
    mimeType: String(r.mime_type || ''),
    bytes: Number(r.bytes || 0),
    sha256: String(r.sha256 || ''),
    storageRelPath: String(r.storage_rel_path || ''),
    updatedAt:
      r.effective_updated_at instanceof Date
        ? r.effective_updated_at.toISOString()
        : String(r.effective_updated_at ?? new Date().toISOString()),
  }))
}

export function findRowByCandidatePaths(
  rows: readonly ProjectSandboxRow[],
  candidates: readonly string[],
): ProjectSandboxRow | null {
  const normalizedCandidates = candidates
    .map((c) => normalizePosix(c).toLowerCase())
    .filter(Boolean)
  for (const cand of normalizedCandidates) {
    const exactFull = rows.find((r) => canonicalAreaPath(r.area, r.path).toLowerCase() === cand)
    if (exactFull) return exactFull
    const exactBare = rows.find((r) => stripAreaPrefix(r.path).toLowerCase() === cand)
    if (exactBare) return exactBare
  }
  return null
}

export async function readRowTextUtf8(
  store: ContainerStore,
  row: ProjectSandboxRow,
): Promise<string> {
  const bytes = await store.storage.readStoredFile(row.storageRelPath, row.sha256 || undefined)
  return Buffer.from(bytes).toString('utf8')
}

function buildLastCiRunStorageKey(
  store: ContainerStore,
  subject: string,
  projectId: string,
): string {
  const prefix = store.storage.buildProjectPrefix(subject, projectId)
  return `${prefix}/doc-governance/last-ci-run.json`
}

export async function readLastCiRunCache(
  store: ContainerStore,
  subject: string,
  projectId: string,
): Promise<GovernanceDocCiRunResult | null> {
  const key = buildLastCiRunStorageKey(store, subject, projectId)
  try {
    const head = await store.storage.headStoredFile(key)
    if (!head) return null
    const bytes = await store.storage.readStoredFile(key)
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as GovernanceDocCiRunResult
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.findings)) return null
    return parsed
  } catch {
    return null
  }
}

export async function writeLastCiRunCache(
  store: ContainerStore,
  subject: string,
  projectId: string,
  result: GovernanceDocCiRunResult,
): Promise<void> {
  const key = buildLastCiRunStorageKey(store, subject, projectId)
  const payload = Buffer.from(`${JSON.stringify(result, null, 2)}\n`, 'utf8')
  await store.storage.provider.putFile({
    key,
    data: payload,
    contentType: 'application/json; charset=utf-8',
  })
}

export async function loadPersonaCardFromRow(
  store: ContainerStore,
  personaRow: ProjectSandboxRow,
): Promise<{ card: Partial<AudiencePersonaCard>; fullCard: AudiencePersonaCard | null; source: string } | null> {
  try {
    const raw = await readRowTextUtf8(store, personaRow)
    const source = canonicalAreaPath(personaRow.area, personaRow.path)
    if (personaRow.filename.toLowerCase().endsWith('.json') || raw.trim().startsWith('{')) {
      const jsonVal = JSON.parse(raw) as unknown
      const full = AudiencePersonaCardSchema.safeParse(jsonVal)
      if (full.success) return { card: full.data, fullCard: full.data, source }
      const partial = AudiencePersonaCardSchema.partial().safeParse(jsonVal)
      if (partial.success) return { card: partial.data, fullCard: null, source }
      return null
    }
    const parsedPartial = parseMarkdownAudiencePersonaCard(raw)
    const coerced = parsedPartial.targetAudience
      ? AudiencePersonaCardSchema.safeParse(parsedPartial)
      : null
    return {
      card: parsedPartial,
      fullCard: coerced?.success ? coerced.data : null,
      source,
    }
  } catch {
    return null
  }
}

export async function loadProjectGovernanceFiles(
  store: ContainerStore,
  projectId: string,
): Promise<ResolvedGovernanceFiles> {
  const rows = await listActiveProjectSandboxRows(store, projectId)

  // 1. Load `.docci.json` (fallback to `.doc-ci.json`)
  const docCiRow = findRowByCandidatePaths(rows, [
    `working/${DOC_CI_PRIMARY_FILENAME}`,
    DOC_CI_PRIMARY_FILENAME,
    `working/${DOC_CI_LEGACY_FILENAME}`,
    DOC_CI_LEGACY_FILENAME,
  ])
  let docCi: DocCiFileConfig | null = null
  if (docCiRow) {
    try {
      const parsed = DocCiFileConfigSchema.safeParse(
        JSON.parse(await readRowTextUtf8(store, docCiRow)),
      )
      if (parsed.success) docCi = parsed.data
    } catch {
      // Malformed config on disk falls back gracefully to null so UI can repair it
    }
  }

  // 2. Load `doc-project.json`
  const projectConfigCandidates = [
    ...(docCi?.projectConfigPath
      ? [docCi.projectConfigPath, `working/${docCi.projectConfigPath}`]
      : []),
    `working/${DOC_PROJECT_FILENAME}`,
    DOC_PROJECT_FILENAME,
  ]
  const docProjectRow = findRowByCandidatePaths(rows, projectConfigCandidates)
  let docProject: DocProjectFile | null = null
  if (docProjectRow) {
    try {
      const parsed = DocProjectFileSchema.safeParse(
        JSON.parse(await readRowTextUtf8(store, docProjectRow)),
      )
      if (parsed.success) docProject = parsed.data
    } catch {
      // ignore malformed doc-project.json
    }
  }

  // 3. Resolve Audience Persona (`doc-project.json` -> explicit personaPath -> `00-facts/audience-persona.*`)
  let audiencePersona: AudiencePersonaCard | null = docProject?.audiencePersona ?? null
  let audiencePersonaSource: string | null = audiencePersona
    ? docProjectRow
      ? canonicalAreaPath(docProjectRow.area, docProjectRow.path)
      : DOC_PROJECT_FILENAME
    : null

  if (!audiencePersona) {
    const personaCandidates = [
      ...(docCi?.personaPath ? [docCi.personaPath] : []),
      ...(docProject?.personaPath ? [docProject.personaPath] : []),
      `working/${AUDIENCE_PERSONA_JSON_REL_PATH}`,
      AUDIENCE_PERSONA_JSON_REL_PATH,
      `working/${AUDIENCE_PERSONA_MD_REL_PATH}`,
      AUDIENCE_PERSONA_MD_REL_PATH,
    ]
    const personaRow = findRowByCandidatePaths(rows, personaCandidates)
    if (personaRow) {
      const loaded = await loadPersonaCardFromRow(store, personaRow)
      if (loaded?.fullCard) {
        audiencePersona = loaded.fullCard
        audiencePersonaSource = loaded.source
      }
    }
  }

  // 4. Load `vault-links.json` & inspect snapshot presence/SHA-256
  const vaultLinksCandidates = [
    ...(docCi?.vaultLinksPath ? [docCi.vaultLinksPath] : []),
    ...(docProject?.vaultLinksPath ? [docProject.vaultLinksPath] : []),
    `working/${VAULT_LINKS_FILENAME}`,
    VAULT_LINKS_FILENAME,
  ]
  const vaultLinksRow = findRowByCandidatePaths(rows, vaultLinksCandidates)
  let vaultLinks: VaultLinksFile | null = null
  const vaultById = new Map<string, VaultLinkEntry>()
  const vaultSnapshotInfo = new Map<string, InMemorySnapshotInfo>()
  if (vaultLinksRow) {
    try {
      const parsed = VaultLinksFileSchema.safeParse(
        JSON.parse(await readRowTextUtf8(store, vaultLinksRow)),
      )
      if (parsed.success) {
        vaultLinks = parsed.data
        for (const link of parsed.data.links) {
          vaultById.set(link.id, link)
          if (link.localSnapshotPath) {
            const snapRow = findRowByCandidatePaths(rows, [
              link.localSnapshotPath,
              `working/${link.localSnapshotPath}`,
              `inputs/${link.localSnapshotPath}`,
            ])
            vaultSnapshotInfo.set(link.id, {
              exists: Boolean(snapRow),
              sha256: snapRow?.sha256 ?? null,
            })
          }
        }
      }
    } catch {
      // ignore malformed vault-links.json
    }
  }

  return {
    rows,
    docCiRow,
    docCi,
    docProjectRow,
    docProject,
    audiencePersona,
    audiencePersonaSource,
    vaultLinksRow,
    vaultLinks,
    vaultById,
    vaultSnapshotInfo,
  }
}

export function buildVaultLinksView(
  vaultLinks: VaultLinksFile | null,
  snapshotInfo: ReadonlyMap<string, InMemorySnapshotInfo>,
): { version: number; links: VaultLinkStatusView[] } {
  if (!vaultLinks) return { version: 1, links: [] }
  return {
    version: vaultLinks.version,
    links: vaultLinks.links.map((link) => {
      const snap = link.localSnapshotPath ? snapshotInfo.get(link.id) : undefined
      const snapshotExists = link.localSnapshotPath ? Boolean(snap?.exists) : true
      const snapshotShaMatches =
        link.localSnapshotPath && link.sha256
          ? Boolean(snap?.exists && snap.sha256?.toLowerCase() === link.sha256.toLowerCase())
          : null
      return {
        id: link.id,
        title: link.title,
        vaultScope: link.vaultScope,
        ...(link.vaultFileId ? { vaultFileId: link.vaultFileId } : {}),
        ...(link.vaultPath ? { vaultPath: link.vaultPath } : {}),
        ...(link.version ? { version: link.version } : {}),
        authority: link.authority,
        readOnly: link.readOnly,
        ...(link.sha256 ? { sha256: link.sha256 } : {}),
        ...(link.localSnapshotPath ? { localSnapshotPath: link.localSnapshotPath } : {}),
        snapshotExists,
        snapshotShaMatches,
        ...(link.excerpt ? { excerpt: link.excerpt } : {}),
        ...(link.notes ? { notes: link.notes } : {}),
      }
    }),
  }
}

export function listAvailableCheckableDocs(rows: readonly ProjectSandboxRow[]) {
  return rows
    .filter(
      (r) =>
        !isHiddenSystemDoc(r) &&
        CHECKABLE_DOC_EXTENSIONS.has(path.extname(r.filename).toLowerCase()),
    )
    .map((r) => ({
      fileId: r.id,
      area: r.area,
      path: canonicalAreaPath(r.area, r.path),
      filename: r.filename,
      bytes: r.bytes,
      updatedAt: r.updatedAt,
    }))
}
