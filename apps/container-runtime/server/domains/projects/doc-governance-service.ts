// Project Document Governance & Reusable Vault Audience Persona Service.
// Reads/writes `.docci.json`, `doc-project.json`, `vault-links.json`, and `00-facts/audience-persona.json`
// atomically via project storage (`sandbox_files` + `store.storage`), caches the last CI run summary in
// project storage without polluting customer file trees, and manages reusable Audience Persona templates
// inside the user's Personal Vault (`vault_items`).
import path from 'node:path'
import type { RuntimeConfig } from '../../config.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore, ProjectAccessContext } from '../../store.ts'
import {
  parseMarkdownAudiencePersonaCard,
  runInMemoryDocCi,
  type InMemoryCiDocument,
  type InMemorySnapshotInfo,
} from './doc-governance-engine.ts'
import {
  AUDIENCE_PERSONA_JSON_REL_PATH,
  AUDIENCE_PERSONA_MD_REL_PATH,
  AudiencePersonaCardSchema,
  CreateVaultAudiencePersonaBodySchema,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DOC_PROJECT_FILENAME,
  DocCiFileConfigSchema,
  DocProjectFileSchema,
  PutDocGovernanceBodySchema,
  RunDocCiBodySchema,
  VAULT_AUDIENCE_PERSONA_CATEGORY,
  VAULT_AUDIENCE_PERSONA_TAG,
  VAULT_LINKS_FILENAME,
  VaultLinksFileSchema,
  buildDefaultDocCiConfig,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocProjectFile,
  type GovernanceDocCiRunResult,
  type ProjectDocGovernanceSnapshot,
  type VaultAudiencePersonaTemplate,
  type VaultLinkEntry,
  type VaultLinkStatusView,
  type VaultLinksFile,
} from './doc-governance-types.ts'

const CHECKABLE_DOC_EXTS = new Set(['.md', '.markdown', '.txt'])
const MAX_CI_FILES = 200
const MAX_CI_FILE_BYTES = 2 * 1024 * 1024

interface ProjectSandboxRow {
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

function normalizePosix(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim()
}

function canonicalAreaPath(area: string, relPath: string): string {
  const cleanArea = normalizePosix(area)
  const cleanRel = normalizePosix(relPath)
  if (!cleanArea) return cleanRel
  if (cleanRel === cleanArea || cleanRel.startsWith(`${cleanArea}/`)) return cleanRel
  return `${cleanArea}/${cleanRel}`
}

function stripAreaPrefix(relPath: string): string {
  return normalizePosix(relPath).replace(/^(?:inputs|working|deliverables)\//i, '')
}

function isHiddenSystemDoc(row: ProjectSandboxRow): boolean {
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

async function listActiveProjectSandboxRows(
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
    updatedAt: r.effective_updated_at instanceof Date
      ? r.effective_updated_at.toISOString()
      : String(r.effective_updated_at ?? new Date().toISOString()),
  }))
}

function findRowByCandidatePaths(
  rows: readonly ProjectSandboxRow[],
  candidates: readonly string[],
): ProjectSandboxRow | null {
  const normalizedCandidates = candidates.map((c) => normalizePosix(c).toLowerCase()).filter(Boolean)
  for (const cand of normalizedCandidates) {
    const exactFull = rows.find((r) => canonicalAreaPath(r.area, r.path).toLowerCase() === cand)
    if (exactFull) return exactFull
    const exactBare = rows.find((r) => stripAreaPrefix(r.path).toLowerCase() === cand)
    if (exactBare) return exactBare
  }
  return null
}

async function readRowTextUtf8(store: ContainerStore, row: ProjectSandboxRow): Promise<string> {
  const bytes = await store.storage.readStoredFile(row.storageRelPath, row.sha256 || undefined)
  return Buffer.from(bytes).toString('utf8')
}

function buildLastCiRunStorageKey(store: ContainerStore, subject: string, projectId: string): string {
  const prefix = store.storage.buildProjectPrefix(subject, projectId)
  return `${prefix}/doc-governance/last-ci-run.json`
}

async function readLastCiRunCache(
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

async function writeLastCiRunCache(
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

interface ResolvedGovernanceFiles {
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

async function loadProjectGovernanceFiles(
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
      const parsed = DocCiFileConfigSchema.safeParse(JSON.parse(await readRowTextUtf8(store, docCiRow)))
      if (parsed.success) docCi = parsed.data
    } catch {
      // Malformed config on disk falls back gracefully to null so UI can repair it
    }
  }

  // 2. Load `doc-project.json`
  const projectConfigCandidates = [
    ...(docCi?.projectConfigPath ? [docCi.projectConfigPath, `working/${docCi.projectConfigPath}`] : []),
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

  // 3. Resolve Audience Persona (`doc-project.json` -> explicit personaPath -> `00-facts/audience-persona.json` -> `00-facts/audience-persona.md`)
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
      try {
        const raw = await readRowTextUtf8(store, personaRow)
        if (personaRow.filename.toLowerCase().endsWith('.json') || raw.trim().startsWith('{')) {
          const parsed = AudiencePersonaCardSchema.safeParse(JSON.parse(raw))
          if (parsed.success) {
            audiencePersona = parsed.data
            audiencePersonaSource = canonicalAreaPath(personaRow.area, personaRow.path)
          }
        } else {
          const parsedPartial = parseMarkdownAudiencePersonaCard(raw)
          if (parsedPartial.targetAudience) {
            const coerced = AudiencePersonaCardSchema.safeParse(parsedPartial)
            if (coerced.success) {
              audiencePersona = coerced.data
              audiencePersonaSource = canonicalAreaPath(personaRow.area, personaRow.path)
            }
          }
        }
      } catch {
        // ignore unreadable persona snapshot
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

function buildVaultLinksView(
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

function listAvailableCheckableDocs(rows: readonly ProjectSandboxRow[]) {
  return rows
    .filter((r) => !isHiddenSystemDoc(r) && CHECKABLE_DOC_EXTS.has(path.extname(r.filename).toLowerCase()))
    .map((r) => ({
      fileId: r.id,
      area: r.area,
      path: canonicalAreaPath(r.area, r.path),
      filename: r.filename,
      bytes: r.bytes,
      updatedAt: r.updatedAt,
    }))
}

export async function getProjectDocGovernance(
  store: ContainerStore,
  projectId: string,
  access: ProjectAccessContext,
): Promise<ProjectDocGovernanceSnapshot> {
  const project = await store.getProjectOrThrow(projectId, access)
  const loaded = await loadProjectGovernanceFiles(store, project.id)
  const lastCiRun = await readLastCiRunCache(store, project.subject, project.id)

  return {
    projectId: project.id,
    configured: {
      docCi: loaded.docCi !== null,
      docProject: loaded.docProject !== null,
      audiencePersona: loaded.audiencePersona !== null,
      vaultLinks: loaded.vaultLinks !== null,
    },
    paths: {
      docCi: loaded.docCiRow ? canonicalAreaPath(loaded.docCiRow.area, loaded.docCiRow.path) : null,
      docProject: loaded.docProjectRow
        ? canonicalAreaPath(loaded.docProjectRow.area, loaded.docProjectRow.path)
        : null,
      audiencePersona: loaded.audiencePersonaSource,
      vaultLinks: loaded.vaultLinksRow
        ? canonicalAreaPath(loaded.vaultLinksRow.area, loaded.vaultLinksRow.path)
        : null,
    },
    docCi: loaded.docCi ?? buildDefaultDocCiConfig(),
    docProject: loaded.docProject,
    audiencePersona: loaded.audiencePersona,
    vaultLinks: buildVaultLinksView(loaded.vaultLinks, loaded.vaultSnapshotInfo),
    availableDocuments: listAvailableCheckableDocs(loaded.rows),
    lastCiRun,
  }
}

export async function updateProjectDocGovernance(
  store: ContainerStore,
  config: RuntimeConfig,
  projectId: string,
  access: ProjectAccessContext,
  rawBody: unknown,
): Promise<{
  snapshot: ProjectDocGovernanceSnapshot
  writtenFiles: string[]
}> {
  const project = await store.getProjectOrThrow(projectId, access)
  const body = PutDocGovernanceBodySchema.parse(rawBody)
  const existing = await loadProjectGovernanceFiles(store, project.id)
  const writtenFiles: string[] = []
  const actorId = access.subject || 'customer'

  const writeWorkingJson = async (relPath: string, filename: string, payload: unknown) => {
    const content = `${JSON.stringify(payload, null, 2)}\n`
    await store.writeCloudSpaceTextFile(
      project.id,
      actorId,
      {
        area: 'working',
        path: relPath,
        filename,
        mimeType: 'application/json; charset=utf-8',
        content,
        emitFileUpdatedEvent: false,
      },
      config.maxUploadBytes,
      undefined,
      config.maxProjectStorageBytes,
    )
    writtenFiles.push(`working/${relPath}`)
  }

  // 1. Write `.docci.json`
  if (body.docCi !== undefined) {
    const normalizedCi: DocCiFileConfig = DocCiFileConfigSchema.parse(body.docCi)
    await writeWorkingJson(DOC_CI_PRIMARY_FILENAME, DOC_CI_PRIMARY_FILENAME, normalizedCi)
  }

  // 2. Write `doc-project.json` & synchronized `00-facts/audience-persona.json`
  if (body.audiencePersona !== undefined || body.docProject !== undefined) {
    const baseProject: Record<string, unknown> = {
      ...(existing.docProject ?? { version: 1, title: project.title }),
      ...(body.docProject ?? {}),
    }
    if (body.audiencePersona === null) {
      delete baseProject.audiencePersona
    } else if (body.audiencePersona !== undefined) {
      baseProject.audiencePersona = body.audiencePersona
    }
    const nextProject = DocProjectFileSchema.parse({
      version: 1,
      title: project.title,
      ...baseProject,
    })
    await writeWorkingJson(DOC_PROJECT_FILENAME, DOC_PROJECT_FILENAME, nextProject)

    if (nextProject.audiencePersona) {
      await writeWorkingJson(
        AUDIENCE_PERSONA_JSON_REL_PATH,
        'audience-persona.json',
        nextProject.audiencePersona,
      )
    }
  }

  // 3. Optional `vault-links.json`
  if (body.vaultLinks !== undefined) {
    const normalizedVault = VaultLinksFileSchema.parse(body.vaultLinks)
    await writeWorkingJson(VAULT_LINKS_FILENAME, VAULT_LINKS_FILENAME, normalizedVault)
  }

  const snapshot = await getProjectDocGovernance(store, project.id, access)
  return { snapshot, writtenFiles }
}

export async function runProjectDocCi(
  store: ContainerStore,
  projectId: string,
  access: ProjectAccessContext,
  rawBody: unknown,
): Promise<GovernanceDocCiRunResult> {
  const project = await store.getProjectOrThrow(projectId, access)
  const body = RunDocCiBodySchema.parse(rawBody ?? {})
  const loaded = await loadProjectGovernanceFiles(store, project.id)
  const effectiveConfig = loaded.docCi ?? buildDefaultDocCiConfig()

  const candidateTargets: string[] =
    body.paths && body.paths.length > 0
      ? [...body.paths]
      : effectiveConfig.targets && effectiveConfig.targets.length > 0
        ? [...effectiveConfig.targets]
        : loaded.docProject?.outputPath
          ? [loaded.docProject.outputPath]
          : []

  const selectedRows: ProjectSandboxRow[] = []
  const seenIds = new Set<string>()
  const missingTargets: string[] = []

  if (candidateTargets.length > 0) {
    for (const target of candidateTargets) {
      const cleanTarget = normalizePosix(target).toLowerCase()
      const exact = findRowByCandidatePaths(loaded.rows, [target])
      if (exact) {
        if (!seenIds.has(exact.id)) {
          seenIds.add(exact.id)
          selectedRows.push(exact)
        }
        continue
      }
      // Directory prefix match (e.g. "deliverables" or "chapters")
      const prefixMatches = loaded.rows.filter((r) => {
        if (isHiddenSystemDoc(r)) return false
        if (!CHECKABLE_DOC_EXTS.has(path.extname(r.filename).toLowerCase())) return false
        const full = canonicalAreaPath(r.area, r.path).toLowerCase()
        const bare = stripAreaPrefix(r.path).toLowerCase()
        return full.startsWith(`${cleanTarget}/`) || bare.startsWith(`${cleanTarget}/`)
      })
      if (prefixMatches.length > 0) {
        for (const m of prefixMatches) {
          if (!seenIds.has(m.id) && selectedRows.length < MAX_CI_FILES) {
            seenIds.add(m.id)
            selectedRows.push(m)
          }
        }
      } else {
        missingTargets.push(target)
      }
    }
  } else {
    // Sensible auto-discovery: prefer deliverables first, then other non-system markdown/txt docs
    const deliverables = loaded.rows.filter(
      (r) =>
        r.area === 'deliverables' &&
        !isHiddenSystemDoc(r) &&
        CHECKABLE_DOC_EXTS.has(path.extname(r.filename).toLowerCase()),
    )
    const fallbackDocs =
      deliverables.length > 0
        ? deliverables
        : loaded.rows.filter(
            (r) =>
              !isHiddenSystemDoc(r) && CHECKABLE_DOC_EXTS.has(path.extname(r.filename).toLowerCase()),
          )
    for (const row of fallbackDocs.slice(0, MAX_CI_FILES)) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id)
        selectedRows.push(row)
      }
    }
  }

  const documents: InMemoryCiDocument[] = []
  const skippedTargets: Array<{ label: string; bytes: number; maxBytes: number }> = []

  for (const row of selectedRows) {
    const label = canonicalAreaPath(row.area, row.path)
    if (row.bytes > MAX_CI_FILE_BYTES) {
      skippedTargets.push({ label, bytes: row.bytes, maxBytes: MAX_CI_FILE_BYTES })
      continue
    }
    const content = await readRowTextUtf8(store, row)
    documents.push({
      fileId: row.id,
      label,
      content,
      lines: content.replace(/\r\n/g, '\n').split('\n'),
    })
  }

  const result = runInMemoryDocCi({
    configLoaded: loaded.docCi !== null,
    configPath: loaded.docCiRow ? canonicalAreaPath(loaded.docCiRow.area, loaded.docCiRow.path) : null,
    config: effectiveConfig,
    rulesOverride: body.rulesOverride,
    failOnWarn: body.failOnWarn,
    projectFacts: loaded.docProject?.facts ?? {},
    audiencePersona: loaded.audiencePersona,
    audiencePersonaSource: loaded.audiencePersonaSource,
    vaultLinksLoaded: loaded.vaultLinks !== null,
    vaultById: loaded.vaultById,
    vaultSnapshotInfo: loaded.vaultSnapshotInfo,
    documents,
    missingTargets,
    skippedTargets,
  })

  await writeLastCiRunCache(store, project.subject, project.id, result)
  return result
}

// ---- Reusable Personal Vault Audience Personas (`vault_items`) -------------------------------------------

function extractPersonaFromVaultContent(content: Record<string, unknown>): AudiencePersonaCard | null {
  const candidate =
    content && typeof content.persona === 'object' && content.persona !== null
      ? content.persona
      : content
  const parsed = AudiencePersonaCardSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export async function listVaultAudiencePersonas(
  store: ContainerStore,
  subject: string,
): Promise<VaultAudiencePersonaTemplate[]> {
  const items = await store.listVaultItems(subject)
  const out: VaultAudiencePersonaTemplate[] = []
  for (const item of items) {
    const hasTag = Array.isArray(item.tags) && item.tags.includes(VAULT_AUDIENCE_PERSONA_TAG)
    if (item.category !== VAULT_AUDIENCE_PERSONA_CATEGORY && !hasTag) continue
    const persona = extractPersonaFromVaultContent(item.content as Record<string, unknown>)
    if (!persona) continue
    out.push({
      id: item.id,
      profileId: item.profileId,
      title: item.title,
      summary: item.summary ?? null,
      tags: item.tags ?? [],
      persona,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })
  }
  return out
}

export async function createVaultAudiencePersona(
  store: ContainerStore,
  subject: string,
  rawBody: unknown,
): Promise<VaultAudiencePersonaTemplate> {
  const body = CreateVaultAudiencePersonaBodySchema.parse(rawBody)
  const title = body.title?.trim() || body.persona.name?.trim() || body.persona.targetAudience.slice(0, 48)
  const summary =
    body.summary?.trim() ||
    [
      body.persona.targetAudience,
      body.persona.tone ? `风格：${body.persona.tone}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 500)
  const mergedTags = [...new Set([VAULT_AUDIENCE_PERSONA_TAG, ...body.tags])]

  const item = await store.createVaultItem(subject, undefined, {
    category: VAULT_AUDIENCE_PERSONA_CATEGORY,
    title,
    summary: summary || undefined,
    content: {
      kind: VAULT_AUDIENCE_PERSONA_CATEGORY,
      schemaVersion: 1,
      persona: body.persona,
    },
    fileIds: [],
    tags: mergedTags,
  })

  return {
    id: item.id,
    profileId: item.profileId,
    title: item.title,
    summary: item.summary ?? null,
    tags: item.tags ?? mergedTags,
    persona: body.persona,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

export async function deleteVaultAudiencePersona(
  store: ContainerStore,
  subject: string,
  itemId: string,
): Promise<{ deleted: true; id: string }> {
  const { rows } = await store.pool.query(
    `SELECT id, subject, category, tags FROM vault_items WHERE id = $1`,
    [itemId],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(404, 'vault_persona_not_found', `Audience persona template not found: ${itemId}`)
  }
  if (String(row.subject) !== subject) {
    throw new HttpError(403, 'forbidden', 'Audience persona template belongs to another account')
  }
  const tags = Array.isArray(row.tags) ? (row.tags as string[]) : []
  if (String(row.category) !== VAULT_AUDIENCE_PERSONA_CATEGORY && !tags.includes(VAULT_AUDIENCE_PERSONA_TAG)) {
    throw new HttpError(400, 'invalid_vault_item_kind', 'Vault item is not an audience persona template')
  }
  await store.pool.query(`DELETE FROM vault_items WHERE id = $1 AND subject = $2`, [itemId, subject])
  return { deleted: true, id: itemId }
}
