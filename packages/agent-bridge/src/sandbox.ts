// Local isolated project sandbox & Dual-Layer Spaces synchronization + durable cursor persistence.
// Stores project space (`inputs/`, `working/`, `deliverables/`, `vault/`) alongside mounted
// Shared Space (`shared/studio/`, `shared/customer/`) and `.ar-sync-state.json` under `<workDir>/prj_<id>/`.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { BridgeProjectSpacesResponse, SharedSpaceScope, SpaceFile } from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'
import { resolveSafeSandboxPath, safeProjectDirName, sanitizeSegment } from './path-safety.ts'

export interface SyncStateFileEntry {
  fileId: string
  area: string
  remotePath: string
  localPath: string
  sha256: string
  bytes: number
  uploadedBy?: 'customer' | 'agent'
  createdAt?: string
  originalRelativePath?: string | null
}

export interface SyncStateSharedFileEntry {
  fileId: string
  scope: SharedSpaceScope
  remotePath: string
  filename: string
  localPath: string
  sha256: string
  bytes: number
  description?: string
}

export interface ProjectSyncState {
  projectId: string
  lastEventSeq: number
  lastSyncedAt: string
  files: Record<string, SyncStateFileEntry>
  sharedFiles: Record<string, SyncStateSharedFileEntry>
}

export interface SyncSandboxResult {
  projectId: string
  sandboxDir: string
  projectMetadataPath: string
  vaultProfilePath: string | null
  vaultItemsPath: string | null
  downloaded: SyncStateFileEntry[]
  skipped: SyncStateFileEntry[]
  sharedStudioCount: number
  sharedCustomerCount: number
  sharedFiles: SyncStateSharedFileEntry[]
  sharedDownloaded: SyncStateSharedFileEntry[]
  sharedSkipped: SyncStateSharedFileEntry[]
  prunedSharedFiles: SyncStateSharedFileEntry[]
  vaultItemsCount: number
  lastEventSeq: number
}

const SYNC_STATE_FILENAME = '.ar-sync-state.json'
const WATCH_STATE_FILENAME = '.ar-watch-state.json'

export interface SandboxDirOptions {
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export function getProjectSandboxDir(
  workDir: string,
  projectId: string,
  options?: SandboxDirOptions,
): string {
  const projectDirName = safeProjectDirName(projectId)
  const legacyDir = path.resolve(workDir, projectDirName)
  const rawProfileId = options?.isolationProfileId?.trim()
  if (!rawProfileId) {
    return legacyDir
  }
  const safeProfileId = sanitizeSegment(rawProfileId)
  if (!options?.strictIsolation) {
    const legacyStatePath = path.join(legacyDir, WATCH_STATE_FILENAME)
    if (existsSync(legacyStatePath)) {
      return legacyDir
    }
  }
  return path.resolve(workDir, 'profiles', safeProfileId, projectDirName)
}

async function readSyncState(projectDir: string, projectId: string): Promise<ProjectSyncState> {
  const statePath = path.join(projectDir, SYNC_STATE_FILENAME)
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProjectSyncState>
    return {
      projectId,
      lastEventSeq: typeof parsed.lastEventSeq === 'number' ? parsed.lastEventSeq : 0,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : new Date(0).toISOString(),
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
      sharedFiles: parsed.sharedFiles && typeof parsed.sharedFiles === 'object' ? parsed.sharedFiles : {},
    }
  } catch {
    return {
      projectId,
      lastEventSeq: 0,
      lastSyncedAt: new Date(0).toISOString(),
      files: {},
      sharedFiles: {},
    }
  }
}

async function renameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const delays = [2, 5, 10, 20, 40, 80]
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

async function writeFileAtomic(targetPath: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, content)
  await renameWithRetry(tmpPath, targetPath)
}

async function writeSyncStateAtomic(projectDir: string, state: ProjectSyncState): Promise<void> {
  const statePath = path.join(projectDir, SYNC_STATE_FILENAME)
  await writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

const syncProjectMutexes = new Map<string, Promise<void>>()

async function withProjectSyncLock<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = syncProjectMutexes.get(projectDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  syncProjectMutexes.set(projectDir, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (syncProjectMutexes.get(projectDir) === chained) {
      syncProjectMutexes.delete(projectDir)
    }
  }
}

async function localFileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

function isContainedInside(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

export async function readProjectCursor(
  workDir: string,
  projectId: string,
  options?: SandboxDirOptions,
): Promise<number> {
  const projectDir = getProjectSandboxDir(workDir, projectId, options)
  const state = await readSyncState(projectDir, projectId)
  return state.lastEventSeq
}

export async function writeProjectCursor(
  workDir: string,
  projectId: string,
  lastEventSeq: number,
  options?: SandboxDirOptions,
): Promise<void> {
  const projectDir = getProjectSandboxDir(workDir, projectId, options)
  const state = await readSyncState(projectDir, projectId)
  if (lastEventSeq > state.lastEventSeq) {
    state.lastEventSeq = lastEventSeq
    await writeSyncStateAtomic(projectDir, state)
  }
}

/**
 * Sync remote project space (`inputs/`, `working/`, `deliverables/`, mounted `vault/`)
 * AND Dual-Layer Shared Spaces (`shared/studio/`, `shared/customer/`) into an isolated local folder.
 * Uses SHA-256 checksums to skip unchanged files, prunes deleted shared files cleanly,
 * and gracefully falls back to `/sandbox` alone on legacy servers that return 404 for `/spaces`.
 */
export async function syncProjectSandbox(
  client: AgentBridgeClient,
  projectId: string,
  workDir: string,
  options?: SandboxDirOptions,
): Promise<SyncSandboxResult> {
  const projectDir = getProjectSandboxDir(workDir, projectId, options)
  return withProjectSyncLock(projectDir, async () => {
    const manifest = await client.getSandbox(projectId)

    let spaces: BridgeProjectSpacesResponse | null = null
    try {
      spaces = await client.getProjectSpaces(projectId)
    } catch (err) {
      if (!(err instanceof BridgeHttpError && err.status === 404)) {
        throw err
      }
    }

    const sharedRootDir = path.join(projectDir, 'shared')

  await Promise.all([
    mkdir(path.join(projectDir, 'inputs'), { recursive: true }),
    mkdir(path.join(projectDir, 'working'), { recursive: true }),
    mkdir(path.join(projectDir, 'deliverables'), { recursive: true }),
    mkdir(path.join(projectDir, 'vault'), { recursive: true }),
    mkdir(path.join(sharedRootDir, 'studio'), { recursive: true }),
    mkdir(path.join(sharedRootDir, 'customer'), { recursive: true }),
  ])

  const state = await readSyncState(projectDir, projectId)
  const downloaded: SyncStateFileEntry[] = []
  const skipped: SyncStateFileEntry[] = []

  for (const file of manifest.files) {
    const destPath = resolveSafeSandboxPath(projectDir, file.area, file.path)
    const prev = state.files[file.id]
    if (
      prev &&
      prev.sha256 === file.sha256 &&
      prev.localPath === destPath &&
      (await localFileExists(destPath))
    ) {
      const refreshed: SyncStateFileEntry = {
        ...prev,
        uploadedBy: file.uploadedBy,
        createdAt: file.createdAt,
        originalRelativePath: file.originalRelativePath ?? null,
      }
      state.files[file.id] = refreshed
      skipped.push(refreshed)
      continue
    }

    const { bytes } = await client.downloadFile(projectId, file.id, file.sha256)
    await mkdir(path.dirname(destPath), { recursive: true })
    await writeFile(destPath, bytes)

    const entry: SyncStateFileEntry = {
      fileId: file.id,
      area: file.area,
      remotePath: file.path,
      localPath: destPath,
      sha256: file.sha256,
      bytes: bytes.byteLength,
      uploadedBy: file.uploadedBy,
      createdAt: file.createdAt,
      originalRelativePath: file.originalRelativePath ?? null,
    }
    state.files[file.id] = entry
    downloaded.push(entry)
  }

  // Sync Dual-Layer Shared Spaces (`shared/studio/` + `shared/customer/`) with SHA-256 skip & stale pruning
  const sharedFiles: SyncStateSharedFileEntry[] = []
  const sharedDownloaded: SyncStateSharedFileEntry[] = []
  const sharedSkipped: SyncStateSharedFileEntry[] = []
  const prunedSharedFiles: SyncStateSharedFileEntry[] = []
  let sharedStudioCount = 0
  let sharedCustomerCount = 0

  if (spaces) {
    const remoteSharedList: Array<{ subdir: 'studio' | 'customer'; file: SpaceFile }> = [
      ...spaces.sharedStudio.map((file) => ({ subdir: 'studio' as const, file })),
      ...spaces.sharedCustomer.map((file) => ({ subdir: 'customer' as const, file })),
    ]
    sharedStudioCount = spaces.sharedStudio.length
    sharedCustomerCount = spaces.sharedCustomer.length

    const activeSharedIds = new Set<string>()

    for (const { subdir, file } of remoteSharedList) {
      activeSharedIds.add(file.id)
      const destPath = resolveSafeSandboxPath(sharedRootDir, subdir, file.path)
      const prev = state.sharedFiles[file.id]

      if (
        prev &&
        prev.sha256 === file.sha256 &&
        prev.localPath === destPath &&
        (await localFileExists(destPath))
      ) {
        const refreshed: SyncStateSharedFileEntry = {
          ...prev,
          filename: file.filename,
          ...(file.description ? { description: file.description } : {}),
        }
        state.sharedFiles[file.id] = refreshed
        sharedSkipped.push(refreshed)
        sharedFiles.push(refreshed)
        continue
      }

      // If file moved path, remove old local path cleanly before writing new path
      if (prev && prev.localPath !== destPath && isContainedInside(sharedRootDir, prev.localPath)) {
        await rm(prev.localPath, { force: true }).catch(() => {})
      }

      const { bytes } = await client.downloadSpaceFile(file.id, file.sha256)
      await mkdir(path.dirname(destPath), { recursive: true })
      await writeFile(destPath, bytes)

      const entry: SyncStateSharedFileEntry = {
        fileId: file.id,
        scope: file.scope,
        remotePath: file.path,
        filename: file.filename,
        localPath: destPath,
        sha256: file.sha256,
        bytes: bytes.byteLength,
        ...(file.description ? { description: file.description } : {}),
      }
      state.sharedFiles[file.id] = entry
      sharedDownloaded.push(entry)
      sharedFiles.push(entry)
    }

    // Prune shared files that were deleted remotely
    for (const [trackedId, trackedEntry] of Object.entries({ ...state.sharedFiles })) {
      if (activeSharedIds.has(trackedId)) continue
      if (isContainedInside(sharedRootDir, trackedEntry.localPath)) {
        await rm(trackedEntry.localPath, { force: true }).catch(() => {})
      }
      delete state.sharedFiles[trackedId]
      prunedSharedFiles.push(trackedEntry)
    }
  }

  const projectMetadataPath = path.join(projectDir, 'project.json')
  await writeFileAtomic(projectMetadataPath, `${JSON.stringify(manifest.project, null, 2)}\n`)

  let vaultProfilePath: string | null = null
  let vaultItemsPath: string | null = null
  let vaultItemsCount = 0

  if (manifest.vault) {
    vaultProfilePath = path.join(projectDir, 'vault', 'profile.json')
    vaultItemsPath = path.join(projectDir, 'vault', 'items.json')
    vaultItemsCount = manifest.vault.items.length
    await writeFileAtomic(vaultProfilePath, `${JSON.stringify(manifest.vault.profile, null, 2)}\n`)
    await writeFileAtomic(vaultItemsPath, `${JSON.stringify(manifest.vault.items, null, 2)}\n`)
  }

  state.lastSyncedAt = new Date().toISOString()
  await writeSyncStateAtomic(projectDir, state)

  return {
    projectId,
    sandboxDir: projectDir,
    projectMetadataPath,
    vaultProfilePath,
    vaultItemsPath,
    downloaded,
    skipped,
    sharedStudioCount,
    sharedCustomerCount,
    sharedFiles,
    sharedDownloaded,
    sharedSkipped,
    prunedSharedFiles,
    vaultItemsCount,
    lastEventSeq: state.lastEventSeq,
  }
  })
}
