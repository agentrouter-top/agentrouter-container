// Cloud-First workspace preparation, file-id basename map construction, and studio-notes reconciliation.
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BridgeExternalRefFileDescriptor,
  DirectoryIndex,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { sanitizeSegment } from '../path-safety.ts'
import {
  getProjectSandboxDir,
  syncProjectSandbox,
  type SyncStateExternalFileEntry,
  type SyncStateFileEntry,
} from '../sandbox.ts'
import { syncProjectAssetLock } from './asset-lock-sync.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { hasPendingDispatchFile, readStudioNotes } from './state.ts'
import { STUDIO_NOTES_FILENAME, type PromptSyncResult } from './types.ts'
import { isVoiceEventAttachment } from './voice.ts'
import { ensureCloudWorkspaceAgentsMd } from './workspace-agents-md.ts'
import { syncRecipeSkillsToWorkDir } from './recipe-skills-sync.ts'
import { syncVaultAssetsToWorkspace } from './vault-assets-sync.ts'
import { ensureCloudWorkspaceSkills } from './workspace-skills.ts'

export function buildKnownFileNameMap(syncResult: PromptSyncResult): Map<string, string> {
  const map = new Map<string, string>()
  for (const f of [...syncResult.downloaded, ...syncResult.skipped]) {
    const base = f.remotePath.split(/[/\\]+/).filter(Boolean).pop()
    if (f.fileId && base) map.set(f.fileId, base)
  }
  for (const sf of syncResult.sharedFiles ?? []) {
    const name = sf.filename || sf.remotePath.split(/[/\\]+/).filter(Boolean).pop()
    if (sf.fileId && name) map.set(sf.fileId, name)
  }
  for (const ef of syncResult.externalFiles ?? []) {
    const name = ef.filename || ef.mountRelPath.split(/[/\\]+/).filter(Boolean).pop()
    if (ef.sourceFileId && name) map.set(ef.sourceFileId, name)
  }
  for (const er of syncResult.externalRefs ?? []) {
    const name = er.filename || er.mountRelPath.split(/[/\\]+/).filter(Boolean).pop()
    if (er.sourceFileId && name && !map.has(er.sourceFileId)) map.set(er.sourceFileId, name)
  }
  return map
}

export async function prepareTurnWorkspace(
  ctx: WatchDaemonContext,
  projectId: string,
  newCustomerEvents: readonly ProjectEvent[] = [],
): Promise<{
  syncResult: PromptSyncResult
  turnTempDir: string | null
  assetLockSha256: string | null
}> {
  const sandboxOpts = ctx.getSandboxOptions()
  const activeRecipeId =
    ctx.rt.agentProfileCache?.recipe?.trim() || ctx.rt.containerCache?.id?.trim() || null
  const syncSandboxRecipeSkills = async (targetDir: string) => {
    if (!activeRecipeId) return
    await syncRecipeSkillsToWorkDir({ workDir: targetDir, recipeId: activeRecipeId }).catch((err) => {
      ctx.log('WARN', 'sandbox_recipe_skills_sync_failed', {
        projectId,
        recipeId: activeRecipeId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }
  if (ctx.workspaceMode === 'legacy_sync') {
    const syncResult = await syncProjectSandbox(
      ctx.client,
      projectId,
      ctx.config.workDir,
      sandboxOpts,
    )
    await syncSandboxRecipeSkills(syncResult.sandboxDir)
    const legacyOwner =
      ctx.knownProjects.get(projectId)?.subject ??
      (syncResult.sharedCustomerCount > 0 && typeof ctx.client.getProjectSpaces === 'function'
        ? await ctx.client.getProjectSpaces(projectId).then((s) => s.ownerSubject).catch(() => null)
        : null)
    if (legacyOwner) {
      await syncVaultAssetsToWorkspace({
        sandboxDir: syncResult.sandboxDir,
        ownerSubject: legacyOwner,
        sharedFiles: (syncResult.sharedFiles ?? []).map((sf) => ({
          id: sf.fileId,
          scope: sf.scope,
          ownerSubject: sf.scope === 'shared_customer' ? legacyOwner : null,
          path: sf.remotePath,
          filename: sf.filename,
          sizeBytes: sf.bytes,
          sha256: sf.sha256,
          description: sf.description ?? null,
          localPath: sf.localPath,
        })),
        client: ctx.client,
      }).catch((err) => {
        ctx.log('WARN', 'sandbox_vault_assets_sync_failed', {
          projectId,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }
    return { syncResult, turnTempDir: null, assetLockSha256: null }
  }

  // Cloud-First Standard Workspace mode (`cloud_mcp`):
  // Zero full-directory customer file downloads! Only fetch lightweight cloud metadata,
  // keep the managed Business-Partner `AGENTS.md` + built-in Knowledge Skills up-to-date,
  // and create a disposable per-turn temp folder for on-demand binary/voice fetches.
  const sandboxDir = getProjectSandboxDir(ctx.config.workDir, projectId, sandboxOpts)
  await mkdir(sandboxDir, { recursive: true })
  const lockSync = await syncProjectAssetLock({
    sandboxDir,
    projectId,
    projectTitle: ctx.knownProjects.get(projectId)?.title ?? null,
    container: ctx.rt.containerCache,
    agentProfile: ctx.rt.agentProfileCache,
    client: ctx.client,
    onWarn: (event, fields) => ctx.log('WARN', event, fields),
  })
  if (lockSync.source !== 'cloud_lock' && !lockSync.activeLock) {
    await Promise.all([
      ensureCloudWorkspaceAgentsMd({
        sandboxDir,
        projectId,
        projectTitle: ctx.knownProjects.get(projectId)?.title ?? null,
        container: ctx.rt.containerCache,
        agentProfile: ctx.rt.agentProfileCache,
      }),
      ensureCloudWorkspaceSkills({
        sandboxDir,
        recipeId: ctx.rt.agentProfileCache?.recipe ?? ctx.rt.containerCache?.id ?? null,
      }),
    ])
  }
  // Sync site-specific recipe mode & quality-floor skills directly into <sandboxDir>/.agents/skills/
  // (unconditionally — including under cloud_lock — so relative .agents/skills/<skillName>/SKILL.md exists from cwd=sandboxDir).
  await syncSandboxRecipeSkills(sandboxDir)
  const assetLockSha256 = lockSync.activeLock?.lockSha256 ?? null
  const turnTempDir = path.join(
    sandboxDir,
    '.turn-tmp',
    `${Date.now()}_${randomUUID().slice(0, 8)}`,
  )
  await mkdir(turnTempDir, { recursive: true })

  let projectFiles: SyncStateFileEntry[] = []
  let sharedFiles: Array<{
    fileId: string
    scope: 'shared_studio' | 'shared_customer'
    remotePath: string
    filename: string
    localPath: string
    sha256: string
    bytes: number
    description?: string
  }> = []
  let sharedStudioCount = 0
  let sharedCustomerCount = 0
  let externalRefs: BridgeExternalRefFileDescriptor[] = []
  let directoryIndex: DirectoryIndex | null = null
  let vaultItemsCount = 0
  let lastEventSeq = 0
  let spacesLoaded = false
  let sharedOwnerSubject: string | null = ctx.knownProjects.get(projectId)?.subject ?? null
  let rawSharedCustomerForAssets: Array<{
    id: string
    scope: 'shared_customer'
    ownerSubject: string | null
    path: string
    filename: string
    mimeType?: string
    sizeBytes: number
    sha256: string
    description?: string | null
    tags?: readonly string[]
    updatedAt?: string | null
  }> = []

  try {
    const spaces = await ctx.client.getProjectSpaces(projectId)
    spacesLoaded = true
    sharedOwnerSubject = spaces.ownerSubject ?? sharedOwnerSubject
    rawSharedCustomerForAssets = (spaces.sharedCustomer ?? []).map((f) => ({
      id: f.id,
      scope: 'shared_customer' as const,
      ownerSubject: f.ownerSubject ?? null,
      path: f.path,
      filename: f.filename,
      mimeType: f.mimeType,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256,
      description: f.description ?? null,
      tags: f.tags ?? [],
      updatedAt: f.updatedAt ?? null,
    }))
    sharedStudioCount = spaces.sharedStudio.length
    sharedCustomerCount = spaces.sharedCustomer.length
    externalRefs = spaces.externalRefs ?? []
    directoryIndex = spaces.directoryIndex ?? null
    projectFiles = spaces.projectFiles.map((f) => ({
      fileId: f.id,
      area: f.area,
      remotePath: f.path,
      localPath: `cloud://${projectId}/${f.area}/${f.path}`,
      sha256: f.sha256,
      bytes: f.bytes,
      uploadedBy: f.uploadedBy,
      createdAt: f.createdAt,
      originalRelativePath: f.originalRelativePath ?? null,
    }))
    sharedFiles = [
      ...spaces.sharedStudio.map((f) => ({
        fileId: f.id,
        scope: 'shared_studio' as const,
        remotePath: f.path,
        filename: f.filename,
        localPath: `cloud://shared/studio/${f.path}`,
        sha256: f.sha256,
        bytes: f.sizeBytes,
        ...(f.description ? { description: f.description } : {}),
      })),
      ...spaces.sharedCustomer.map((f) => ({
        fileId: f.id,
        scope: 'shared_customer' as const,
        remotePath: f.path,
        filename: f.filename,
        localPath: `cloud://shared/customer/${f.path}`,
        sha256: f.sha256,
        bytes: f.sizeBytes,
        ...(f.description ? { description: f.description } : {}),
      })),
    ]
  } catch (err) {
    if (!(err instanceof BridgeHttpError && err.status === 404)) throw err
    const manifest = await ctx.client.getSandbox(projectId)
    vaultItemsCount = manifest.vault?.items.length ?? 0
    lastEventSeq = manifest.project.lastEventSeq
    externalRefs = manifest.externalRefs ?? []
    directoryIndex = manifest.directoryIndex ?? null
    projectFiles = manifest.files.map((f) => ({
      fileId: f.id,
      area: f.area,
      remotePath: f.path,
      localPath: `cloud://${projectId}/${f.area}/${f.path}`,
      sha256: f.sha256,
      bytes: f.bytes,
      uploadedBy: f.uploadedBy,
      createdAt: f.createdAt,
      originalRelativePath: f.originalRelativePath ?? null,
    }))
  }

  // Surface tenant-isolated customer Shared Vault assets (assets/{data-schemas,styles,charts,modules}/
  // + co-located module SKILL.md) into <sandboxDir>/.agents/vault-assets/ unconditionally (including cloud_lock).
  // Only sync when getProjectSpaces succeeded so a 404 fallback never wipes cached vault assets.
  if (spacesLoaded && sharedOwnerSubject) {
    await syncVaultAssetsToWorkspace({
      sandboxDir,
      ownerSubject: sharedOwnerSubject,
      sharedFiles: rawSharedCustomerForAssets,
      client: ctx.client,
    }).catch((err) => {
      ctx.log('WARN', 'sandbox_vault_assets_sync_failed', {
        projectId,
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }

  // On-demand single-file download ONLY for newly arrived voice audio attachments into disposable turnTempDir
  const downloadedVoice: SyncStateFileEntry[] = []
  const voiceFileIds = new Set<string>()
  for (const evt of newCustomerEvents) {
    if (evt.actor.role !== 'customer' || evt.payload.kind !== 'text') continue
    for (const att of evt.payload.attachments) {
      if (isVoiceEventAttachment(att)) {
        voiceFileIds.add(att.fileId)
      }
    }
  }
  if (voiceFileIds.size > 0) {
    const voiceDir = path.join(turnTempDir, 'voice')
    await mkdir(voiceDir, { recursive: true })
    for (const fileId of voiceFileIds) {
      const meta = projectFiles.find((f) => f.fileId === fileId)
      try {
        const dl = await ctx.client.downloadFile(projectId, fileId, meta?.sha256)
        const safeName = sanitizeSegment(
          meta ? path.posix.basename(meta.remotePath) : `${fileId}.webm`,
        )
        const voiceLocalPath = path.join(voiceDir, `${sanitizeSegment(fileId)}_${safeName}`)
        await writeFile(voiceLocalPath, dl.bytes)
        downloadedVoice.push({
          fileId,
          area: 'inputs',
          remotePath: meta?.remotePath ?? `voice/${safeName}`,
          localPath: voiceLocalPath,
          sha256: dl.sha256,
          bytes: dl.bytes.byteLength,
        })
      } catch {
        // Non-fatal: voice download failure shouldn't crash the turn
      }
    }
  }

  const voiceIdSet = new Set(downloadedVoice.map((v) => v.fileId))
  const remainingSkipped = projectFiles.filter((f) => !voiceIdSet.has(f.fileId))
  const externalFiles: SyncStateExternalFileEntry[] = externalRefs.map((ref) => ({
    refId: ref.refId,
    sourceKind: ref.sourceKind,
    sourceProjectId: ref.sourceProjectId ?? null,
    sourceFileId: ref.sourceFileId,
    mountName: ref.mountName,
    mountRelPath: ref.mountRelPath,
    filename: ref.filename,
    mimeType: ref.mimeType,
    localPath: `cloud://external/${ref.refId}/${ref.mountRelPath}`,
    sha256: ref.sha256,
    bytes: ref.bytes,
    readOnly: true,
    downloadPath: ref.downloadPath,
  }))

  const syncResult: PromptSyncResult = {
    projectId,
    sandboxDir,
    projectMetadataPath: path.join(sandboxDir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    downloaded: downloadedVoice,
    skipped: remainingSkipped,
    sharedStudioCount,
    sharedCustomerCount,
    sharedFiles,
    sharedDownloaded: [],
    sharedSkipped: sharedFiles,
    prunedSharedFiles: [],
    externalRefs,
    externalFiles,
    externalDownloaded: [],
    externalSkipped: externalFiles,
    externalMoved: [],
    prunedExternalFiles: [],
    vaultItemsCount,
    lastEventSeq,
    cloudMode: true,
    directoryIndex,
  }
  return { syncResult, turnTempDir, assetLockSha256 }
}

export async function reconcileConsumedStudioNotes(
  ctx: WatchDaemonContext,
  sandboxDir: string,
  notesBefore: string,
  projectId?: string,
): Promise<void> {
  if (!notesBefore) return
  if (projectId && ctx.getProjectActiveWorkerCount(projectId) > 0) return
  if (await hasPendingDispatchFile(sandboxDir)) return
  const notesPath = path.join(sandboxDir, STUDIO_NOTES_FILENAME)
  const notesAfter = await readStudioNotes(sandboxDir)
  if (!notesAfter) return
  if (notesAfter === notesBefore) {
    await rm(notesPath, { force: true }).catch(() => {})
    return
  }
  if (notesAfter.startsWith(notesBefore)) {
    const remaining = notesAfter.slice(notesBefore.length).trimStart()
    if (!remaining) {
      await rm(notesPath, { force: true }).catch(() => {})
    } else {
      await writeFile(notesPath, remaining, 'utf8').catch(() => {})
    }
  }
}
