// Local isolated project sandbox & Dual-Layer Spaces synchronization + durable cursor persistence.
// Stores project space (`inputs/`, `working/`, `deliverables/`, `vault/`), mounted
// Shared Space (`shared/studio/`, `shared/customer/`), read-only External Refs (`external/<refId>/...`),
// and `.ar-sync-state.json` under `<workDir>/prj_<id>/`.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BridgeExternalRefFileDescriptor,
  BridgeProjectSpacesResponse,
  DirectoryIndex,
  LifecycleBucket,
  SandboxFileDescriptor,
  SharedSpaceScope,
  SpaceFile,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from './client.ts'
import {
  assertPathSafelyInsideRoot,
  isPathSafelyInsideRoot,
  resolveSafeSandboxPath,
  safeProjectDirName,
  sanitizeSegment,
} from './path-safety.ts'

export interface SyncStateFileEntry {
  fileId: string
  area: string
  remotePath: string
  localPath: string
  sha256: string
  bytes: number
  uploadedBy?: 'customer' | 'agent'
  createdAt?: string
  updatedAt?: string
  originalRelativePath?: string | null
  lifecycleBucket?: LifecycleBucket | null
  versionNum?: number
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

export interface SyncStateExternalFileEntry {
  refId: string
  sourceKind: 'personal_space' | 'project'
  sourceProjectId: string | null
  sourceFileId: string
  mountName: string
  mountRelPath: string
  filename: string
  mimeType: string
  localPath: string
  sha256: string
  bytes: number
  readOnly: true
  downloadPath?: string
}

export interface ProjectSyncState {
  projectId: string
  lastEventSeq: number
  lastSyncedAt: string
  files: Record<string, SyncStateFileEntry>
  sharedFiles: Record<string, SyncStateSharedFileEntry>
  externalFiles?: Record<string, SyncStateExternalFileEntry>
}

export interface SyncSandboxResult {
  projectId: string
  sandboxDir: string
  projectMetadataPath: string
  vaultProfilePath: string | null
  vaultItemsPath: string | null
  downloaded: SyncStateFileEntry[]
  skipped: SyncStateFileEntry[]
  moved?: SyncStateFileEntry[]
  prunedFiles?: SyncStateFileEntry[]
  sharedStudioCount: number
  sharedCustomerCount: number
  sharedFiles: SyncStateSharedFileEntry[]
  sharedDownloaded: SyncStateSharedFileEntry[]
  sharedSkipped: SyncStateSharedFileEntry[]
  prunedSharedFiles: SyncStateSharedFileEntry[]
  externalRefs?: BridgeExternalRefFileDescriptor[]
  externalFiles?: SyncStateExternalFileEntry[]
  externalDownloaded?: SyncStateExternalFileEntry[]
  externalSkipped?: SyncStateExternalFileEntry[]
  externalMoved?: SyncStateExternalFileEntry[]
  prunedExternalFiles?: SyncStateExternalFileEntry[]
  vaultItemsCount: number
  lastEventSeq: number
  directoryIndex?: DirectoryIndex | null
}

const SYNC_STATE_FILENAME = '.ar-sync-state.json'
const WATCH_STATE_FILENAME = '.ar-watch-state.json'
const PROJECT_AREAS = ['inputs', 'working', 'deliverables'] as const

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
  if (!rawProfileId) return legacyDir
  const safeProfileId = sanitizeSegment(rawProfileId)
  if (!options?.strictIsolation && existsSync(path.join(legacyDir, WATCH_STATE_FILENAME))) {
    return legacyDir
  }
  return path.resolve(workDir, 'profiles', safeProfileId, projectDirName)
}

async function readSyncState(projectDir: string, projectId: string): Promise<ProjectSyncState> {
  try {
    const raw = await readFile(path.join(projectDir, SYNC_STATE_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as Partial<ProjectSyncState>
    return {
      projectId,
      lastEventSeq: typeof parsed.lastEventSeq === 'number' ? parsed.lastEventSeq : 0,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : new Date(0).toISOString(),
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
      sharedFiles: parsed.sharedFiles && typeof parsed.sharedFiles === 'object' ? parsed.sharedFiles : {},
      externalFiles: parsed.externalFiles && typeof parsed.externalFiles === 'object' ? parsed.externalFiles : {},
    }
  } catch {
    return {
      projectId,
      lastEventSeq: 0,
      lastSyncedAt: new Date(0).toISOString(),
      files: {},
      sharedFiles: {},
      externalFiles: {},
    }
  }
}

async function renameWithRetry(
  srcPath: string,
  targetPath: string,
  options: { removeSrcOnFailure?: boolean } = {},
): Promise<void> {
  const delays = [2, 5, 10, 20, 40, 80]
  for (let i = 0; ; i += 1) {
    try {
      await rename(srcPath, targetPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i < delays.length) {
        await new Promise((r) => setTimeout(r, delays[i]!))
        continue
      }
      if (options.removeSrcOnFailure) {
        await rm(srcPath, { force: true }).catch(() => {})
      }
      throw err
    }
  }
}

async function writeFileAtomic(targetPath: string, content: string | Uint8Array, containmentRoot?: string): Promise<void> {
  if (containmentRoot) await assertPathSafelyInsideRoot(containmentRoot, targetPath)
  await mkdir(path.dirname(targetPath), { recursive: true })
  if (containmentRoot) await assertPathSafelyInsideRoot(containmentRoot, targetPath)
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, content)
  await renameWithRetry(tmpPath, targetPath, { removeSrcOnFailure: true })
}

async function writeSyncStateAtomic(projectDir: string, state: ProjectSyncState): Promise<void> {
  await writeFileAtomic(path.join(projectDir, SYNC_STATE_FILENAME), `${JSON.stringify(state, null, 2)}\n`, projectDir)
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
    const st = await lstat(filePath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function isContainedInside(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath))
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

function pathMapKey(p: string): string {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSamePathOnPlatform(a: string, b: string): boolean {
  return pathMapKey(a) === pathMapKey(b)
}

async function makeWritableBeforeMutation(filePath: string): Promise<void> {
  await chmod(filePath, 0o644).catch(() => {})
}

async function makeReadOnlyOnPosix(filePath: string): Promise<void> {
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o444).catch(() => {})
  }
}

/**
 * Remove empty parent directories strictly inside `stopRootDir` (never deletes `stopRootDir` itself).
 */
async function pruneEmptyParentDirs(filePath: string, stopRootDir: string): Promise<void> {
  const resolvedStop = path.resolve(stopRootDir)
  let currentDir = path.dirname(path.resolve(filePath))
  while (await isPathSafelyInsideRoot(resolvedStop, currentDir)) {
    try {
      if ((await readdir(currentDir)).length > 0) break
      await rmdir(currentDir)
      currentDir = path.dirname(currentDir)
    } catch {
      break
    }
  }
}

function resolveProjectAreaRoot(projectDir: string, filePath: string, fallbackArea?: string): string | null {
  for (const area of PROJECT_AREAS) {
    const areaRoot = path.join(projectDir, area)
    if (isContainedInside(areaRoot, filePath)) return areaRoot
  }
  return fallbackArea && (PROJECT_AREAS as readonly string[]).includes(fallbackArea) ? path.join(projectDir, fallbackArea) : null
}

function buildProjectFileEntry(
  file: SandboxFileDescriptor,
  localPath: string,
  bytes = file.bytes,
): SyncStateFileEntry {
  return {
    fileId: file.id,
    area: file.area,
    remotePath: file.path,
    localPath,
    sha256: file.sha256,
    bytes,
    uploadedBy: file.uploadedBy,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt ?? file.createdAt,
    originalRelativePath: file.originalRelativePath ?? null,
    ...(file.lifecycleBucket !== undefined ? { lifecycleBucket: file.lifecycleBucket } : {}),
    ...(file.versionNum !== undefined ? { versionNum: file.versionNum } : {}),
  }
}

function buildExternalFileEntry(
  ref: BridgeExternalRefFileDescriptor,
  localPath: string,
  bytes = ref.bytes,
): SyncStateExternalFileEntry {
  return {
    refId: ref.refId,
    sourceKind: ref.sourceKind,
    sourceProjectId: ref.sourceProjectId ?? null,
    sourceFileId: ref.sourceFileId,
    mountName: ref.mountName,
    mountRelPath: ref.mountRelPath,
    filename: ref.filename,
    mimeType: ref.mimeType,
    localPath,
    sha256: ref.sha256,
    bytes,
    readOnly: true,
    downloadPath: ref.downloadPath,
  }
}

/**
 * Stage local rename sources whose old path is targeted by another item's destination
 * (prevents clobbering during cyclic/chained renames or delete+reupload at the same path).
 */
async function stageCollidingLocalMoves(
  items: Array<{ key: string; sha256: string; destPath: string; prev?: { sha256: string; localPath: string } }>,
  rootDir: string,
  incomingDestKeys: ReadonlySet<string>,
  writableFirst: boolean,
): Promise<Map<string, { stagedPath: string; originalPath: string }>> {
  const stagedMap = new Map<string, { stagedPath: string; originalPath: string }>()
  for (const item of items) {
    const { prev, destPath } = item
    if (
      prev &&
      prev.sha256 === item.sha256 &&
      prev.localPath !== destPath &&
      !isSamePathOnPlatform(prev.localPath, destPath) &&
      (await isPathSafelyInsideRoot(rootDir, prev.localPath)) &&
      incomingDestKeys.has(pathMapKey(prev.localPath)) &&
      (await localFileExists(prev.localPath))
    ) {
      if (writableFirst) await makeWritableBeforeMutation(prev.localPath)
      const stagedPath = `${prev.localPath}.ar-move.${process.pid}.${randomUUID().slice(0, 8)}`
      await renameWithRetry(prev.localPath, stagedPath)
      stagedMap.set(item.key, { stagedPath, originalPath: prev.localPath })
    }
  }
  return stagedMap
}

export async function readProjectCursor(
  workDir: string,
  projectId: string,
  options?: SandboxDirOptions,
): Promise<number> {
  const projectDir = getProjectSandboxDir(workDir, projectId, options)
  return (await readSyncState(projectDir, projectId)).lastEventSeq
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
 * Sync remote project space (`inputs/`, `working/`, `deliverables/`, mounted `vault/`),
 * Dual-Layer Shared Spaces (`shared/studio/`, `shared/customer/`), and read-only
 * External References (`external/<refId>/...`) into an isolated local folder.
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
      if (!(err instanceof BridgeHttpError && err.status === 404)) throw err
    }

    const sharedRootDir = path.join(projectDir, 'shared')
    const externalRootDir = path.join(projectDir, 'external')

    await Promise.all([
      mkdir(path.join(projectDir, 'inputs'), { recursive: true }),
      mkdir(path.join(projectDir, 'working'), { recursive: true }),
      mkdir(path.join(projectDir, 'deliverables'), { recursive: true }),
      mkdir(path.join(projectDir, 'vault'), { recursive: true }),
      mkdir(path.join(sharedRootDir, 'studio'), { recursive: true }),
      mkdir(path.join(sharedRootDir, 'customer'), { recursive: true }),
    ])

    const state = await readSyncState(projectDir, projectId)
    const stateExternalFiles = state.externalFiles ?? (state.externalFiles = {})

    const downloaded: SyncStateFileEntry[] = []
    const skipped: SyncStateFileEntry[] = []
    const moved: SyncStateFileEntry[] = []
    const prunedFiles: SyncStateFileEntry[] = []

    const activeFileIds = new Set<string>()
    const destPathById = new Map<string, string>()
    const activeLocalPathKeys = new Set<string>()
    const incomingDestKeys = new Set<string>()

    for (const file of manifest.files) {
      const destPath = resolveSafeSandboxPath(projectDir, file.area, file.path)
      activeFileIds.add(file.id)
      destPathById.set(file.id, destPath)
      const destKey = pathMapKey(destPath)
      activeLocalPathKeys.add(destKey)
      const prev = state.files[file.id]
      if (!prev || prev.localPath !== destPath) incomingDestKeys.add(destKey)
    }

    const stagedSourceById = await stageCollidingLocalMoves(
      manifest.files.map((file) => ({
        key: file.id,
        sha256: file.sha256,
        destPath: destPathById.get(file.id)!,
        prev: state.files[file.id],
      })),
      projectDir,
      incomingDestKeys,
      false,
    )

    for (const file of manifest.files) {
      const destPath = destPathById.get(file.id)!
      const prev = state.files[file.id]
      const staged = stagedSourceById.get(file.id)
      const moveSourcePath = staged?.stagedPath ?? prev?.localPath
      const originalOldPath = staged?.originalPath ?? prev?.localPath

      // 1) Unchanged in place
      if (
        !staged &&
        prev &&
        prev.sha256 === file.sha256 &&
        prev.localPath === destPath &&
        (await isPathSafelyInsideRoot(projectDir, destPath)) &&
        (await localFileExists(destPath))
      ) {
        const refreshed = buildProjectFileEntry(file, destPath, prev.bytes)
        state.files[file.id] = refreshed
        skipped.push(refreshed)
        continue
      }

      // 2) Zero-download local rename / move
      if (
        prev &&
        moveSourcePath &&
        originalOldPath &&
        prev.sha256 === file.sha256 &&
        originalOldPath !== destPath &&
        (await isPathSafelyInsideRoot(projectDir, moveSourcePath)) &&
        (await localFileExists(moveSourcePath))
      ) {
        await assertPathSafelyInsideRoot(projectDir, destPath)
        await mkdir(path.dirname(destPath), { recursive: true })
        await assertPathSafelyInsideRoot(projectDir, destPath)
        await renameWithRetry(moveSourcePath, destPath)
        if (!isSamePathOnPlatform(originalOldPath, destPath)) {
          const oldAreaRoot = resolveProjectAreaRoot(projectDir, originalOldPath, prev.area)
          if (oldAreaRoot) await pruneEmptyParentDirs(originalOldPath, oldAreaRoot)
        }
        const entry = buildProjectFileEntry(file, destPath)
        state.files[file.id] = entry
        moved.push(entry)
        skipped.push(entry)
        continue
      }

      // 3) New file, replaced file (SHA-256 changed), or missing local copy -> atomic download & swap
      await assertPathSafelyInsideRoot(projectDir, destPath)
      const { bytes } = await client.downloadFile(projectId, file.id, file.sha256)
      await writeFileAtomic(destPath, bytes, projectDir)

      if (
        prev &&
        originalOldPath &&
        originalOldPath !== destPath &&
        !isSamePathOnPlatform(originalOldPath, destPath) &&
        (await isPathSafelyInsideRoot(projectDir, originalOldPath)) &&
        !activeLocalPathKeys.has(pathMapKey(originalOldPath))
      ) {
        await rm(originalOldPath, { force: true }).catch(() => {})
        const oldAreaRoot = resolveProjectAreaRoot(projectDir, originalOldPath, prev.area)
        if (oldAreaRoot) await pruneEmptyParentDirs(originalOldPath, oldAreaRoot)
      }
      if (staged && (await isPathSafelyInsideRoot(projectDir, staged.stagedPath))) {
        await rm(staged.stagedPath, { force: true }).catch(() => {})
      }

      const entry = buildProjectFileEntry(file, destPath, bytes.byteLength)
      state.files[file.id] = entry
      downloaded.push(entry)
    }

    // 4) Prune soft-deleted project files from disk + empty parent dirs + state
    for (const [trackedId, trackedEntry] of Object.entries({ ...state.files })) {
      if (activeFileIds.has(trackedId)) continue
      if (
        (await isPathSafelyInsideRoot(projectDir, trackedEntry.localPath)) &&
        !activeLocalPathKeys.has(pathMapKey(trackedEntry.localPath))
      ) {
        await rm(trackedEntry.localPath, { force: true }).catch(() => {})
        const areaRoot = resolveProjectAreaRoot(projectDir, trackedEntry.localPath, trackedEntry.area)
        if (areaRoot) await pruneEmptyParentDirs(trackedEntry.localPath, areaRoot)
      }
      delete state.files[trackedId]
      prunedFiles.push(trackedEntry)
    }

    // 5) Sync Dual-Layer Shared Spaces (`shared/studio/` + `shared/customer/`)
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
      const activeSharedPathKeys = new Set<string>()
      for (const { subdir, file } of remoteSharedList) {
        activeSharedIds.add(file.id)
        activeSharedPathKeys.add(pathMapKey(resolveSafeSandboxPath(sharedRootDir, subdir, file.path)))
      }

      for (const { subdir, file } of remoteSharedList) {
        const destPath = resolveSafeSandboxPath(sharedRootDir, subdir, file.path)
        const prev = state.sharedFiles[file.id]

        if (
          prev &&
          prev.sha256 === file.sha256 &&
          prev.localPath === destPath &&
          (await isPathSafelyInsideRoot(sharedRootDir, destPath)) &&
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

        await assertPathSafelyInsideRoot(sharedRootDir, destPath)
        const { bytes } = await client.downloadSpaceFile(file.id, file.sha256)
        await writeFileAtomic(destPath, bytes, sharedRootDir)

        if (
          prev &&
          prev.localPath !== destPath &&
          !isSamePathOnPlatform(prev.localPath, destPath) &&
          (await isPathSafelyInsideRoot(sharedRootDir, prev.localPath)) &&
          !activeSharedPathKeys.has(pathMapKey(prev.localPath))
        ) {
          await rm(prev.localPath, { force: true }).catch(() => {})
          await pruneEmptyParentDirs(prev.localPath, path.join(sharedRootDir, subdir))
        }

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

      for (const [trackedId, trackedEntry] of Object.entries({ ...state.sharedFiles })) {
        if (activeSharedIds.has(trackedId)) continue
        if (
          (await isPathSafelyInsideRoot(sharedRootDir, trackedEntry.localPath)) &&
          !activeSharedPathKeys.has(pathMapKey(trackedEntry.localPath))
        ) {
          await rm(trackedEntry.localPath, { force: true }).catch(() => {})
          const subdir = trackedEntry.scope === 'shared_studio' ? 'studio' : 'customer'
          await pruneEmptyParentDirs(trackedEntry.localPath, path.join(sharedRootDir, subdir))
        }
        delete state.sharedFiles[trackedId]
        prunedSharedFiles.push(trackedEntry)
      }
    }

    // 6) Sync Read-Only External References (`external/<safeRefId>/<mountRelPath>`)
    const remoteExternalRefs: BridgeExternalRefFileDescriptor[] =
      spaces?.externalRefs ?? manifest.externalRefs ?? []
    const externalFiles: SyncStateExternalFileEntry[] = []
    const externalDownloaded: SyncStateExternalFileEntry[] = []
    const externalSkipped: SyncStateExternalFileEntry[] = []
    const externalMoved: SyncStateExternalFileEntry[] = []
    const prunedExternalFiles: SyncStateExternalFileEntry[] = []

    const activeExternalKeys = new Set<string>()
    const extDestByKey = new Map<string, string>()
    const activeExternalPathKeys = new Set<string>()
    const incomingExtDestKeys = new Set<string>()

    for (const ref of remoteExternalRefs) {
      const key = `${ref.refId}:${ref.sourceFileId}`
      const destPath = resolveSafeSandboxPath(externalRootDir, sanitizeSegment(ref.refId), ref.mountRelPath)
      activeExternalKeys.add(key)
      extDestByKey.set(key, destPath)
      const destKey = pathMapKey(destPath)
      activeExternalPathKeys.add(destKey)
      const prev = state.externalFiles[key]
      if (!prev || prev.localPath !== destPath) incomingExtDestKeys.add(destKey)
    }

    const stagedExtByKey = await stageCollidingLocalMoves(
      remoteExternalRefs.map((ref) => {
        const key = `${ref.refId}:${ref.sourceFileId}`
        return { key, sha256: ref.sha256, destPath: extDestByKey.get(key)!, prev: stateExternalFiles[key] }
      }),
      externalRootDir,
      incomingExtDestKeys,
      true,
    )

    for (const ref of remoteExternalRefs) {
      const key = `${ref.refId}:${ref.sourceFileId}`
      const destPath = extDestByKey.get(key)!
      const prev = state.externalFiles[key]
      const staged = stagedExtByKey.get(key)
      const moveSourcePath = staged?.stagedPath ?? prev?.localPath
      const originalOldPath = staged?.originalPath ?? prev?.localPath

      if (
        !staged &&
        prev &&
        prev.sha256 === ref.sha256 &&
        prev.localPath === destPath &&
        (await isPathSafelyInsideRoot(externalRootDir, destPath)) &&
        (await localFileExists(destPath))
      ) {
        await makeReadOnlyOnPosix(destPath)
        const refreshed = buildExternalFileEntry(ref, destPath)
        state.externalFiles[key] = refreshed
        externalSkipped.push(refreshed)
        externalFiles.push(refreshed)
        continue
      }

      if (
        prev &&
        moveSourcePath &&
        originalOldPath &&
        prev.sha256 === ref.sha256 &&
        originalOldPath !== destPath &&
        (await isPathSafelyInsideRoot(externalRootDir, moveSourcePath)) &&
        (await localFileExists(moveSourcePath))
      ) {
        await assertPathSafelyInsideRoot(externalRootDir, destPath)
        await makeWritableBeforeMutation(moveSourcePath)
        if (await localFileExists(destPath)) await makeWritableBeforeMutation(destPath)
        await mkdir(path.dirname(destPath), { recursive: true })
        await assertPathSafelyInsideRoot(externalRootDir, destPath)
        await renameWithRetry(moveSourcePath, destPath)
        await makeReadOnlyOnPosix(destPath)
        if (!isSamePathOnPlatform(originalOldPath, destPath)) {
          await pruneEmptyParentDirs(originalOldPath, externalRootDir)
        }
        const entry = buildExternalFileEntry(ref, destPath)
        state.externalFiles[key] = entry
        externalMoved.push(entry)
        externalSkipped.push(entry)
        externalFiles.push(entry)
        continue
      }

      await assertPathSafelyInsideRoot(externalRootDir, destPath)
      const { bytes } = await client.downloadExternalRefFile(
        projectId,
        ref.refId,
        ref.sourceFileId,
        ref.sha256,
      )
      if (await localFileExists(destPath)) await makeWritableBeforeMutation(destPath)
      await writeFileAtomic(destPath, bytes, externalRootDir)
      await makeReadOnlyOnPosix(destPath)

      if (
        prev &&
        originalOldPath &&
        originalOldPath !== destPath &&
        !isSamePathOnPlatform(originalOldPath, destPath) &&
        (await isPathSafelyInsideRoot(externalRootDir, originalOldPath)) &&
        !activeExternalPathKeys.has(pathMapKey(originalOldPath))
      ) {
        await makeWritableBeforeMutation(originalOldPath)
        await rm(originalOldPath, { force: true }).catch(() => {})
        await pruneEmptyParentDirs(originalOldPath, externalRootDir)
      }
      if (staged && (await isPathSafelyInsideRoot(externalRootDir, staged.stagedPath))) {
        await makeWritableBeforeMutation(staged.stagedPath)
        await rm(staged.stagedPath, { force: true }).catch(() => {})
      }

      const entry = buildExternalFileEntry(ref, destPath, bytes.byteLength)
      state.externalFiles[key] = entry
      externalDownloaded.push(entry)
      externalFiles.push(entry)
    }

    for (const [trackedKey, trackedEntry] of Object.entries({ ...state.externalFiles })) {
      if (activeExternalKeys.has(trackedKey)) continue
      if (
        (await isPathSafelyInsideRoot(externalRootDir, trackedEntry.localPath)) &&
        !activeExternalPathKeys.has(pathMapKey(trackedEntry.localPath))
      ) {
        await makeWritableBeforeMutation(trackedEntry.localPath)
        await rm(trackedEntry.localPath, { force: true }).catch(() => {})
        await pruneEmptyParentDirs(trackedEntry.localPath, externalRootDir)
      }
      delete state.externalFiles[trackedKey]
      prunedExternalFiles.push(trackedEntry)
    }
    if (activeExternalKeys.size === 0 && prunedExternalFiles.length > 0) {
      await rmdir(externalRootDir).catch(() => {})
    }

    const projectMetadataPath = path.join(projectDir, 'project.json')
    await writeFileAtomic(projectMetadataPath, `${JSON.stringify(manifest.project, null, 2)}\n`, projectDir)

    let vaultProfilePath: string | null = null
    let vaultItemsPath: string | null = null
    let vaultItemsCount = 0

    if (manifest.vault) {
      vaultProfilePath = path.join(projectDir, 'vault', 'profile.json')
      vaultItemsPath = path.join(projectDir, 'vault', 'items.json')
      vaultItemsCount = manifest.vault.items.length
      await writeFileAtomic(vaultProfilePath, `${JSON.stringify(manifest.vault.profile, null, 2)}\n`, projectDir)
      await writeFileAtomic(vaultItemsPath, `${JSON.stringify(manifest.vault.items, null, 2)}\n`, projectDir)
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
      moved,
      prunedFiles,
      sharedStudioCount,
      sharedCustomerCount,
      sharedFiles,
      sharedDownloaded,
      sharedSkipped,
      prunedSharedFiles,
      externalRefs: remoteExternalRefs,
      externalFiles,
      externalDownloaded,
      externalSkipped,
      externalMoved,
      prunedExternalFiles,
      vaultItemsCount,
      lastEventSeq: state.lastEventSeq,
      directoryIndex: spaces?.directoryIndex ?? manifest.directoryIndex ?? null,
    }
  })
}
