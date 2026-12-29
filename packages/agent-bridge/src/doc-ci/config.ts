// Local FS Config Loading, Atomic Baseline Bootstrap, Directory Walking & Audience Persona Resolution Adapter
// for the Layer 4 Document CI Engine (`packages/agent-bridge/src/doc-ci/`).
// Pure schemas, legacy rule synthesis, and Markdown persona parsing live in `@agentrouter-top/container-protocol`.
import { link, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  AudiencePersonaCardSchema,
  CHECKABLE_DOC_EXTENSIONS,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DocCiFileConfigSchema,
  MAX_DOC_CI_FILES,
  parseMarkdownAudiencePersonaCard,
  synthesizeLegacyDocCiRules,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiRuleConfig,
} from '@agentrouter-top/container-protocol'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from '../path-safety.ts'

export { parseMarkdownAudiencePersonaCard as parseMarkdownPersonaCard }

export interface LoadedDocCiConfig {
  configPath: string
  isPrimaryDocci: boolean
  config: DocCiFileConfig
  effectiveRules: DocCiRuleConfig[]
  prePublishGateEnabled: boolean
}

export interface InitBaselineDocCiResult {
  created: boolean
  configPath: string
  reason: 'created' | 'already_exists'
}

/**
 * Build a clean, zero-blacklist, domain-neutral starter `.docci.json` configuration.
 * Contains only deterministic structural/integrity checks (`no_placeholder_tokens`,
 * `no_duplicate_blocks`, `numeric_consistency`, `vault_ref_integrity`) with zero hardcoded
 * forbidden-word blacklists or industry assumptions.
 */
export function buildBaselineDocCiConfig(): DocCiFileConfig {
  return DocCiFileConfigSchema.parse({
    version: 1,
    prePublishGate: true,
    rules: [
      {
        id: 'no-placeholder-tokens',
        type: 'no_placeholder_tokens',
        severity: 'error',
        enabled: true,
        options: {},
      },
      {
        id: 'no-duplicate-blocks',
        type: 'no_duplicate_blocks',
        severity: 'warn',
        enabled: true,
        options: {
          minChars: 40,
          similarityThreshold: 0.85,
          crossFile: true,
        },
      },
      {
        id: 'numeric-consistency',
        type: 'numeric_consistency',
        severity: 'error',
        enabled: true,
        options: {
          autoDetectContradictions: true,
        },
      },
      {
        id: 'vault-ref-integrity',
        type: 'vault_ref_integrity',
        severity: 'error',
        enabled: true,
        options: {
          verifyLocalSnapshot: true,
          forbidDraftCitation: false,
        },
      },
    ],
  })
}

async function inspectExistingConfigCandidate(
  root: string,
  relPath: string,
): Promise<{ exists: boolean; cleanRel: string; absPath: string }> {
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, relPath)
  try {
    const st = await lstat(absPath)
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe CI config outside sandbox: ${cleanRel}`)
    }
    if (st.isDirectory()) {
      throw new Error(`Document CI config path is a directory: ${cleanRel}`)
    }
    return { exists: true, cleanRel, absPath }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, cleanRel, absPath }
    }
    throw err
  }
}

/**
 * Atomically bootstrap a starter `.docci.json` inside `sandboxDir` when none exists yet.
 * - Strictly enforces `assertPathSafelyInsideRoot` and rejects symlinks / traversal / directories.
 * - Never overwrites an existing `.docci.json` (or existing legacy `.doc-ci.json` when no explicit
 *   `configPath` is requested).
 * - Uses temp-file + exclusive hardlink (`EEXIST`-safe) so concurrent calls cannot corrupt or clobber.
 */
export async function initBaselineDocCiConfig(
  sandboxDir: string,
  explicitConfigPath?: string,
): Promise<InitBaselineDocCiResult> {
  const root = path.resolve(sandboxDir)
  if (!explicitConfigPath) {
    for (const rel of [DOC_CI_PRIMARY_FILENAME, DOC_CI_LEGACY_FILENAME]) {
      const inspected = await inspectExistingConfigCandidate(root, rel)
      if (inspected.exists) {
        return {
          created: false,
          configPath: inspected.cleanRel,
          reason: 'already_exists',
        }
      }
    }
  }

  const targetRel = explicitConfigPath ?? DOC_CI_PRIMARY_FILENAME
  const inspected = await inspectExistingConfigCandidate(root, targetRel)
  if (inspected.exists) {
    return {
      created: false,
      configPath: inspected.cleanRel,
      reason: 'already_exists',
    }
  }

  const { cleanRel, absPath } = inspected
  await mkdir(path.dirname(absPath), { recursive: true })
  await assertPathSafelyInsideRoot(root, absPath)

  const payload = `${JSON.stringify(buildBaselineDocCiConfig(), null, 2)}\n`
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await assertPathSafelyInsideRoot(root, tmpPath)

  try {
    await writeFile(tmpPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
    try {
      await link(tmpPath, absPath)
      return { created: true, configPath: cleanRel, reason: 'created' }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EEXIST') {
        const existingSt = await lstat(absPath)
        if (existingSt.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
          throw new Error(`Refusing unsafe CI config outside sandbox: ${cleanRel}`)
        }
        return { created: false, configPath: cleanRel, reason: 'already_exists' }
      }
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS' || code === 'ENOTSUP') {
        try {
          await writeFile(absPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
          return { created: true, configPath: cleanRel, reason: 'created' }
        } catch (wxErr) {
          if ((wxErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
            return { created: false, configPath: cleanRel, reason: 'already_exists' }
          }
          throw wxErr
        }
      }
      throw err
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {})
  }
}

/**
 * Load optional project CI config:
 *   1. Explicit `configPath` if provided (throws if missing).
 *   2. `<sandboxDir>/.docci.json` (primary Layer 4 config; prePublishGate defaults to `true`).
 *   3. `<sandboxDir>/.doc-ci.json` (PR #129 legacy config; prePublishGate defaults to `true` only if
 *      explicitly enabled or if declarative `rules[]` are present).
 */
export async function loadDocCiConfig(
  sandboxDir: string,
  explicitConfigPath?: string,
): Promise<LoadedDocCiConfig | null> {
  const root = path.resolve(sandboxDir)
  const candidates = explicitConfigPath
    ? [{ rel: explicitConfigPath, primary: true, required: true }]
    : [
        { rel: DOC_CI_PRIMARY_FILENAME, primary: true, required: false },
        { rel: DOC_CI_LEGACY_FILENAME, primary: false, required: false },
      ]

  for (const cand of candidates) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(root, cand.rel)
    let st
    try {
      st = await lstat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (cand.required) throw new Error(`Document CI config not found: ${cleanRel}`)
        continue
      }
      throw err
    }
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe CI config outside sandbox: ${cleanRel}`)
    }
    const raw = JSON.parse(await readFile(absPath, 'utf8')) as unknown
    const parsed = DocCiFileConfigSchema.parse(raw)
    const explicitRules = parsed.rules ?? []
    const effectiveRules =
      explicitRules.length > 0 ? explicitRules : synthesizeLegacyDocCiRules(parsed)

    const prePublishGateEnabled =
      parsed.prePublishGate !== undefined
        ? parsed.prePublishGate
        : cand.primary || explicitRules.length > 0

    return {
      configPath: cleanRel,
      isPrimaryDocci: cand.primary,
      config: parsed,
      effectiveRules,
      prePublishGateEnabled,
    }
  }
  return null
}

export async function collectFilesInDir(
  sandboxRoot: string,
  dirPath: string,
  out: string[],
  seen: Set<string>,
): Promise<void> {
  if (out.length >= MAX_DOC_CI_FILES) return
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (out.length >= MAX_DOC_CI_FILES) break
    if (entry.name.startsWith('.')) continue
    const full = path.join(dirPath, entry.name)
    if (!(await isPathSafelyInsideRoot(sandboxRoot, full))) continue
    if (entry.isDirectory()) {
      await collectFilesInDir(sandboxRoot, full, out, seen)
    } else if (
      entry.isFile() &&
      CHECKABLE_DOC_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      if (!seen.has(full)) {
        seen.add(full)
        out.push(full)
      }
    }
  }
}

export async function resolveAudiencePersona(params: {
  sandboxRoot: string
  inlinePersona?: unknown
  personaPath?: string
  projectConfigPersona?: AudiencePersonaCard
  projectConfigPersonaPath?: string
}): Promise<{ card: Partial<AudiencePersonaCard> | null; source: string | null }> {
  if (params.inlinePersona && typeof params.inlinePersona === 'object') {
    const parsed = AudiencePersonaCardSchema.partial().safeParse(params.inlinePersona)
    if (parsed.success) return { card: parsed.data, source: 'inline' }
  }
  const candidatePath = params.personaPath ?? params.projectConfigPersonaPath
  if (candidatePath) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(params.sandboxRoot, candidatePath)
    try {
      const st = await lstat(absPath)
      if (!st.isSymbolicLink() && (await isPathSafelyInsideRoot(params.sandboxRoot, absPath))) {
        const raw = await readFile(absPath, 'utf8')
        if (cleanRel.toLowerCase().endsWith('.json') || raw.trim().startsWith('{')) {
          const parsed = AudiencePersonaCardSchema.partial().safeParse(JSON.parse(raw))
          if (parsed.success) return { card: parsed.data, source: cleanRel }
        } else {
          return { card: parseMarkdownAudiencePersonaCard(raw), source: cleanRel }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
  }
  if (params.projectConfigPersona) {
    return { card: params.projectConfigPersona, source: 'doc-project.json' }
  }
  return { card: null, source: null }
}
