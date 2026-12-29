// Tenant-isolated Shared Vault (`ref://vault/...`) reference resolver for `MasterDocCompilerDomain`
// and canonical compounding asset path/extension guard for `SharedSpacesDomain`.
// Supports:
//   1) Direct customer Shared Vault convention paths:
//      `ref://vault/assets/{data-schemas,styles,charts,modules}/<subpath>` (exact file or `/*` glob)
//   2) Project `vault-links.json` citations:
//      `ref://vault/<linkId>` (blocks `internal_draft` authority from formal compilation and enforces
//      strict SQL tenant isolation on every `space_files` lookup).

import path from 'node:path'
import { HttpError } from '../../../errors.ts'
import type { StoreDomainContext } from '../../shared/types.ts'
import type { SandboxArea } from '@agentrouter-top/container-protocol'
import { stripUtf8Bom } from './manifest-facts.ts'
import { lookupFilesForRef } from './path-resolver.ts'
import type { SpaceFileRecord } from './types.ts'

export const VAULT_REF_URI_PREFIX = 'ref://vault/'

export const VAULT_ASSET_CATEGORIES = [
  'data-schemas',
  'styles',
  'charts',
  'modules',
] as const

const VAULT_ASSET_CATEGORY_SET = new Set<string>(VAULT_ASSET_CATEGORIES)
const SAFE_VAULT_MODULE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const SAFE_VAULT_LINK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

/**
 * Safe non-executable compounding asset extensions permitted under `shared_customer`
 * `assets/{data-schemas,styles,charts,modules}/...` AFTER `DANGEROUS_SPACE_EXTENSIONS`
 * and `DANGEROUS_SPACE_MIMES` checks pass (blocks `.js`, `.html`, `.svg`, `.sh`, `.exe`, etc.).
 */
export const VAULT_ASSET_SAFE_EXTENSIONS = new Set([
  '.json',
  '.csv',
  '.yaml',
  '.yml',
  '.css',
  '.py',
  '.md',
  '.markdown',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
])

export function isVaultRefUri(rawRef: string | null | undefined): boolean {
  return typeof rawRef === 'string' && rawRef.trim().startsWith(VAULT_REF_URI_PREFIX)
}

/**
 * Validate whether a normalized relative POSIX path conforms strictly to
 * `assets/{data-schemas,styles,charts,modules}/...` with zero traversal or hidden segments.
 */
export function isVaultAssetConventionPath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:/.test(trimmed)) return false
  if (!trimmed.startsWith('assets/')) return false
  const segs = trimmed.split('/')
  if (segs.length < 3) return false
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return false
  }
  const category = segs[1]
  if (!category || !VAULT_ASSET_CATEGORY_SET.has(category)) return false
  if (category === 'modules') {
    if (segs.length < 4) return false
    if (!SAFE_VAULT_MODULE_ID_RE.test(segs[2]!)) return false
  }
  return true
}

function parseVaultAssetRefTarget(
  target: string,
  allowGlob: boolean,
  label: string,
): { isGlobDir: boolean; normalizedTarget: string } {
  if (!target || target.includes('\0') || target.includes('\\') || target.startsWith('/') || target.startsWith('~')) {
    throw new HttpError(400, 'path_traversal_blocked', `Disallowed vault reference in ${label}: "${target}"`)
  }
  let isGlobDir = false
  let work = target
  if (work.endsWith('/*')) {
    if (!allowGlob) {
      throw new HttpError(400, 'path_traversal_blocked', `Wildcard vault reference not permitted in ${label}: "${target}"`)
    }
    isGlobDir = true
    work = work.slice(0, -2)
  } else if (work.endsWith('/')) {
    if (!allowGlob) {
      throw new HttpError(400, 'path_traversal_blocked', `Directory vault reference not permitted in ${label}: "${target}"`)
    }
    isGlobDir = true
    work = work.slice(0, -1)
  }
  const segs = work.split('/')
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.includes('*')) {
      throw new HttpError(400, 'path_traversal_blocked', `Unsafe segment in vault reference ${label}: "${target}"`)
    }
  }
  if (segs[0] !== 'assets' || segs.length < 2 || !VAULT_ASSET_CATEGORY_SET.has(segs[1]!)) {
    throw new HttpError(
      400,
      'path_traversal_blocked',
      `Direct vault path must reside under assets/{data-schemas,styles,charts,modules}/ in ${label}: "${target}"`,
    )
  }
  if (!isGlobDir && !isVaultAssetConventionPath(work)) {
    throw new HttpError(
      400,
      'path_traversal_blocked',
      `Invalid vault asset path in ${label}: "${target}"`,
    )
  }
  if (isGlobDir && segs[1] === 'modules' && segs.length >= 3 && !SAFE_VAULT_MODULE_ID_RE.test(segs[2]!)) {
    throw new HttpError(400, 'path_traversal_blocked', `Invalid vault moduleId in ${label}: "${target}"`)
  }
  return { isGlobDir, normalizedTarget: work }
}

interface ParsedVaultLinkManifestEntry {
  id: string
  authority?: string
  vaultFileId?: string
  vaultScope?: string
  vaultPath?: string
}

function mapSpaceRowToRecord(row: Record<string, unknown>): SpaceFileRecord {
  const relPath = String(row.path).replace(/^\/+/, '')
  return {
    id: String(row.id),
    area: 'deliverables',
    path: `vault/${relPath}`,
    filename: String(row.filename || path.posix.basename(relPath)),
    mimeType: String(row.mime_type || 'text/plain; charset=utf-8'),
    sha256: String(row.sha256),
    storageRelPath: String(row.storage_rel_path),
    updatedAtMs: row.sort_ts ? new Date(String(row.sort_ts)).getTime() : 0,
  }
}

async function loadProjectVaultLinks(
  ctx: StoreDomainContext,
  allowedFiles: readonly SpaceFileRecord[],
  hideWorking: boolean,
): Promise<ParsedVaultLinkManifestEntry[]> {
  const candidates = allowedFiles.filter(
    (f) =>
      (f.path === 'vault-links.json' || f.path.endsWith('/vault-links.json')) &&
      (!hideWorking || f.area === 'deliverables'),
  )
  const chosen = candidates.sort((a, b) => {
    if (a.area !== b.area) return a.area === 'deliverables' ? -1 : 1
    return b.updatedAtMs - a.updatedAtMs
  })[0]
  if (!chosen) return []
  try {
    const bytes = await ctx.storage.readStoredFile(chosen.storageRelPath, chosen.sha256)
    const parsed = JSON.parse(stripUtf8Bom(Buffer.from(bytes).toString('utf8'))) as {
      links?: unknown
    }
    if (!parsed || !Array.isArray(parsed.links)) return []
    const out: ParsedVaultLinkManifestEntry[] = []
    for (const item of parsed.links) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      if (typeof rec.id !== 'string' || !rec.id.trim()) continue
      out.push({
        id: rec.id.trim(),
        authority: typeof rec.authority === 'string' ? rec.authority : undefined,
        vaultFileId: typeof rec.vaultFileId === 'string' ? rec.vaultFileId : undefined,
        vaultScope: typeof rec.vaultScope === 'string' ? rec.vaultScope : undefined,
        vaultPath: typeof rec.vaultPath === 'string' ? rec.vaultPath : undefined,
      })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Resolve a `ref://vault/...` reference strictly within the project owner's tenant boundary.
 * Returns matched `SpaceFileRecord[]` (empty when missing or blocked as `internal_draft`).
 */
export async function resolveVaultRefFiles(input: {
  ctx: StoreDomainContext
  ownerSubject: string
  rawRef: string
  allowedFiles: readonly SpaceFileRecord[]
  hideWorking: boolean
  allowGlob: boolean
  label: string
  unresolvedRefs: Set<string>
}): Promise<SpaceFileRecord[]> {
  const trimmed = input.rawRef.trim()
  if (!trimmed.startsWith(VAULT_REF_URI_PREFIX)) return []
  const target = trimmed.slice(VAULT_REF_URI_PREFIX.length).trim()
  if (!target) {
    throw new HttpError(400, 'path_traversal_blocked', `Empty vault reference in ${input.label}`)
  }

  // Case 1: Direct tenant-isolated customer Shared Vault asset path (`ref://vault/assets/...`)
  if (target.startsWith('assets/') || target === 'assets') {
    const { isGlobDir, normalizedTarget } = parseVaultAssetRefTarget(
      target,
      input.allowGlob,
      input.label,
    )
    if (isGlobDir) {
      const prefix = `${normalizedTarget}/`
      const { rows } = await input.ctx.pool.query(
        `SELECT id, path, filename, mime_type, sha256, storage_rel_path,
                COALESCE(updated_at, created_at) AS sort_ts
         FROM space_files
         WHERE scope = 'shared_customer' AND owner_subject = $1
         ORDER BY path ASC`,
        [input.ownerSubject],
      )
      return rows
        .filter((r) => String(r.path).replace(/^\/+/, '').startsWith(prefix))
        .map((r) => mapSpaceRowToRecord(r as Record<string, unknown>))
    }

    const { rows } = await input.ctx.pool.query(
      `SELECT id, path, filename, mime_type, sha256, storage_rel_path,
              COALESCE(updated_at, created_at) AS sort_ts
       FROM space_files
       WHERE scope = 'shared_customer' AND owner_subject = $1 AND path = $2
       ORDER BY COALESCE(updated_at, created_at) DESC
       LIMIT 1`,
      [input.ownerSubject, normalizedTarget],
    )
    return rows[0] ? [mapSpaceRowToRecord(rows[0] as Record<string, unknown>)] : []
  }

  // Case 2: Linked Vault ID (`ref://vault/<linkId>`) resolved via project `vault-links.json`
  if (!SAFE_VAULT_LINK_ID_RE.test(target)) {
    throw new HttpError(
      400,
      'path_traversal_blocked',
      `Disallowed vault reference in ${input.label}: "${input.rawRef}"`,
    )
  }

  const links = await loadProjectVaultLinks(input.ctx, input.allowedFiles, input.hideWorking)
  const hit = links.find((l) => l.id === target)
  if (!hit) return []
  if (hit.authority === 'internal_draft') {
    input.unresolvedRefs.add(`vault_draft_ref:${trimmed}`)
    return []
  }

  if (hit.vaultFileId) {
    const { rows } = await input.ctx.pool.query(
      `SELECT id, path, filename, mime_type, sha256, storage_rel_path,
              COALESCE(updated_at, created_at) AS sort_ts
       FROM space_files
       WHERE id = $1
         AND ((scope = 'shared_customer' AND owner_subject = $2)
              OR (scope = 'shared_studio' AND owner_subject IS NULL))
       LIMIT 1`,
      [hit.vaultFileId, input.ownerSubject],
    )
    if (rows[0]) return [mapSpaceRowToRecord(rows[0] as Record<string, unknown>)]
  }

  if (hit.vaultPath && isVaultAssetConventionPath(hit.vaultPath)) {
    const { rows } = await input.ctx.pool.query(
      `SELECT id, path, filename, mime_type, sha256, storage_rel_path,
              COALESCE(updated_at, created_at) AS sort_ts
       FROM space_files
       WHERE scope = 'shared_customer' AND owner_subject = $1 AND path = $2
       ORDER BY COALESCE(updated_at, created_at) DESC
       LIMIT 1`,
      [input.ownerSubject, hit.vaultPath.trim()],
    )
    if (rows[0]) return [mapSpaceRowToRecord(rows[0] as Record<string, unknown>)]
  }

  return []
}

export async function resolveMasterDocRefFiles(input: {
  ctx: StoreDomainContext
  ownerSubject: string
  allowedFiles: SpaceFileRecord[]
  manifestArea: SandboxArea
  manifestRelPath: string
  rawRef: string
  hideWorking: boolean
  allowGlob: boolean
  label: string
  unresolvedRefs: Set<string>
}): Promise<SpaceFileRecord[]> {
  if (isVaultRefUri(input.rawRef)) {
    return resolveVaultRefFiles(input)
  }
  return lookupFilesForRef(
    input.allowedFiles,
    input.manifestArea,
    input.manifestRelPath,
    input.rawRef,
    input.hideWorking,
    input.label,
  )
}
