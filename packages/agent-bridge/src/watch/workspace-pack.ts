// Shared plain-file Workspace Customization Pack resolver & atomic I/O helpers.
// Resolves `AR_WORKSPACE_PACK_DIR` at runtime (defaulting to `packages/agent-bridge/workspace-pack/`)
// with optional per-recipe overlays under `recipes/<recipeId>/` so rules and skills evolve via
// plain Markdown edits on disk with ZERO TypeScript recompilation and ZERO Watch restart.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renameWithRetry } from './state.ts'

export const WORKSPACE_PACK_DIR_ENV = 'AR_WORKSPACE_PACK_DIR'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_WORKSPACE_PACK_DIR = path.resolve(MODULE_DIR, '..', '..', 'workspace-pack')

const SAFE_RECIPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

const pathMutexes = new Map<string, Promise<void>>()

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

/** Validate and resolve `recipes/<recipeId>` under a pack directory if present on disk. */
export function resolveRecipePackSubdir(packDir: string, recipeId?: string | null): string | null {
  const trimmed = recipeId?.trim()
  if (!trimmed || !SAFE_RECIPE_ID_RE.test(trimmed)) return null
  const candidate = path.resolve(packDir, 'recipes', trimmed)
  const recipesRoot = path.resolve(packDir, 'recipes')
  if (!candidate.startsWith(`${recipesRoot}${path.sep}`)) return null
  return existsSync(candidate) ? candidate : null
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
  await renameWithRetry(tmpPath, filePath)
  return { created: existing === null, written: true }
}
