// Local FS Config Loading, Directory Walking & Audience Persona Resolution Adapter
// for the Layer 4 Document CI Engine (`packages/agent-bridge/src/doc-ci/`).
// Pure schemas, legacy rule synthesis, and Markdown persona parsing live in `@agentrouter-top/container-protocol`.
import { lstat, readdir, readFile } from 'node:fs/promises'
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
import { isPathSafelyInsideRoot } from '../path-safety.ts'

export { parseMarkdownAudiencePersonaCard as parseMarkdownPersonaCard }

export interface LoadedDocCiConfig {
  configPath: string
  isPrimaryDocci: boolean
  config: DocCiFileConfig
  effectiveRules: DocCiRuleConfig[]
  prePublishGateEnabled: boolean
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
