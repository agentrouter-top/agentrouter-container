// Local FS Document CI Adapter (`packages/agent-bridge/src/doc-ci/runner.ts`).
// Loads local sandbox files, Vault snapshots, and Audience Persona files safely from disk,
// then delegates 100% of 8-rule evaluation to the pure shared core (`evaluateDocCi`) in
// `@agentrouter-top/container-protocol`.
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  MAX_DOC_CI_FILE_BYTES,
  evaluateDocCi,
  resolveEffectiveDocCiRules,
  type DocCiDocument,
  type DocCiResolvedPersona,
  type DocCiResult,
  type DocCiRuleConfig,
  type DocCiVaultSnapshotInfo,
  type VaultLinkEntry,
} from '@agentrouter-top/container-protocol'
import {
  loadDocProjectConfig,
  loadFactsFromFile,
  loadVaultLinks,
  resolveSafeSandboxFile,
} from '../doc-assembler.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import {
  collectFilesInDir,
  initBaselineDocCiConfig,
  loadDocCiConfig,
  resolveAudiencePersona,
} from './config.ts'

export interface ExternalCiTextTarget {
  label: string
  content: string
}

export interface DocCiRunOptions {
  sandboxDir: string
  configPath?: string
  paths?: readonly string[]
  externalTargets?: readonly ExternalCiTextTarget[]
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
  initBaseline?: boolean
}

export interface SandboxDocCiResult extends DocCiResult {
  baselineInitialized?: boolean
}

async function resolveLocalVaultSnapshots(
  sandboxRoot: string,
  vaultById: ReadonlyMap<string, VaultLinkEntry>,
): Promise<Map<string, DocCiVaultSnapshotInfo>> {
  const out = new Map<string, DocCiVaultSnapshotInfo>()
  for (const [id, entry] of vaultById) {
    if (!entry.localSnapshotPath) continue
    let absPath: string
    try {
      const resolved = await resolveSafeSandboxFile(sandboxRoot, entry.localSnapshotPath)
      absPath = resolved.absPath
    } catch {
      out.set(id, { exists: false, sha256: null, unsafe: true })
      continue
    }
    try {
      const st = await lstat(absPath)
      if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
        out.set(id, { exists: false, sha256: null, unsafe: true })
      } else if (entry.sha256) {
        const actualSha = createHash('sha256').update(await readFile(absPath)).digest('hex')
        out.set(id, { exists: true, sha256: actualSha })
      } else {
        out.set(id, { exists: true, sha256: null })
      }
    } catch {
      out.set(id, { exists: false, sha256: null })
    }
  }
  return out
}

export async function runSandboxDocCi(options: DocCiRunOptions): Promise<SandboxDocCiResult> {
  const startedAt = Date.now()
  const sandboxRoot = path.resolve(options.sandboxDir)
  let baselineInitialized: boolean | undefined
  if (options.initBaseline) {
    const initRes = await initBaselineDocCiConfig(sandboxRoot, options.configPath)
    baselineInitialized = initRes.created
  }
  const loadedCfg = await loadDocCiConfig(sandboxRoot, options.configPath)

  const projectConfigPath = loadedCfg?.config.projectConfigPath
  const loadedProject = await loadDocProjectConfig(sandboxRoot, projectConfigPath).catch(() => null)
  const vaultLinksPath =
    loadedCfg?.config.vaultLinksPath ?? loadedProject?.config.vaultLinksPath
  const loadedVault = await loadVaultLinks(sandboxRoot, vaultLinksPath).catch(() => null)

  const effectiveRules = resolveEffectiveDocCiRules(
    loadedCfg?.config ?? null,
    options.rulesOverride,
  )
  const activeRules = effectiveRules.filter((r) => r.enabled && r.severity !== 'off')

  const documents: DocCiDocument[] = []
  const missingTargets: string[] = []
  const skippedTargets: Array<{ label: string; bytes?: number; maxBytes?: number; detail?: string }> = []
  const seenAbs = new Set<string>()

  const relPathsToCheck: string[] =
    options.paths && options.paths.length > 0
      ? [...options.paths]
      : loadedCfg?.config.targets && loadedCfg.config.targets.length > 0
        ? [...loadedCfg.config.targets]
        : loadedProject?.config.outputPath
          ? [loadedProject.config.outputPath]
          : []

  const collectedAbs: string[] = []
  for (const rel of relPathsToCheck) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, rel)
    let st
    try {
      st = await lstat(absPath)
    } catch {
      missingTargets.push(cleanRel)
      continue
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink target is not allowed: ${cleanRel}`)
    }
    if (st.isDirectory()) {
      await collectFilesInDir(sandboxRoot, absPath, collectedAbs, seenAbs)
    } else if (st.isFile() && !seenAbs.has(absPath)) {
      seenAbs.add(absPath)
      collectedAbs.push(absPath)
    }
  }

  for (const absFile of collectedAbs) {
    const label = path.relative(sandboxRoot, absFile).replace(/\\/g, '/')
    const st = await lstat(absFile)
    if (st.size > MAX_DOC_CI_FILE_BYTES) {
      skippedTargets.push({ label, bytes: st.size, maxBytes: MAX_DOC_CI_FILE_BYTES })
      continue
    }
    const content = await readFile(absFile, 'utf8')
    documents.push({ label, content })
  }

  for (const ext of options.externalTargets ?? []) {
    if (Buffer.byteLength(ext.content, 'utf8') > MAX_DOC_CI_FILE_BYTES) {
      skippedTargets.push({
        label: ext.label,
        detail: `Skipped oversized publish target (${ext.label})`,
      })
      continue
    }
    documents.push({ label: ext.label, content: ext.content })
  }

  // Pre-resolve local Vault snapshots only if a `vault_ref_integrity` rule is active
  const needsVaultSnapshots = activeRules.some(
    (r) => r.type === 'vault_ref_integrity' && r.options.verifyLocalSnapshot !== false,
  )
  const vaultSnapshotInfo =
    needsVaultSnapshots && loadedVault
      ? await resolveLocalVaultSnapshots(sandboxRoot, loadedVault.byId)
      : new Map<string, DocCiVaultSnapshotInfo>()

  // Pre-resolve default and rule-specific Audience Persona cards only if `audience_persona_check` is active
  const personaRules = activeRules.filter((r) => r.type === 'audience_persona_check')
  let defaultPersona: { card: DocCiResolvedPersona['card'] | null; source: string | null } = {
    card: null,
    source: null,
  }
  const personaByPath = new Map<string, DocCiResolvedPersona>()

  if (personaRules.length > 0) {
    defaultPersona = await resolveAudiencePersona({
      sandboxRoot,
      personaPath: loadedCfg?.config.personaPath,
      projectConfigPersona: loadedProject?.config.audiencePersona,
      projectConfigPersonaPath: loadedProject?.config.personaPath,
    })
    for (const rule of personaRules) {
      const rulePath =
        typeof rule.options.personaPath === 'string' ? rule.options.personaPath.trim() : ''
      if (rulePath && !personaByPath.has(rulePath)) {
        const resolved = await resolveAudiencePersona({ sandboxRoot, personaPath: rulePath })
        if (resolved.card && resolved.source) {
          personaByPath.set(rulePath, { card: resolved.card, source: resolved.source })
        }
      }
    }
  }

  const mergedProjectFacts: Record<string, string | number | boolean> = {
    ...(loadedProject?.config.facts ?? {}),
  }
  if (loadedProject?.config.factsFiles?.length) {
    const fileFacts = new Map<string, string>()
    for (const fPath of loadedProject.config.factsFiles) {
      await loadFactsFromFile(sandboxRoot, fPath, fileFacts).catch(() => {})
    }
    for (const [k, v] of fileFacts) {
      mergedProjectFacts[k] = v
    }
  }

  const result = evaluateDocCi({
    configLoaded: loadedCfg !== null,
    configPath: loadedCfg?.configPath ?? null,
    config: loadedCfg?.config ?? null,
    rulesOverride: options.rulesOverride,
    failOnWarn: options.failOnWarn,
    locale: 'en',
    includeSuggestions: false,
    projectFacts: mergedProjectFacts,
    audiencePersona: defaultPersona.card,
    audiencePersonaSource: defaultPersona.source,
    personaByPath,
    vaultLinksLoaded: loadedVault !== null,
    vaultById: loadedVault?.byId,
    vaultSnapshotInfo,
    documents,
    missingTargets,
    skippedTargets,
    startedAtMs: startedAt,
  })
  return baselineInitialized !== undefined ? { ...result, baselineInitialized } : result
}
