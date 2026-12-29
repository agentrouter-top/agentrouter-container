// Watch boot & per-sandbox auto-sync of site-specific recipe skills
// (`packages/agent-bridge/skills/recipes/<recipeId>/*`) into `<dir>/.agents/skills/`
// tracked by `.agentrouter-managed-skills.json`.
// Idempotent overwrite of managed skills, clean pruning of removed managed skills,
// strict symlink containment across every intermediate path segment, and preservation of custom skills.
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import type { WatchDaemonContext } from './daemon-context.ts'
import {
  DEFAULT_RECIPE_SKILLS_ROOT_DIR,
  isSafeRecipeOrSkillSegment,
  RECIPE_SKILLS_DIR_ENV,
  resolveRecipeSkillsRootDir,
  resolveRecipeSkillsSourceDir,
  withPathLock,
  writeTextFileAtomicIfChanged,
} from './workspace-pack.ts'

export {
  DEFAULT_RECIPE_SKILLS_ROOT_DIR,
  isSafeRecipeOrSkillSegment,
  RECIPE_SKILLS_DIR_ENV,
  resolveRecipeSkillsRootDir,
  resolveRecipeSkillsSourceDir,
}

export const MANAGED_RECIPE_SKILLS_MANIFEST_FILENAME = '.agentrouter-managed-skills.json'

const SKILL_MD_FILENAME = 'SKILL.md'

export interface ManagedRecipeSkillsManifest {
  version: 1
  recipeId: string
  managedSkills: string[]
  updatedAt: string
}

export interface SyncRecipeSkillsOptions {
  workDir: string
  recipeId: string | null | undefined
  recipeSkillsRootDir?: string | null
  env?: NodeJS.ProcessEnv
}

export interface SyncRecipeSkillsResult {
  recipeId: string | null
  sourceDir: string | null
  targetSkillsDir: string
  manifestPath: string
  syncedSkills: string[]
  writtenFiles: number
  removedSkills: string[]
  preservedCustomSkills: string[]
  skippedNoOp: boolean
}

async function isSymlinkPath(targetPath: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath)
    return st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Returns true if ANY existing path segment from `baseDir` down to `path.join(baseDir, relPath)`
 * (including `baseDir` itself, every intermediate subdirectory, and the leaf target) is a symlink.
 */
async function hasSymlinkSegmentInSubpath(baseDir: string, relPath: string): Promise<boolean> {
  if (await isSymlinkPath(baseDir)) return true
  const segments = relPath.split(/[\\/]+/).filter(Boolean)
  let cur = baseDir
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return true
    cur = path.join(cur, seg)
    if (await isSymlinkPath(cur)) return true
  }
  return false
}

async function collectRelativeFilesSafe(baseDir: string, relPrefix = ''): Promise<string[]> {
  const curDir = relPrefix ? path.join(baseDir, relPrefix) : baseDir
  const entries = await readdir(curDir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    if (entry.name === '.' || entry.name === '..' || entry.name.startsWith('.')) continue
    const rel = relPrefix ? path.join(relPrefix, entry.name) : entry.name
    const full = path.join(baseDir, rel)
    const st = await lstat(full)
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      const nested = await collectRelativeFilesSafe(baseDir, rel)
      out.push(...nested)
    } else if (st.isFile()) {
      out.push(rel)
    }
  }
  return out.sort()
}

async function readPreviousManifest(manifestPath: string): Promise<ManagedRecipeSkillsManifest | null> {
  try {
    if (await isSymlinkPath(manifestPath)) return null
    const raw = await readFile(manifestPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ManagedRecipeSkillsManifest>
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.managedSkills)) {
      return null
    }
    const managedSkills = parsed.managedSkills.filter((s): s is string =>
      isSafeRecipeOrSkillSegment(typeof s === 'string' ? s : null),
    )
    return {
      version: 1,
      recipeId: typeof parsed.recipeId === 'string' ? parsed.recipeId : '',
      managedSkills: [...new Set(managedSkills)].sort(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    }
  } catch {
    return null
  }
}

async function pruneStaleFilesInManagedSkillDir(
  skillTargetDir: string,
  expectedRelFiles: ReadonlySet<string>,
): Promise<void> {
  if (!existsSync(skillTargetDir) || (await isSymlinkPath(skillTargetDir))) return
  const existingRelFiles = await collectRelativeFilesSafe(skillTargetDir)
  for (const rel of existingRelFiles) {
    if (expectedRelFiles.has(rel)) continue
    if (await hasSymlinkSegmentInSubpath(skillTargetDir, rel)) continue
    await rm(path.join(skillTargetDir, rel), { force: true })
  }
}

/**
 * Atomically sync ALL skill directories under `packages/agent-bridge/skills/recipes/<recipeId>/*`
 * (including both work-mode skills and foundational floor skills like `modular-doc-engineering`)
 * into `<workDir>/.agents/skills/` tracked via `.agentrouter-managed-skills.json`.
 */
export async function syncRecipeSkillsToWorkDir(
  options: SyncRecipeSkillsOptions,
): Promise<SyncRecipeSkillsResult> {
  const recipeId = options.recipeId?.trim() || null
  const agentsDir = path.join(options.workDir, '.agents')
  const targetSkillsDir = path.join(agentsDir, 'skills')
  const manifestPath = path.join(targetSkillsDir, MANAGED_RECIPE_SKILLS_MANIFEST_FILENAME)
  const sourceDir = resolveRecipeSkillsSourceDir(recipeId, {
    recipeSkillsRootDir: options.recipeSkillsRootDir,
    env: options.env,
  })

  return withPathLock(manifestPath, async () => {
    const prevManifest = await readPreviousManifest(manifestPath)
    const prevManagedSet = new Set(prevManifest?.managedSkills ?? [])

    const discoveredSkillNames: string[] = []
    if (sourceDir) {
      const entries = await readdir(sourceDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        if (!isSafeRecipeOrSkillSegment(entry.name)) continue
        const skillMdPath = path.join(sourceDir, entry.name, SKILL_MD_FILENAME)
        if (!existsSync(skillMdPath) || (await isSymlinkPath(skillMdPath))) continue
        discoveredSkillNames.push(entry.name)
      }
      discoveredSkillNames.sort()
    }

    if (discoveredSkillNames.length === 0 && !prevManifest) {
      return {
        recipeId,
        sourceDir,
        targetSkillsDir,
        manifestPath,
        syncedSkills: [],
        writtenFiles: 0,
        removedSkills: [],
        preservedCustomSkills: [],
        skippedNoOp: true,
      }
    }

    if ((await isSymlinkPath(agentsDir)) || (await isSymlinkPath(targetSkillsDir))) {
      throw new Error(`Refusing to sync recipe skills into symlinked directory: ${targetSkillsDir}`)
    }
    await mkdir(targetSkillsDir, { recursive: true })
    if ((await isSymlinkPath(agentsDir)) || (await isSymlinkPath(targetSkillsDir))) {
      throw new Error(`Refusing to sync recipe skills into symlinked directory: ${targetSkillsDir}`)
    }

    const actuallySyncedSkills: string[] = []
    const skippedSymlinkSkills = new Set<string>()
    let writtenFiles = 0

    for (const skillName of discoveredSkillNames) {
      const srcSkillDir = path.join(sourceDir!, skillName)
      const dstSkillDir = path.join(targetSkillsDir, skillName)
      if (await isSymlinkPath(dstSkillDir)) {
        skippedSymlinkSkills.add(skillName)
        continue
      }

      const relFiles = await collectRelativeFilesSafe(srcSkillDir)
      let hasUnsafeTargetSymlink = false
      for (const rel of relFiles) {
        if (await hasSymlinkSegmentInSubpath(dstSkillDir, rel)) {
          hasUnsafeTargetSymlink = true
          break
        }
      }
      if (hasUnsafeTargetSymlink) {
        skippedSymlinkSkills.add(skillName)
        continue
      }

      const expectedSet = new Set(relFiles)
      for (const rel of relFiles) {
        const srcFile = path.join(srcSkillDir, rel)
        const dstFile = path.join(dstSkillDir, rel)
        const content = await readFile(srcFile, 'utf8')
        const normalized = content.replace(/\r\n/g, '\n')
        const { written } = await writeTextFileAtomicIfChanged(dstFile, normalized)
        if (written) writtenFiles += 1
      }
      await pruneStaleFilesInManagedSkillDir(dstSkillDir, expectedSet)
      actuallySyncedSkills.push(skillName)
    }

    actuallySyncedSkills.sort()
    const currentSet = new Set(actuallySyncedSkills)

    const removedSkills: string[] = []
    for (const oldSkill of prevManagedSet) {
      if (currentSet.has(oldSkill) || skippedSymlinkSkills.has(oldSkill)) continue
      const staleDir = path.resolve(targetSkillsDir, oldSkill)
      if (!staleDir.startsWith(`${path.resolve(targetSkillsDir)}${path.sep}`)) continue
      if (await isSymlinkPath(staleDir)) continue
      if (existsSync(staleDir)) {
        await rm(staleDir, { recursive: true, force: true })
        removedSkills.push(oldSkill)
      }
    }
    removedSkills.sort()

    const preservedCustomSkills: string[] = []
    try {
      const allEntries = await readdir(targetSkillsDir, { withFileTypes: true })
      for (const entry of allEntries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        if (currentSet.has(entry.name) || prevManagedSet.has(entry.name) || skippedSymlinkSkills.has(entry.name)) {
          continue
        }
        preservedCustomSkills.push(entry.name)
      }
      preservedCustomSkills.sort()
    } catch {
      // non-fatal
    }

    const manifestChanged =
      !prevManifest ||
      prevManifest.recipeId !== (recipeId ?? '') ||
      prevManifest.managedSkills.length !== actuallySyncedSkills.length ||
      prevManifest.managedSkills.some((s, i) => s !== actuallySyncedSkills[i])

    if (manifestChanged && !(await isSymlinkPath(manifestPath))) {
      const nextManifest: ManagedRecipeSkillsManifest = {
        version: 1,
        recipeId: recipeId ?? '',
        managedSkills: actuallySyncedSkills,
        updatedAt: new Date().toISOString(),
      }
      await writeTextFileAtomicIfChanged(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`)
    }

    return {
      recipeId,
      sourceDir,
      targetSkillsDir,
      manifestPath,
      syncedSkills: actuallySyncedSkills,
      writtenFiles,
      removedSkills,
      preservedCustomSkills,
      skippedNoOp: writtenFiles === 0 && removedSkills.length === 0 && !manifestChanged,
    }
  })
}

/**
 * Watch boot/catalog-handshake hook: syncs active recipe skills once per `recipeId` into `<workDir>/.agents/skills/`.
 */
export async function ensureRecipeSkillsSynced(
  ctx: WatchDaemonContext,
): Promise<SyncRecipeSkillsResult | null> {
  const recipeId =
    ctx.rt.agentProfileCache?.recipe?.trim() || ctx.rt.containerCache?.id?.trim() || null
  if (!recipeId) return null
  if (ctx.rt.syncedRecipeSkillsId === recipeId) return null

  try {
    const res = await syncRecipeSkillsToWorkDir({
      workDir: ctx.config.workDir,
      recipeId,
    })
    ctx.rt.syncedRecipeSkillsId = recipeId
    if (!res.skippedNoOp || res.syncedSkills.length > 0) {
      ctx.log('INFO', 'recipe_skills_synced', {
        recipeId,
        targetDir: res.targetSkillsDir,
        syncedCount: res.syncedSkills.length,
        writtenFiles: res.writtenFiles,
        removedCount: res.removedSkills.length,
        preservedCustomCount: res.preservedCustomSkills.length,
        skills: res.syncedSkills.join(','),
      })
    }
    return res
  } catch (err) {
    ctx.log('WARN', 'recipe_skills_sync_failed', {
      recipeId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
