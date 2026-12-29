// Project Document Governance & CI Service (S3 / Cloud-Space Orchestrator).
// Reads/writes `.docci.json`, `doc-project.json`, `vault-links.json`, and `00-facts/audience-persona.json`
// atomically via project storage (`sandbox_files` + `store.storage`), delegates rule execution to the
// shared Document CI Core (`doc-governance-engine.ts` -> `@agentrouter-top/container-protocol`), and
// caches the last CI run summary without polluting customer file trees.
import path from 'node:path'
import {
  CHECKABLE_DOC_EXTENSIONS,
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  RequirementRecordSchema,
  RequirementsLedgerFileSchema,
  scanUnresolvedDataLinks,
  type RequirementRecord,
  MAX_DOC_CI_FILES,
  MAX_DOC_CI_FILE_BYTES,
  resolveEffectiveDocCiRules,
  type DocCiResolvedPersona,
} from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import type { ContainerStore, ProjectAccessContext } from '../../store.ts'
import { runInMemoryDocCi, type InMemoryCiDocument } from './doc-governance-engine.ts'
import {
  buildVaultLinksView,
  canonicalAreaPath,
  findRowByCandidatePaths,
  isHiddenSystemDoc,
  listAvailableCheckableDocs,
  loadPersonaCardFromRow,
  loadProjectGovernanceFiles,
  normalizePosix,
  readLastCiRunCache,
  readRowTextUtf8,
  stripAreaPrefix,
  writeLastCiRunCache,
  type ProjectSandboxRow,
} from './doc-governance-loader.ts'
import {
  AUDIENCE_PERSONA_JSON_REL_PATH,
  DOC_CI_PRIMARY_FILENAME,
  DOC_PROJECT_FILENAME,
  DocCiFileConfigSchema,
  DocProjectFileSchema,
  PutDocGovernanceBodySchema,
  RunDocCiBodySchema,
  VAULT_LINKS_FILENAME,
  VaultLinksFileSchema,
  buildDefaultDocCiConfig,
  type DocCiFileConfig,
  type GovernanceDocCiRunResult,
  type ProjectDocGovernanceSnapshot,
} from './doc-governance-types.ts'

export {
  createVaultAudiencePersona,
  deleteVaultAudiencePersona,
  listVaultAudiencePersonas,
} from './doc-governance-vault-personas.ts'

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
        if (!CHECKABLE_DOC_EXTENSIONS.has(path.extname(r.filename).toLowerCase())) return false
        const full = canonicalAreaPath(r.area, r.path).toLowerCase()
        const bare = stripAreaPrefix(r.path).toLowerCase()
        return full.startsWith(`${cleanTarget}/`) || bare.startsWith(`${cleanTarget}/`)
      })
      if (prefixMatches.length > 0) {
        for (const m of prefixMatches) {
          if (!seenIds.has(m.id) && selectedRows.length < MAX_DOC_CI_FILES) {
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
        CHECKABLE_DOC_EXTENSIONS.has(path.extname(r.filename).toLowerCase()),
    )
    const fallbackDocs =
      deliverables.length > 0
        ? deliverables
        : loaded.rows.filter(
            (r) =>
              !isHiddenSystemDoc(r) &&
              CHECKABLE_DOC_EXTENSIONS.has(path.extname(r.filename).toLowerCase()),
          )
    for (const row of fallbackDocs.slice(0, MAX_DOC_CI_FILES)) {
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
    if (row.bytes > MAX_DOC_CI_FILE_BYTES) {
      skippedTargets.push({ label, bytes: row.bytes, maxBytes: MAX_DOC_CI_FILE_BYTES })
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

  // Resolve any rule-level `options.personaPath` overrides from Cloud Space rows for 100% bridge parity
  const personaByPath = new Map<string, DocCiResolvedPersona>()
  const effectiveRules = resolveEffectiveDocCiRules(effectiveConfig, body.rulesOverride)
  for (const rule of effectiveRules) {
    if (rule.type !== 'audience_persona_check' || !rule.enabled || rule.severity === 'off') continue
    const rulePath =
      typeof rule.options.personaPath === 'string' ? rule.options.personaPath.trim() : ''
    if (!rulePath || personaByPath.has(rulePath)) continue
    const row = findRowByCandidatePaths(loaded.rows, [rulePath, `working/${rulePath}`])
    if (row) {
      const parsed = await loadPersonaCardFromRow(store, row)
      if (parsed) personaByPath.set(rulePath, { card: parsed.card, source: parsed.source })
    }
  }

  // Auto-load Cloud Requirement Ledger (working/data/requirements.json) for 0-gap governance gate (fail-closed on malformed JSON!)
  let cloudRequirements: RequirementRecord[] = []
  let requirementsParseError: string | undefined
  const reqRow = findRowByCandidatePaths(loaded.rows, [DEFAULT_REQUIREMENTS_LEDGER_PATH])
  if (reqRow) {
    try {
      const rawReq = JSON.parse((await readRowTextUtf8(store, reqRow)).replace(/^\uFEFF+/, "")) as unknown
      cloudRequirements = Array.isArray(rawReq)
        ? rawReq.map((item) => RequirementRecordSchema.parse(item))
        : RequirementsLedgerFileSchema.parse(rawReq).requirements
    } catch (err) {
      requirementsParseError = err instanceof Error ? err.message : String(err)
    }
  }
  const fileExistsMap = new Map<string, boolean>()
  const fileContentMap = new Map<string, string>()
  for (const r of loaded.rows) {
    fileExistsMap.set(canonicalAreaPath(r.area, r.path), true)
    fileExistsMap.set(stripAreaPrefix(r.path), true)
  }
  for (const doc of documents) fileContentMap.set(doc.label, doc.content)

  const hasWorkingDataFiles = loaded.rows.some((r) =>
    /^(?:working|deliverables)\/data\/[^/]+\.(?:json|csv)$/i.test(canonicalAreaPath(r.area, r.path)),
  )
  const hasUnresolvedDataLinkInDocs = documents.some((d) => scanUnresolvedDataLinks(d.content).length > 0)
  const hasReqSignal = cloudRequirements.length > 0 || Boolean(requirementsParseError)
  const hasDataLinkSignal = hasReqSignal || hasWorkingDataFiles || hasUnresolvedDataLinkInDocs
  const configuredRules = effectiveConfig.rules ?? []
  const hasExplicitReqRule = configuredRules.some((r) => r.type === "requirement_coverage")
  const hasExplicitDataLinkRule = configuredRules.some((r) => r.type === "data_link_integrity")

  const effectiveRulesOverride =
    !body.rulesOverride && (hasReqSignal || hasDataLinkSignal)
      ? [
          ...configuredRules,
          ...(hasReqSignal && !hasExplicitReqRule
            ? [{ id: "requirement-coverage", type: "requirement_coverage" as const, severity: "error" as const, enabled: true, options: {} }]
            : []),
          ...(hasDataLinkSignal && !hasExplicitDataLinkRule
            ? [{ id: "data-link-integrity", type: "data_link_integrity" as const, severity: "error" as const, enabled: true, options: {} }]
            : []),
        ]
      : body.rulesOverride

  const result = runInMemoryDocCi({
    configLoaded: loaded.docCi !== null,
    configPath: loaded.docCiRow
      ? canonicalAreaPath(loaded.docCiRow.area, loaded.docCiRow.path)
      : null,
    config: effectiveConfig,
    rulesOverride: effectiveRulesOverride,
    failOnWarn: body.failOnWarn,
    projectFacts: loaded.docProject?.facts ?? {},
    audiencePersona: loaded.audiencePersona,
    audiencePersonaSource: loaded.audiencePersonaSource,
    personaByPath,
    vaultLinksLoaded: loaded.vaultLinks !== null,
    vaultById: loaded.vaultById,
    vaultSnapshotInfo: loaded.vaultSnapshotInfo,
    documents,
    missingTargets,
    skippedTargets,
    ...(hasReqSignal ? { requirements: cloudRequirements, requirementsPath: DEFAULT_REQUIREMENTS_LEDGER_PATH, ...(requirementsParseError ? { requirementsParseError } : {}), fileExistsMap, fileContentMap } : {}),
  })

  await writeLastCiRunCache(store, project.subject, project.id, result)
  return result
}
