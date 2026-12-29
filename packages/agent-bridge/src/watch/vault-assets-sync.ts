// Watch per-turn automatic surfacing of tenant-isolated Customer Shared Vault assets
// (`shared_customer` under `assets/{data-schemas,styles,charts,modules}/`).
// Indexes all 4 categories into `.agents/vault-assets/index.json`, surfaces co-located
// `assets/modules/<module-id>/SKILL.md` skills into `.agents/vault-assets/skills/`,
// and registers them natively in `.agents/skills.json` with strict tenant & symlink safety.
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import type { AgentBridgeClient } from '../client.ts'
import {
  ensureVaultModuleSkillFrontmatter,
  filterTenantVaultAssetFiles,
  VAULT_MODULE_SKILL_FILENAME,
  type VaultAssetIndexEntry,
  type VaultAssetsIndex,
  type VaultAssetSpaceFileInput,
  type VaultModuleIndexEntry,
} from '../vault-assets.ts'
import {
  formatVaultAssetsHintLine,
  hasSymlinkSegmentInSubpath,
  isRegularNonSymlinkFile,
  isSafeVaultSkillDirName,
  MAX_VAULT_MODULE_SKILLS,
  MAX_VAULT_SKILL_BYTES,
  readSkillBytesSafe,
  readVaultAssetsManifestSafe,
  VAULT_ASSETS_DIR_SEGMENTS,
  VAULT_ASSETS_INDEX_REL_PATH,
  VAULT_ASSETS_MANIFEST_FILENAME,
  VAULT_ASSETS_SKILLS_DIR_SEGMENTS,
  VAULT_ASSETS_SKILLS_ENTRY_PATH,
  type ManagedVaultAssetsManifest,
  type ManagedVaultSkillRecord,
} from './vault-assets-io.ts'
import { withPathLock, writeTextFileAtomicIfChanged } from './workspace-pack.ts'
import {
  CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS,
  removeSkillsJsonEntry,
  upsertSkillsJson,
} from './workspace-skills.ts'

export {
  formatVaultAssetsHintLine,
  MAX_VAULT_MODULE_SKILLS,
  MAX_VAULT_SKILL_BYTES,
  VAULT_ASSETS_DIR_SEGMENTS,
  VAULT_ASSETS_INDEX_REL_PATH,
  VAULT_ASSETS_MANIFEST_FILENAME,
  VAULT_ASSETS_SKILLS_DIR_SEGMENTS,
  VAULT_ASSETS_SKILLS_ENTRY_PATH,
}

export interface SyncVaultAssetsOptions {
  sandboxDir: string
  ownerSubject: string | null | undefined
  sharedFiles: readonly VaultAssetSpaceFileInput[]
  client?: Pick<AgentBridgeClient, 'downloadSpaceFile'> | null
  maxSkillBytes?: number
  maxModuleSkills?: number
}

export interface SyncVaultAssetsResult {
  ownerSubject: string | null
  indexPath: string
  skillsDir: string
  manifestPath: string
  totalAssets: number
  syncedSkills: string[]
  downloadedCount: number
  reusedCachedCount: number
  removedSkills: string[]
  skippedSkills: Array<{ moduleId: string; reason: string }>
  indexWritten: boolean
  skillsJsonWritten: boolean
  skippedNoOp: boolean
}

export async function syncVaultAssetsToWorkspace(
  options: SyncVaultAssetsOptions,
): Promise<SyncVaultAssetsResult> {
  const sandboxDir = path.resolve(options.sandboxDir)
  const owner = typeof options.ownerSubject === 'string' ? options.ownerSubject.trim() : ''
  const vaultAssetsDir = path.join(sandboxDir, ...VAULT_ASSETS_DIR_SEGMENTS)
  const skillsDir = path.join(sandboxDir, ...VAULT_ASSETS_SKILLS_DIR_SEGMENTS)
  const indexPath = path.join(sandboxDir, ...VAULT_ASSETS_DIR_SEGMENTS, 'index.json')
  const manifestPath = path.join(sandboxDir, ...VAULT_ASSETS_DIR_SEGMENTS, VAULT_ASSETS_MANIFEST_FILENAME)
  const skillsJsonPath = path.join(sandboxDir, ...CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS)
  const maxSkillBytes = options.maxSkillBytes ?? MAX_VAULT_SKILL_BYTES
  const maxModuleSkills = options.maxModuleSkills ?? MAX_VAULT_MODULE_SKILLS

  const emptyResult = (skippedNoOp: boolean): SyncVaultAssetsResult => ({
    ownerSubject: owner || null,
    indexPath,
    skillsDir,
    manifestPath,
    totalAssets: 0,
    syncedSkills: [],
    downloadedCount: 0,
    reusedCachedCount: 0,
    removedSkills: [],
    skippedSkills: [],
    indexWritten: false,
    skillsJsonWritten: false,
    skippedNoOp,
  })

  if (
    (await hasSymlinkSegmentInSubpath(sandboxDir, '.agents/vault-assets')) ||
    (await hasSymlinkSegmentInSubpath(sandboxDir, '.agents/skills.json'))
  ) {
    return emptyResult(true)
  }

  return withPathLock(manifestPath, async () => {
    const prevManifest = await readVaultAssetsManifestSafe(manifestPath)
    const tenantAssets = owner ? filterTenantVaultAssetFiles(options.sharedFiles, owner) : []

    if (tenantAssets.length === 0 && !prevManifest && !existsSync(indexPath)) {
      return emptyResult(true)
    }

    const removedSkills: string[] = []
    let skillsJsonWritten = false
    let indexWritten = false

    const pruneManagedSkillDir = async (skillName: string) => {
      if (!isSafeVaultSkillDirName(skillName)) return
      const relSkillDir = `.agents/vault-assets/skills/${skillName}`
      if (await hasSymlinkSegmentInSubpath(sandboxDir, relSkillDir)) return
      const absSkillDir = path.join(skillsDir, skillName)
      if (!existsSync(absSkillDir)) return
      await rm(absSkillDir, { recursive: true, force: true })
      removedSkills.push(skillName)
    }

    // Tenant boundary defense-in-depth: purge all prior managed vault skills on owner change or empty owner
    if (prevManifest && (!owner || prevManifest.ownerSubject !== owner)) {
      for (const oldSkill of Object.keys(prevManifest.skills).sort()) {
        await pruneManagedSkillDir(oldSkill)
      }
      if (!(await hasSymlinkSegmentInSubpath(sandboxDir, VAULT_ASSETS_INDEX_REL_PATH)) && existsSync(indexPath)) {
        await rm(indexPath, { force: true })
        indexWritten = true
      }
    }

    if (!owner || tenantAssets.length === 0) {
      if (prevManifest) {
        for (const oldSkill of Object.keys(prevManifest.skills).sort()) {
          if (!removedSkills.includes(oldSkill)) await pruneManagedSkillDir(oldSkill)
        }
        if (!(await hasSymlinkSegmentInSubpath(sandboxDir, `.agents/vault-assets/${VAULT_ASSETS_MANIFEST_FILENAME}`))) {
          await rm(manifestPath, { force: true }).catch(() => {})
        }
      }
      if (!(await hasSymlinkSegmentInSubpath(sandboxDir, VAULT_ASSETS_INDEX_REL_PATH)) && existsSync(indexPath)) {
        await rm(indexPath, { force: true })
        indexWritten = true
      }
      const unreg = await removeSkillsJsonEntry(skillsJsonPath, VAULT_ASSETS_SKILLS_ENTRY_PATH)
      skillsJsonWritten = unreg.written
      return {
        ownerSubject: owner || null,
        indexPath,
        skillsDir,
        manifestPath,
        totalAssets: 0,
        syncedSkills: [],
        downloadedCount: 0,
        reusedCachedCount: 0,
        removedSkills,
        skippedSkills: [],
        indexWritten,
        skillsJsonWritten,
        skippedNoOp: !indexWritten && !skillsJsonWritten && removedSkills.length === 0,
      }
    }

    const dataSchemas: VaultAssetIndexEntry[] = []
    const styles: VaultAssetIndexEntry[] = []
    const charts: VaultAssetIndexEntry[] = []
    const moduleMap = new Map<
      string,
      {
        files: VaultAssetIndexEntry[]
        skillFile: VaultAssetSpaceFileInput | null
        skillRemotePath: string | null
        skillName: string | null
      }
    >()

    for (const { file, classified } of tenantAssets) {
      const entry: VaultAssetIndexEntry = {
        fileId: file.id,
        path: classified.normalizedPath,
        filename: file.filename || classified.filename,
        category: classified.category,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        description: file.description ?? null,
        tags: Array.isArray(file.tags) ? [...file.tags] : [],
        updatedAt: file.updatedAt ?? null,
      }
      if (classified.category === 'data-schemas') dataSchemas.push(entry)
      else if (classified.category === 'styles') styles.push(entry)
      else if (classified.category === 'charts') charts.push(entry)
      else if (classified.category === 'modules' && classified.moduleId) {
        let bucket = moduleMap.get(classified.moduleId)
        if (!bucket) {
          bucket = { files: [], skillFile: null, skillRemotePath: null, skillName: null }
          moduleMap.set(classified.moduleId, bucket)
        }
        bucket.files.push(entry)
        if (classified.isColocatedSkill && classified.vaultModuleSkillName) {
          const isExactCase = classified.filename === VAULT_MODULE_SKILL_FILENAME
          if (!bucket.skillFile || isExactCase) {
            bucket.skillFile = file
            bucket.skillRemotePath = classified.normalizedPath
            bucket.skillName = classified.vaultModuleSkillName
          }
        }
      }
    }

    const prevSkills = prevManifest?.ownerSubject === owner ? prevManifest.skills : {}
    const nextManifestSkills: Record<string, ManagedVaultSkillRecord> = {}
    const syncedSkills: string[] = []
    const skippedSkills: Array<{ moduleId: string; reason: string }> = []
    let downloadedCount = 0
    let reusedCachedCount = 0
    let skillFilesWritten = 0

    const moduleIndexEntries: VaultModuleIndexEntry[] = []
    for (const moduleId of [...moduleMap.keys()].sort()) {
      const bucket = moduleMap.get(moduleId)!
      let skillSynced = false
      let localSkillPath: string | null = null
      let skillSkippedReason: string | null = null

      if (bucket.skillFile && bucket.skillName && bucket.skillRemotePath) {
        const skillName = bucket.skillName
        const relSkillFile = `.agents/vault-assets/skills/${skillName}/${VAULT_MODULE_SKILL_FILENAME}`
        if (syncedSkills.length >= maxModuleSkills) {
          skillSkippedReason = `max_module_skills_exceeded_${maxModuleSkills}`
          skippedSkills.push({ moduleId, reason: skillSkippedReason })
        } else if (await hasSymlinkSegmentInSubpath(sandboxDir, relSkillFile)) {
          skillSkippedReason = 'symlink_target_blocked'
          skippedSkills.push({ moduleId, reason: skillSkippedReason })
        } else {
          const prevRec = prevSkills[skillName]
          const isCacheHit =
            prevRec &&
            prevRec.fileId === bucket.skillFile.id &&
            prevRec.sha256 === bucket.skillFile.sha256 &&
            prevRec.remotePath === bucket.skillRemotePath &&
            (await isRegularNonSymlinkFile(sandboxDir, relSkillFile))

          if (isCacheHit) {
            reusedCachedCount += 1
            skillSynced = true
            localSkillPath = relSkillFile
            syncedSkills.push(skillName)
            nextManifestSkills[skillName] = prevRec
          } else {
            try {
              const fetched = await readSkillBytesSafe(bucket.skillFile, options.client, maxSkillBytes)
              if ('skippedReason' in fetched) {
                skillSkippedReason = fetched.skippedReason
                skippedSkills.push({ moduleId, reason: skillSkippedReason })
              } else if (fetched.bytes.includes(0)) {
                skillSkippedReason = 'binary_content_rejected'
                skippedSkills.push({ moduleId, reason: skillSkippedReason })
              } else {
                const rawText = Buffer.from(fetched.bytes).toString('utf8')
                if (!rawText.trim()) {
                  skillSkippedReason = 'empty_skill_content'
                  skippedSkills.push({ moduleId, reason: skillSkippedReason })
                } else {
                  if (fetched.fromDownload) downloadedCount += 1
                  const rendered = ensureVaultModuleSkillFrontmatter(rawText, moduleId, {
                    description: bucket.skillFile.description,
                    remotePath: bucket.skillRemotePath,
                  })
                  if (!(await hasSymlinkSegmentInSubpath(sandboxDir, relSkillFile))) {
                    const res = await writeTextFileAtomicIfChanged(path.join(sandboxDir, relSkillFile), rendered)
                    if (res.written) skillFilesWritten += 1
                    skillSynced = true
                    localSkillPath = relSkillFile
                    syncedSkills.push(skillName)
                    nextManifestSkills[skillName] = {
                      fileId: bucket.skillFile.id,
                      remotePath: bucket.skillRemotePath,
                      sha256: bucket.skillFile.sha256,
                    }
                  } else {
                    skillSkippedReason = 'symlink_target_blocked'
                    skippedSkills.push({ moduleId, reason: skillSkippedReason })
                  }
                }
              }
            } catch (err) {
              skillSkippedReason = err instanceof Error ? err.message.slice(0, 120) : 'sync_error'
              skippedSkills.push({ moduleId, reason: skillSkippedReason })
            }
          }
        }
      }

      moduleIndexEntries.push({
        moduleId,
        skillName: bucket.skillName,
        skillFileId: bucket.skillFile?.id ?? null,
        skillPath: bucket.skillRemotePath,
        localSkillPath,
        skillSynced,
        skillSkippedReason,
        files: bucket.files,
      })
    }

    const activeSkillSet = new Set(syncedSkills)
    for (const prevName of Object.keys(prevSkills).sort()) {
      if (!activeSkillSet.has(prevName)) await pruneManagedSkillDir(prevName)
    }

    const indexDoc: VaultAssetsIndex = {
      version: 1,
      scope: 'shared_customer',
      ownerSubject: owner,
      totalAssets: tenantAssets.length,
      moduleSkillCount: syncedSkills.length,
      categories: { 'data-schemas': dataSchemas, styles, charts, modules: moduleIndexEntries },
    }
    if (!(await hasSymlinkSegmentInSubpath(sandboxDir, VAULT_ASSETS_INDEX_REL_PATH))) {
      await mkdir(vaultAssetsDir, { recursive: true })
      const idxRes = await writeTextFileAtomicIfChanged(indexPath, `${JSON.stringify(indexDoc, null, 2)}\n`)
      indexWritten = idxRes.written
    }

    const manifestDoc: ManagedVaultAssetsManifest = {
      version: 1,
      ownerSubject: owner,
      skills: nextManifestSkills,
    }
    if (!(await hasSymlinkSegmentInSubpath(sandboxDir, `.agents/vault-assets/${VAULT_ASSETS_MANIFEST_FILENAME}`))) {
      await writeTextFileAtomicIfChanged(manifestPath, `${JSON.stringify(manifestDoc, null, 2)}\n`)
    }

    if (syncedSkills.length > 0) {
      skillsJsonWritten = (await upsertSkillsJson(skillsJsonPath, VAULT_ASSETS_SKILLS_ENTRY_PATH)).written
    } else {
      skillsJsonWritten = (await removeSkillsJsonEntry(skillsJsonPath, VAULT_ASSETS_SKILLS_ENTRY_PATH)).written
    }

    return {
      ownerSubject: owner,
      indexPath,
      skillsDir,
      manifestPath,
      totalAssets: tenantAssets.length,
      syncedSkills,
      downloadedCount,
      reusedCachedCount,
      removedSkills,
      skippedSkills,
      indexWritten,
      skillsJsonWritten,
      skippedNoOp: !indexWritten && !skillsJsonWritten && skillFilesWritten === 0 && removedSkills.length === 0,
    }
  })
}
