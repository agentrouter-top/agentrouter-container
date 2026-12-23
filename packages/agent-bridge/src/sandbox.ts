// Local isolated project sandbox synchronization & durable cursor persistence.
// Stores inputs, mounted Vault metadata, deliverables, and `.ar-sync-state.json` under `<workDir>/prj_<id>/`.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentBridgeClient } from './client.ts'
import { resolveSafeSandboxPath, safeProjectDirName } from './path-safety.ts'

export interface SyncStateFileEntry {
  fileId: string
  area: string
  remotePath: string
  localPath: string
  sha256: string
  bytes: number
}

export interface ProjectSyncState {
  projectId: string
  lastEventSeq: number
  lastSyncedAt: string
  files: Record<string, SyncStateFileEntry>
}

export interface SyncSandboxResult {
  projectId: string
  sandboxDir: string
  projectMetadataPath: string
  vaultProfilePath: string | null
  vaultItemsPath: string | null
  downloaded: SyncStateFileEntry[]
  skipped: SyncStateFileEntry[]
  vaultItemsCount: number
  lastEventSeq: number
}

const SYNC_STATE_FILENAME = '.ar-sync-state.json'

export function getProjectSandboxDir(workDir: string, projectId: string): string {
  return path.resolve(workDir, safeProjectDirName(projectId))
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
    }
  } catch {
    return {
      projectId,
      lastEventSeq: 0,
      lastSyncedAt: new Date(0).toISOString(),
      files: {},
    }
  }
}

async function writeSyncStateAtomic(projectDir: string, state: ProjectSyncState): Promise<void> {
  await mkdir(projectDir, { recursive: true })
  const statePath = path.join(projectDir, SYNC_STATE_FILENAME)
  const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}`
  await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(tmpPath, statePath)
}

export async function readProjectCursor(workDir: string, projectId: string): Promise<number> {
  const projectDir = getProjectSandboxDir(workDir, projectId)
  const state = await readSyncState(projectDir, projectId)
  return state.lastEventSeq
}

export async function writeProjectCursor(
  workDir: string,
  projectId: string,
  lastEventSeq: number,
): Promise<void> {
  const projectDir = getProjectSandboxDir(workDir, projectId)
  const state = await readSyncState(projectDir, projectId)
  if (lastEventSeq > state.lastEventSeq) {
    state.lastEventSeq = lastEventSeq
    await writeSyncStateAtomic(projectDir, state)
  }
}

/**
 * Sync remote project inputs, working files, and mounted Vault profile/items into an isolated local sandbox folder.
 * Uses SHA-256 checksums to avoid redundant re-downloads and enforces safe local filename containment.
 */
export async function syncProjectSandbox(
  client: AgentBridgeClient,
  projectId: string,
  workDir: string,
): Promise<SyncSandboxResult> {
  const manifest = await client.getSandbox(projectId)
  const projectDir = getProjectSandboxDir(workDir, projectId)

  await Promise.all([
    mkdir(path.join(projectDir, 'inputs'), { recursive: true }),
    mkdir(path.join(projectDir, 'working'), { recursive: true }),
    mkdir(path.join(projectDir, 'deliverables'), { recursive: true }),
    mkdir(path.join(projectDir, 'vault'), { recursive: true }),
  ])

  const state = await readSyncState(projectDir, projectId)
  const downloaded: SyncStateFileEntry[] = []
  const skipped: SyncStateFileEntry[] = []

  for (const file of manifest.files) {
    const destPath = resolveSafeSandboxPath(projectDir, file.area, file.path)
    const prev = state.files[file.id]
    if (prev && prev.sha256 === file.sha256 && prev.localPath === destPath) {
      skipped.push(prev)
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
    }
    state.files[file.id] = entry
    downloaded.push(entry)
  }

  const projectMetadataPath = path.join(projectDir, 'project.json')
  await writeFile(projectMetadataPath, `${JSON.stringify(manifest.project, null, 2)}\n`, 'utf8')

  let vaultProfilePath: string | null = null
  let vaultItemsPath: string | null = null
  let vaultItemsCount = 0

  if (manifest.vault) {
    vaultProfilePath = path.join(projectDir, 'vault', 'profile.json')
    vaultItemsPath = path.join(projectDir, 'vault', 'items.json')
    vaultItemsCount = manifest.vault.items.length
    await writeFile(vaultProfilePath, `${JSON.stringify(manifest.vault.profile, null, 2)}\n`, 'utf8')
    await writeFile(vaultItemsPath, `${JSON.stringify(manifest.vault.items, null, 2)}\n`, 'utf8')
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
    vaultItemsCount,
    lastEventSeq: state.lastEventSeq,
  }
}
