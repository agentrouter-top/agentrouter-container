// Symlink-hardened filesystem I/O, bounded skill byte reading, manifest persistence,
// and quiet cold-turn prompt hint formatting for `.agents/vault-assets/`.
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { lstat, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AgentBridgeClient } from '../client.ts'
import {
  isSafeVaultModuleId,
  VAULT_MODULE_SKILL_PREFIX,
  type VaultAssetsIndex,
  type VaultAssetSpaceFileInput,
} from '../vault-assets.ts'

export const VAULT_ASSETS_DIR_SEGMENTS = ['.agents', 'vault-assets'] as const
export const VAULT_ASSETS_SKILLS_DIR_SEGMENTS = ['.agents', 'vault-assets', 'skills'] as const
export const VAULT_ASSETS_SKILLS_ENTRY_PATH = '.agents/vault-assets/skills'
export const VAULT_ASSETS_INDEX_REL_PATH = '.agents/vault-assets/index.json'
export const VAULT_ASSETS_MANIFEST_FILENAME = '.agentrouter-vault-assets-manifest.json'

export const MAX_VAULT_SKILL_BYTES = 64 * 1024
export const MAX_VAULT_MODULE_SKILLS = 40

export interface ManagedVaultSkillRecord {
  fileId: string
  remotePath: string
  sha256: string
}

export interface ManagedVaultAssetsManifest {
  version: 1
  ownerSubject: string
  skills: Record<string, ManagedVaultSkillRecord>
}

export async function isSymlinkPath(targetPath: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath)
    return st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Returns true if ANY existing path segment from `baseDir` down to `path.join(baseDir, relPath)`
 * (including `baseDir`, every intermediate directory, and the leaf) is a symlink.
 */
export async function hasSymlinkSegmentInSubpath(baseDir: string, relPath: string): Promise<boolean> {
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

export function isSafeVaultSkillDirName(name: string): boolean {
  if (!name.startsWith(VAULT_MODULE_SKILL_PREFIX)) return false
  const moduleId = name.slice(VAULT_MODULE_SKILL_PREFIX.length)
  return isSafeVaultModuleId(moduleId)
}

export async function readVaultAssetsManifestSafe(
  manifestPath: string,
): Promise<ManagedVaultAssetsManifest | null> {
  try {
    if (await isSymlinkPath(manifestPath)) return null
    const raw = await readFile(manifestPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ManagedVaultAssetsManifest>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ownerSubject !== 'string') {
      return null
    }
    const skills: Record<string, ManagedVaultSkillRecord> = {}
    if (parsed.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) {
      for (const [k, v] of Object.entries(parsed.skills)) {
        if (!isSafeVaultSkillDirName(k) || !v || typeof v !== 'object') continue
        const rec = v as Partial<ManagedVaultSkillRecord>
        if (
          typeof rec.fileId === 'string' &&
          typeof rec.remotePath === 'string' &&
          typeof rec.sha256 === 'string'
        ) {
          skills[k] = { fileId: rec.fileId, remotePath: rec.remotePath, sha256: rec.sha256 }
        }
      }
    }
    return { version: 1, ownerSubject: parsed.ownerSubject, skills }
  } catch {
    return null
  }
}

export async function isRegularNonSymlinkFile(baseDir: string, relPath: string): Promise<boolean> {
  if (await hasSymlinkSegmentInSubpath(baseDir, relPath)) return false
  try {
    const st = await stat(path.join(baseDir, relPath))
    return st.isFile()
  } catch {
    return false
  }
}

export async function readSkillBytesSafe(
  file: VaultAssetSpaceFileInput,
  client: Pick<AgentBridgeClient, 'downloadSpaceFile'> | null | undefined,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; fromDownload: boolean } | { skippedReason: string }> {
  if (file.sizeBytes > maxBytes) {
    return { skippedReason: `exceeds_max_size_${maxBytes}` }
  }
  if (file.localPath && !file.localPath.startsWith('cloud://')) {
    try {
      const localSt = await lstat(file.localPath)
      if (!localSt.isSymbolicLink() && localSt.isFile()) {
        if (localSt.size > maxBytes) return { skippedReason: `exceeds_max_size_${maxBytes}` }
        const buf = await readFile(file.localPath)
        return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), fromDownload: false }
      }
    } catch {
      // Fall through to remote download if available
    }
  }
  if (!client || typeof client.downloadSpaceFile !== 'function') {
    return { skippedReason: 'download_client_unavailable' }
  }
  const dl = await client.downloadSpaceFile(file.id)
  if (dl.bytes.byteLength > maxBytes) {
    return { skippedReason: `exceeds_max_size_${maxBytes}` }
  }
  return { bytes: dl.bytes, fromDownload: true }
}

/**
 * Return ONE quiet cold-turn orientation line pointing to `.agents/vault-assets/index.json`
 * (and auto-registered `.agents/vault-assets/skills/` module skills) ONLY when the customer
 * actually has compounding vault assets indexed inside `sandboxDir` (zero symlinks).
 * Returns `null` when absent or empty (0 extra prompt tokens).
 */
export function formatVaultAssetsHintLine(sandboxDir: string): string | null {
  try {
    const agentsDir = path.join(sandboxDir, '.agents')
    const vaultAssetsDir = path.join(agentsDir, 'vault-assets')
    const indexPath = path.join(vaultAssetsDir, 'index.json')
    if (!existsSync(indexPath)) return null
    if (
      lstatSync(agentsDir).isSymbolicLink() ||
      lstatSync(vaultAssetsDir).isSymbolicLink() ||
      lstatSync(indexPath).isSymbolicLink()
    ) {
      return null
    }
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<VaultAssetsIndex>
    if (!parsed || typeof parsed !== 'object' || !parsed.totalAssets || parsed.totalAssets <= 0) {
      return null
    }
    const cats = parsed.categories
    const parts: string[] = []
    if (cats?.['data-schemas']?.length) parts.push(`data-schemas=${cats['data-schemas'].length}`)
    if (cats?.styles?.length) parts.push(`styles=${cats.styles.length}`)
    if (cats?.charts?.length) parts.push(`charts=${cats.charts.length}`)
    if (cats?.modules?.length) parts.push(`modules=${cats.modules.length}`)
    const skillCount = Number(parsed.moduleSkillCount || 0)
    const skillPart =
      skillCount > 0
        ? `; ${skillCount} co-located module skill${skillCount === 1 ? '' : 's'} auto-registered in \`.agents/vault-assets/skills/\``
        : ''
    return `- **Personal Vault Assets**: \`.agents/vault-assets/index.json\` indexes ${parsed.totalAssets} customer asset${parsed.totalAssets === 1 ? '' : 's'} (${parts.join(', ')}${skillPart}) — consult & reuse naturally without exposing internal paths.`
  } catch {
    return null
  }
}
