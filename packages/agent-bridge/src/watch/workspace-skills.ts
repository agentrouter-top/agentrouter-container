// Native `agy` `.agents/skills.json` + plain-file Workspace Pack skill loader.
// Contains ZERO hardcoded Markdown prose essays in TypeScript!
//
// Empirical `agy` CLI 1.6.4 discovery rule (verified on Windows + cross-platform Linux):
// Workspace `.agents/skills.json` confines `entries[].path` strictly inside the workspace root
// (rejecting external absolute paths, `..`, `~/`, and junctions escaping the workspace).
// Therefore Watch:
//   1. Loads plain `SKILL.md` files directly from `AR_WORKSPACE_PACK_DIR/skills/` (default
//      `packages/agent-bridge/workspace-pack/skills/`, plus optional `recipes/<recipeId>/skills/`).
//   2. Syncs only absent/changed bytes into `<sandboxDir>/.agents/workspace-pack/skills/<name>/SKILL.md`
//      (strict zero-write no-op on steady state; NEVER overwrites project-local `.agents/skills/*`).
//   3. Registers `{ "path": ".agents/workspace-pack/skills" }` in native `<sandboxDir>/.agents/skills.json`,
//      preserving existing custom entries/inherits verbatim so project-local `.agents/skills/*`
//      natively overrides pack skills via `agy`'s Priority #1 > Priority #2 precedence.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_WORKSPACE_PACK_DIR,
  resolveRecipePackSubdir,
  resolveRecipeSkillsSourceDir,
  resolveWorkspacePackDir,
  withPathLock,
  writeTextFileAtomicIfChanged,
} from './workspace-pack.ts'

export const CLOUD_WORKSPACE_SKILLS_DIR_SEGMENTS = ['.agents', 'skills'] as const
export const CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS = ['.agents', 'workspace-pack', 'skills'] as const
export const CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS = ['.agents', 'skills.json'] as const
export const CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH = '.agents/workspace-pack/skills'
export const CLOUD_WORKSPACE_SKILL_FILENAME = 'SKILL.md'
export const CLOUD_WORKSPACE_SKILL_START_MARKER = '<!-- agent-bridge:managed-skill:start -->'
export const CLOUD_WORKSPACE_SKILL_END_MARKER = '<!-- agent-bridge:managed-skill:end -->'

const CANONICAL_SKILL_ORDER = [
  'intake-triage',
  'design-before-drafting',
  'domain-knowledge-mining',
  'modular-doc-engineering',
  'doc-build-and-qa',
  'meeting-change-triage',
] as const

const LEADING_YAML_FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

export interface BuiltInCloudSkill {
  readonly name: string
  readonly description: string
  readonly descriptionLines: readonly string[]
  readonly body: string
  readonly rawContent?: string
  readonly sourcePath?: string
}

export interface EnsureCloudWorkspaceSkillsOptions {
  sandboxDir: string
  packDir?: string | null
  recipeId?: string | null
  skills?: readonly BuiltInCloudSkill[]
}

export interface EnsureCloudWorkspaceSkillItemResult {
  name: string
  filePath: string
  created: boolean
  written: boolean
  preservedCustomContent: boolean
}

export interface EnsureCloudWorkspaceSkillsResult {
  skillsDir: string
  packSkillsDir: string
  skillsJsonPath: string
  skillsJsonWritten: boolean
  skills: EnsureCloudWorkspaceSkillItemResult[]
  createdCount: number
  writtenCount: number
  removedCount: number
  preservedCustomCount: number
}

function parseSkillMarkdown(rawContent: string, fallbackName: string, sourcePath?: string): BuiltInCloudSkill {
  const normalized = rawContent.replace(/\r\n/g, '\n')
  const match = normalized.match(LEADING_YAML_FRONTMATTER_RE)
  let name = fallbackName
  let description = ''
  let descriptionLines: string[] = []
  let body = normalized.trim()

  if (match) {
    const fmBlock = match[1] ?? ''
    body = normalized.slice(match[0].length).trim()
    const nameMatch = fmBlock.match(/^name:\s*([a-zA-Z0-9._-]+)\s*$/m)
    if (nameMatch?.[1]) name = nameMatch[1].trim()

    const foldedMatch = fmBlock.match(/^description:\s*[>|]-?\r?\n((?:[ \t]+.+\r?\n?)+)/m)
    if (foldedMatch?.[1]) {
      descriptionLines = foldedMatch[1]
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      description = descriptionLines.join(' ')
    } else {
      const inlineMatch = fmBlock.match(/^description:\s*(.+)\s*$/m)
      if (inlineMatch?.[1]) {
        const cleaned = inlineMatch[1].trim().replace(/^["']|["']$/g, '')
        description = cleaned
        descriptionLines = cleaned ? [cleaned] : []
      }
    }
  }

  const finalRaw = normalized.endsWith('\n') ? normalized : `${normalized}\n`
  return Object.freeze({
    name,
    description,
    descriptionLines: Object.freeze(descriptionLines),
    body,
    rawContent: finalRaw,
    ...(sourcePath ? { sourcePath } : {}),
  })
}

function readSkillsFromDirectory(dirPath: string): BuiltInCloudSkill[] {
  if (!existsSync(dirPath)) return []
  const out: BuiltInCloudSkill[] = []
  const entries = readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillPath = path.join(dirPath, entry.name, CLOUD_WORKSPACE_SKILL_FILENAME)
    if (!existsSync(skillPath)) continue
    const raw = readFileSync(skillPath, 'utf8')
    out.push(parseSkillMarkdown(raw, entry.name, skillPath))
  }
  return out
}

function sortSkillsDeterministically(skills: BuiltInCloudSkill[]): BuiltInCloudSkill[] {
  const orderMap = new Map<string, number>(CANONICAL_SKILL_ORDER.map((n, idx) => [n, idx]))
  return [...skills].sort((a, b) => {
    const idxA = orderMap.get(a.name)
    const idxB = orderMap.get(b.name)
    if (idxA !== undefined && idxB !== undefined) return idxA - idxB
    if (idxA !== undefined) return -1
    if (idxB !== undefined) return 1
    return a.name.localeCompare(b.name)
  })
}

/**
 * Load all plain-file workspace skills directly from disk (`AR_WORKSPACE_PACK_DIR/skills/`
 * or default `packages/agent-bridge/workspace-pack/skills/`, overlaid with optional
 * `recipes/<recipeId>/skills/`). Live disk edits take effect immediately on the next call.
 */
export function loadWorkspacePackSkills(options?: {
  packDir?: string | null
  recipeId?: string | null
}): readonly BuiltInCloudSkill[] {
  const packDir = resolveWorkspacePackDir(options?.packDir)
  const primarySkillsDir = path.join(packDir, 'skills')
  const fallbackSkillsDir = path.join(DEFAULT_WORKSPACE_PACK_DIR, 'skills')
  const baseSkillsDir = existsSync(primarySkillsDir) ? primarySkillsDir : fallbackSkillsDir

  const byName = new Map<string, BuiltInCloudSkill>()
  for (const skill of readSkillsFromDirectory(baseSkillsDir)) {
    byName.set(skill.name, skill)
  }

  const recipeCandidates = [
    resolveRecipePackSubdir(packDir, options?.recipeId),
    packDir !== DEFAULT_WORKSPACE_PACK_DIR
      ? resolveRecipePackSubdir(DEFAULT_WORKSPACE_PACK_DIR, options?.recipeId)
      : null,
  ]
  for (const rDir of recipeCandidates) {
    if (!rDir) continue
    const rSkillsDir = path.join(rDir, 'skills')
    if (!existsSync(rSkillsDir)) continue
    for (const skill of readSkillsFromDirectory(rSkillsDir)) {
      byName.set(skill.name, skill)
    }
    break
  }

  const recipeSkillsDir = resolveRecipeSkillsSourceDir(options?.recipeId)
  if (recipeSkillsDir) {
    for (const skill of readSkillsFromDirectory(recipeSkillsDir)) {
      byName.set(skill.name, skill)
    }
  }

  return Object.freeze(sortSkillsDeterministically([...byName.values()]))
}

/** Default built-in workspace skills loaded directly from plain Markdown files in `workspace-pack/skills/`. */
export const BUILT_IN_CLOUD_SKILLS: readonly BuiltInCloudSkill[] = loadWorkspacePackSkills()

export function renderCloudWorkspaceSkillFrontmatter(
  skill: Pick<BuiltInCloudSkill, 'name' | 'description' | 'descriptionLines'>,
): string {
  const descLines =
    skill.descriptionLines.length > 0
      ? skill.descriptionLines
      : [skill.description.replace(/\r?\n/g, ' ').trim()]
  return [
    '---',
    `name: ${skill.name}`,
    'description: >-',
    ...descLines.map((line) => `  ${line}`),
    '---',
  ].join('\n')
}

export function renderCloudWorkspaceSkillMd(skill: BuiltInCloudSkill): string {
  if (typeof skill.rawContent === 'string' && skill.rawContent.length > 0) {
    return skill.rawContent.endsWith('\n') ? skill.rawContent : `${skill.rawContent}\n`
  }
  return `${renderCloudWorkspaceSkillFrontmatter(skill)}\n${skill.body.trim()}\n`
}

export async function upsertSkillsJson(
  skillsJsonPath: string,
  entryPath: string,
): Promise<{ written: boolean; preservedCustomEntries: number }> {
  return withPathLock(skillsJsonPath, async () => {
    let parsed: Record<string, unknown> = {}
    try {
      const raw = await readFile(skillsJsonPath, 'utf8')
      const obj = JSON.parse(raw)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>
      }
    } catch {
      parsed = {}
    }

    const existingEntries = Array.isArray(parsed.entries)
      ? (parsed.entries as Array<Record<string, unknown>>)
      : []
    const normalizedTarget = entryPath.replace(/\\/g, '/')
    const alreadyPresent = existingEntries.some(
      (e) =>
        e &&
        typeof e === 'object' &&
        typeof e.path === 'string' &&
        e.path.replace(/\\/g, '/') === normalizedTarget,
    )
    const preservedCustomEntries = existingEntries.filter(
      (e) =>
        e &&
        typeof e === 'object' &&
        typeof e.path === 'string' &&
        e.path.replace(/\\/g, '/') !== normalizedTarget,
    ).length

    const nextEntries = alreadyPresent
      ? existingEntries
      : [...existingEntries, { path: normalizedTarget }]
    const nextDoc = { ...parsed, entries: nextEntries }
    const nextJson = `${JSON.stringify(nextDoc, null, 2)}\n`
    const { written } = await writeTextFileAtomicIfChanged(skillsJsonPath, nextJson)
    return { written, preservedCustomEntries }
  })
}

export async function removeSkillsJsonEntry(
  skillsJsonPath: string,
  entryPath: string,
): Promise<{ written: boolean; removed: boolean }> {
  return withPathLock(skillsJsonPath, async () => {
    let raw: string
    try {
      raw = await readFile(skillsJsonPath, 'utf8')
    } catch {
      return { written: false, removed: false }
    }
    let parsed: Record<string, unknown>
    try {
      const obj = JSON.parse(raw)
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return { written: false, removed: false }
      }
      parsed = obj as Record<string, unknown>
    } catch {
      return { written: false, removed: false }
    }
    const existingEntries = Array.isArray(parsed.entries)
      ? (parsed.entries as Array<Record<string, unknown>>)
      : []
    const normalizedTarget = entryPath.replace(/\\/g, '/')
    const nextEntries = existingEntries.filter(
      (e) =>
        !(
          e &&
          typeof e === 'object' &&
          typeof e.path === 'string' &&
          e.path.replace(/\\/g, '/') === normalizedTarget
        ),
    )
    if (nextEntries.length === existingEntries.length) {
      return { written: false, removed: false }
    }
    const nextDoc = { ...parsed, entries: nextEntries }
    const nextJson = `${JSON.stringify(nextDoc, null, 2)}\n`
    const { written } = await writeTextFileAtomicIfChanged(skillsJsonPath, nextJson)
    return { written, removed: true }
  })
}

/**
 * Clean up legacy Watch-stamped managed copies under `<sandboxDir>/.agents/skills/<name>/SKILL.md`
 * ONLY when they contain zero custom operator text outside managed markers, so stale pre-decoupling
 * files never shadow native `.agents/skills.json` pack skills while pure custom project overrides
 * remain 100% untouched.
 */
export async function cleanupLegacyStampedDuplicateIfPure(
  localSkillsDir: string,
  skillName: string,
): Promise<boolean> {
  const skillDir = path.join(localSkillsDir, skillName)
  const filePath = path.join(skillDir, CLOUD_WORKSPACE_SKILL_FILENAME)
  return withPathLock(filePath, async () => {
    let existing: string
    try {
      existing = await readFile(filePath, 'utf8')
    } catch {
      return false
    }
    const startIdx = existing.indexOf(CLOUD_WORKSPACE_SKILL_START_MARKER)
    const endIdx =
      startIdx !== -1
        ? existing.indexOf(
            CLOUD_WORKSPACE_SKILL_END_MARKER,
            startIdx + CLOUD_WORKSPACE_SKILL_START_MARKER.length,
          )
        : -1
    if (startIdx === -1 || endIdx === -1) return false

    const before = existing.slice(0, startIdx).replace(LEADING_YAML_FRONTMATTER_RE, '')
    const after = existing.slice(endIdx + CLOUD_WORKSPACE_SKILL_END_MARKER.length)
    if (before.trim().length > 0 || after.trim().length > 0) {
      return false // Has custom operator content — leave untouched!
    }
    await rm(filePath, { force: true })
    try {
      const remaining = await readdir(skillDir)
      if (remaining.length === 0) await rmdir(skillDir)
    } catch {
      // ignore non-empty or concurrent race
    }
    return true
  })
}

/**
 * Wire plain-file Workspace Pack skills into `<sandboxDir>` via native `agy` `.agents/skills.json`
 * pointing to `<sandboxDir>/.agents/workspace-pack/skills/`.
 * - Syncs only absent/changed skill files (strict zero-write no-op on steady turns).
 * - Preserves project-local `.agents/skills/*` and custom `.agents/skills.json` entries verbatim.
 */
export async function ensureCloudWorkspaceSkills(
  options: EnsureCloudWorkspaceSkillsOptions,
): Promise<EnsureCloudWorkspaceSkillsResult> {
  const skillsDir = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_SKILLS_DIR_SEGMENTS)
  const packSkillsDir = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS)
  const skillsJsonPath = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS)

  const targetSkills =
    options.skills ??
    loadWorkspacePackSkills({
      packDir: options.packDir,
      recipeId: options.recipeId,
    })

  await mkdir(packSkillsDir, { recursive: true })

  const results: EnsureCloudWorkspaceSkillItemResult[] = []
  const expectedNames = new Set<string>()

  for (const skill of targetSkills) {
    expectedNames.add(skill.name)
    const filePath = path.join(packSkillsDir, skill.name, CLOUD_WORKSPACE_SKILL_FILENAME)
    const itemResult = await withPathLock(filePath, async () => {
      const content = renderCloudWorkspaceSkillMd(skill)
      const { created, written } = await writeTextFileAtomicIfChanged(filePath, content)
      return {
        name: skill.name,
        filePath,
        created,
        written,
        preservedCustomContent: false,
      }
    })
    results.push(itemResult)
    await cleanupLegacyStampedDuplicateIfPure(skillsDir, skill.name)
  }

  // Prune stale mirrored pack skills removed from AR_WORKSPACE_PACK_DIR
  let removedCount = 0
  try {
    const mirroredDirs = await readdir(packSkillsDir, { withFileTypes: true })
    for (const dirEntry of mirroredDirs) {
      if (!dirEntry.isDirectory()) continue
      if (expectedNames.has(dirEntry.name)) continue
      await rm(path.join(packSkillsDir, dirEntry.name), { recursive: true, force: true })
      removedCount += 1
    }
  } catch {
    // ignore transient directory read error
  }

  const { written: skillsJsonWritten, preservedCustomEntries } = await upsertSkillsJson(
    skillsJsonPath,
    CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH,
  )

  return {
    skillsDir,
    packSkillsDir,
    skillsJsonPath,
    skillsJsonWritten,
    skills: results,
    createdCount: results.filter((r) => r.created).length,
    writtenCount: results.filter((r) => r.written).length,
    removedCount,
    preservedCustomCount: preservedCustomEntries,
  }
}
