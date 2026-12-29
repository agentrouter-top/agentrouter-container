// Shared plain-file Workspace Customization Pack resolver & atomic I/O helpers.
// Resolves `AR_WORKSPACE_PACK_DIR` at runtime (defaulting to `packages/agent-bridge/workspace-pack/`)
// and `AR_RECIPE_SKILLS_DIR` (defaulting to `packages/agent-bridge/skills/recipes/`)
// with optional per-recipe overlays so rules and skills evolve via plain Markdown edits on disk
// with ZERO TypeScript recompilation and ZERO Watch restart.
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const WORKSPACE_PACK_DIR_ENV = 'AR_WORKSPACE_PACK_DIR'
export const RECIPE_SKILLS_DIR_ENV = 'AR_RECIPE_SKILLS_DIR'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_WORKSPACE_PACK_DIR = path.resolve(MODULE_DIR, '..', '..', 'workspace-pack')
export const DEFAULT_RECIPE_SKILLS_ROOT_DIR = path.resolve(MODULE_DIR, '..', '..', 'skills', 'recipes')

const SAFE_RECIPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const pathMutexes = new Map<string, Promise<void>>()

/** Strict single-segment allowlist for recipe IDs and skill directory names (blocks path traversal). */
export function isSafeRecipeOrSkillSegment(value: string | null | undefined): value is string {
  return typeof value === 'string' && SAFE_RECIPE_ID_RE.test(value.trim()) && value === value.trim()
}

/** Serialize concurrent read-modify-write operations on the same file path. */
export async function withPathLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(targetPath)
  const prev = pathMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  pathMutexes.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (pathMutexes.get(key) === chained) {
      pathMutexes.delete(key)
    }
  }
}

/** Resolve the active workspace pack directory (`overrideDir` -> `AR_WORKSPACE_PACK_DIR` -> default). */
export function resolveWorkspacePackDir(
  overrideDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = overrideDir?.trim()
  if (explicit) return path.resolve(explicit)
  const fromEnv = env[WORKSPACE_PACK_DIR_ENV]?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return DEFAULT_WORKSPACE_PACK_DIR
}

/** Resolve the root directory containing per-recipe native `SKILL.md` playbooks (`skills/recipes/`). */
export function resolveRecipeSkillsRootDir(
  overrideDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = overrideDir?.trim()
  if (explicit) return path.resolve(explicit)
  const fromEnv = env[RECIPE_SKILLS_DIR_ENV]?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return DEFAULT_RECIPE_SKILLS_ROOT_DIR
}

/** Validate and resolve `recipes/<recipeId>` under a pack directory if present on disk. */
export function resolveRecipePackSubdir(packDir: string, recipeId?: string | null): string | null {
  const trimmed = recipeId?.trim()
  if (!trimmed || !SAFE_RECIPE_ID_RE.test(trimmed)) return null
  const candidate = path.resolve(packDir, 'recipes', trimmed)
  const recipesRoot = path.resolve(packDir, 'recipes')
  if (!candidate.startsWith(`${recipesRoot}${path.sep}`)) return null
  return existsSync(candidate) ? candidate : null
}

/** Validate and resolve `skills/recipes/<recipeId>` if present on disk (strict traversal containment). */
export function resolveRecipeSkillsSourceDir(
  recipeId: string | null | undefined,
  options?: { recipeSkillsRootDir?: string | null; env?: NodeJS.ProcessEnv },
): string | null {
  const trimmed = recipeId?.trim()
  if (!trimmed || !isSafeRecipeOrSkillSegment(trimmed)) return null
  const rootDir = resolveRecipeSkillsRootDir(options?.recipeSkillsRootDir, options?.env)
  const candidate = path.resolve(rootDir, trimmed)
  if (!candidate.startsWith(`${rootDir}${path.sep}`)) return null
  return existsSync(candidate) ? candidate : null
}

async function renameAtomicWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const delays = [2, 5, 10, 20, 40, 80, 160]
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i < delays.length) {
        await new Promise((r) => setTimeout(r, delays[i]!))
        continue
      }
      await rm(tmpPath, { force: true }).catch(() => {})
      throw err
    }
  }
}

/** Atomically write UTF-8 text ONLY when content changed (strict zero-write no-op on steady state). */
export async function writeTextFileAtomicIfChanged(
  filePath: string,
  nextContent: string,
): Promise<{ created: boolean; written: boolean }> {
  await mkdir(path.dirname(filePath), { recursive: true })
  let existing: string | null = null
  try {
    existing = await readFile(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  if (existing === nextContent) {
    return { created: false, written: false }
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, nextContent, 'utf8')
  await renameAtomicWithRetry(tmpPath, filePath)
  return { created: existing === null, written: true }
}

export const CUSTOMER_SERVICE_GUIDE_SKILL_NAME = 'customer-service-guide'

/**
 * Return ONE quiet orientation line pointing to `.agents/skills/customer-service-guide/SKILL.md`
 * ONLY when that file actually exists inside `sandboxDir` (and is not a symlink).
 */
export function formatCustomerServiceGuideHintLine(sandboxDir: string): string | null {
  try {
    const agentsDir = path.join(sandboxDir, '.agents')
    const skillsDir = path.join(agentsDir, 'skills')
    const guideDir = path.join(skillsDir, CUSTOMER_SERVICE_GUIDE_SKILL_NAME)
    const guidePath = path.join(guideDir, 'SKILL.md')
    if (!existsSync(guidePath)) return null
    if (
      lstatSync(agentsDir).isSymbolicLink() ||
      lstatSync(skillsDir).isSymbolicLink() ||
      lstatSync(guideDir).isSymbolicLink() ||
      lstatSync(guidePath).isSymbolicLink()
    ) {
      return null
    }
    return '- **Service Perspective**: `.agents/skills/customer-service-guide/SKILL.md` provides lightweight stage & customer-guidance context alongside site skills in `.agents/skills/` (use naturally on demand).'
  } catch {
    return null
  }
}
