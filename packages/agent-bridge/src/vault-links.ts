// Layer 1 Personal Vault Read-Only Reference Helpers (`vault-links.json` + atomic local snapshots).
// Pure Node 24 built-ins + `@agentrouter-top/container-protocol` schemas; zero third-party deps.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  VAULT_LINKS_FILENAME,
  VaultLinkEntrySchema,
  VaultLinksFileSchema,
  type VaultAuthority,
  type VaultLinkEntry,
  type VaultLinksFile,
} from './doc-engineering-types.ts'
import { renameFileWithRetry } from './fetch-cache.ts'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from './path-safety.ts'

export const VAULT_LINK_ID_RE = /^[A-Za-z0-9._-]+$/

export const VAULT_SEARCH_SNIPPET_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.htm',
])

export const MAX_VAULT_SNIPPET_FILE_BYTES = 128 * 1024
export const MAX_VAULT_SNIPPET_READS = 8

const DRAFT_AUTHORITY_RE =
  /(?:^|[\s/_\-.])(draft|wip|internal_draft|unofficial|scratch)(?:$|[\s/_\-.])|草稿|未定稿|内部讨论|征求意见稿/i

const OFFICIAL_AUTHORITY_RE =
  /(?:^|[\s/_\-.])(official|official_issued|issued|final|policy|standard|iso[-_]?\d+|gb[-_/]?\d+)(?:$|[\s/_\-.])|正式版|印发|定稿|规范|管理制度|标准/i

export interface UpsertVaultLinkOptions {
  forceOverwrite?: boolean
}

/** Validate a relative sandbox path lexically (no traversal, no absolute/drive prefix, no NUL). */
export function assertCleanSandboxRelPath(raw: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\')
  ) {
    throw new Error(`Path must be a safe relative path inside sandbox: ${JSON.stringify(raw)}`)
  }
  const normalized = trimmed.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`Path traversal segment is not allowed: ${JSON.stringify(raw)}`)
  }
  return segments.join('/')
}

/** Resolve and verify a relative path strictly inside `sandboxDir` (rejects symlinks/escapes). */
export async function resolveVaultSandboxPath(
  sandboxDir: string,
  relPath: string,
): Promise<{ cleanRel: string; absPath: string }> {
  const root = path.resolve(sandboxDir)
  const cleanRel = assertCleanSandboxRelPath(relPath)
  const absPath = path.resolve(root, cleanRel)
  await assertPathSafelyInsideRoot(root, absPath)
  return { cleanRel, absPath }
}

/** Compute SHA-256 hex digest of bytes or UTF-8 string. */
export function computeSha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Deterministically slugify a candidate string into a valid `VaultLinkEntry.id`.
 * Whenever non-ASCII characters (e.g. CJK) were stripped, always append `-${hash8}` so distinct
 * filenames sharing ASCII digits/tokens (like `"2026年A.pdf"` vs `"2026年B.pdf"`) never collide.
 */
export function slugifyVaultLinkId(raw: string): string {
  const trimmed = raw.trim()
  const base = path.posix.basename(trimmed.replace(/\\/g, '/'))
  const withoutExt = base.replace(/\.[A-Za-z0-9]{1,10}$/, '')
  const hasNonAscii = /[^\x00-\x7f]/.test(withoutExt)
  const ascii = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 80)

  const hash8 = computeSha256Hex(trimmed || randomUUID()).slice(0, 8)
  if (ascii && VAULT_LINK_ID_RE.test(ascii)) {
    if (hasNonAscii) {
      const prefix = ascii.slice(0, 71).replace(/[-_.]+$/, '')
      return prefix ? `${prefix}-${hash8}` : `vault-${hash8}`
    }
    return ascii
  }
  return `vault-${hash8}`
}

/** Determine whether two vault link entries refer to distinct underlying files/paths. */
export function isDifferentVaultSource(
  existing: Pick<VaultLinkEntry, 'vaultFileId' | 'vaultPath'>,
  incoming: Pick<VaultLinkEntry, 'vaultFileId' | 'vaultPath'>,
): boolean {
  if (existing.vaultFileId || incoming.vaultFileId) {
    if (existing.vaultFileId !== incoming.vaultFileId) return true
  }
  if (existing.vaultPath && incoming.vaultPath && existing.vaultPath !== incoming.vaultPath) {
    return true
  }
  if (
    !existing.vaultFileId &&
    !incoming.vaultFileId &&
    (existing.vaultPath || incoming.vaultPath) &&
    existing.vaultPath !== incoming.vaultPath
  ) {
    return true
  }
  return false
}

export function formatVaultSourceLabel(
  entry: Pick<VaultLinkEntry, 'vaultFileId' | 'vaultPath'>,
): string {
  const parts: string[] = []
  if (entry.vaultFileId) parts.push(`vaultFileId=${entry.vaultFileId}`)
  if (entry.vaultPath) parts.push(`vaultPath=${entry.vaultPath}`)
  return parts.length > 0 ? parts.join(', ') : '(unspecified source)'
}

/** Map tool-level vault scopes to `VaultLinkEntrySchema['vaultScope']`. */
export function mapToolScopeToManifestScope(
  scope?: 'shared_customer' | 'shared_studio' | 'vault' | 'project' | 'vault_item' | 'external_ref',
): VaultLinkEntry['vaultScope'] {
  switch (scope) {
    case 'shared_customer':
      return 'shared_customer'
    case 'shared_studio':
      return 'shared_studio'
    case 'vault':
    case 'vault_item':
      return 'vault_item'
    case 'project':
    case 'external_ref':
      return 'external_ref'
    default:
      return 'shared_customer'
  }
}

/** Infer `VaultAuthority` from existing link entry, path/title/description markers, or default. */
export function inferVaultAuthority(params: {
  existing?: VaultLinkEntry
  relativePath?: string
  title?: string
  description?: string | null
  tags?: readonly string[]
}): VaultAuthority {
  if (params.existing?.authority) {
    return params.existing.authority
  }
  const haystack = [
    params.relativePath ?? '',
    params.title ?? '',
    params.description ?? '',
    ...(params.tags ?? []),
  ].join(' ')

  if (DRAFT_AUTHORITY_RE.test(haystack)) return 'internal_draft'
  if (OFFICIAL_AUTHORITY_RE.test(haystack)) return 'official_issued'
  return 'reference_only'
}

/** Infer a safe lowercase file extension from filename/path or MIME content-type. */
export function inferSafeExtension(filenameOrPath?: string, contentType?: string): string {
  if (filenameOrPath) {
    const ext = path.posix.extname(filenameOrPath.replace(/\\/g, '/')).toLowerCase()
    if (/^\.[a-z0-9]{1,10}$/.test(ext)) {
      return ext
    }
  }
  const ct = (contentType ?? '').split(';')[0]?.trim().toLowerCase()
  switch (ct) {
    case 'text/markdown':
      return '.md'
    case 'text/plain':
      return '.txt'
    case 'application/json':
      return '.json'
    case 'text/csv':
      return '.csv'
    case 'application/pdf':
      return '.pdf'
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return '.docx'
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return '.xlsx'
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return '.pptx'
    case 'text/html':
      return '.html'
    default:
      return '.bin'
  }
}

/** Read `<sandboxDir>/<vaultLinksPath>`, returning an empty manifest if ENOENT. */
export async function readVaultLinksManifest(
  sandboxDir: string,
  vaultLinksPath = VAULT_LINKS_FILENAME,
): Promise<{ path: string; absPath: string; manifest: VaultLinksFile; exists: boolean }> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveVaultSandboxPath(root, vaultLinksPath)
  try {
    const st = await lstat(absPath)
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe symlink or escaped vault-links manifest: ${cleanRel}`)
    }
    const raw = await readFile(absPath, 'utf8')
    const parsed = VaultLinksFileSchema.parse(JSON.parse(raw) as unknown)
    return { path: cleanRel, absPath, manifest: parsed, exists: true }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        path: cleanRel,
        absPath,
        manifest: VaultLinksFileSchema.parse({ version: 1, links: [] }),
        exists: false,
      }
    }
    throw err
  }
}

/** Atomically write bytes inside `<sandboxDir>/<relPath>` and return its exact SHA-256. */
export async function writeVaultSnapshotAtomic(
  sandboxDir: string,
  snapshotRelPath: string,
  bytes: Uint8Array,
): Promise<{ localSnapshotPath: string; absPath: string; sha256: string; bytes: number }> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveVaultSandboxPath(root, snapshotRelPath)
  await mkdir(path.dirname(absPath), { recursive: true })
  // Re-verify after mkdir in case an intermediate symlink appeared
  await assertPathSafelyInsideRoot(root, absPath)
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, bytes)
  await renameFileWithRetry(tmpPath, absPath)
  return {
    localSnapshotPath: cleanRel,
    absPath,
    sha256: computeSha256Hex(bytes),
    bytes: bytes.byteLength,
  }
}

/** Hash an existing regular file strictly inside `sandboxDir` without duplicating it. */
export async function hashExistingSandboxFile(
  sandboxDir: string,
  relPath: string,
): Promise<{ localSnapshotPath: string; absPath: string; sha256: string; bytes: number } | null> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveVaultSandboxPath(root, relPath)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
  if (st.isSymbolicLink() || !st.isFile() || !(await isPathSafelyInsideRoot(root, absPath))) {
    throw new Error(`Refusing symlink or non-regular file inside sandbox: ${cleanRel}`)
  }
  const bytes = await readFile(absPath)
  return {
    localSnapshotPath: cleanRel,
    absPath,
    sha256: computeSha256Hex(bytes),
    bytes: bytes.byteLength,
  }
}

/** Atomically upsert a validated `VaultLinkEntry` into `<sandboxDir>/<vaultLinksPath>`. */
export async function upsertVaultLinkEntry(
  sandboxDir: string,
  rawEntry: VaultLinkEntry,
  vaultLinksPath = VAULT_LINKS_FILENAME,
  options?: UpsertVaultLinkOptions,
): Promise<{ vaultLinksPath: string; manifest: VaultLinksFile; entry: VaultLinkEntry; replaced: boolean }> {
  const entry = VaultLinkEntrySchema.parse({ ...rawEntry, readOnly: true })
  const root = path.resolve(sandboxDir)
  const loaded = await readVaultLinksManifest(root, vaultLinksPath)
  const nextLinks = [...loaded.manifest.links]
  const existingIdx = nextLinks.findIndex((item) => item.id === entry.id)
  const replaced = existingIdx >= 0
  if (replaced) {
    const existing = nextLinks[existingIdx]!
    if (!options?.forceOverwrite && isDifferentVaultSource(existing, entry)) {
      throw new Error(
        `Refusing to overwrite existing vault link "${entry.id}" pointing to a different source (${formatVaultSourceLabel(existing)} vs ${formatVaultSourceLabel(entry)}). Pass forceOverwrite: true or choose a distinct id.`,
      )
    }
    nextLinks[existingIdx] = entry
  } else {
    nextLinks.push(entry)
  }
  const manifest = VaultLinksFileSchema.parse({
    version: loaded.manifest.version,
    links: nextLinks,
  })
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`
  await mkdir(path.dirname(loaded.absPath), { recursive: true })
  await assertPathSafelyInsideRoot(root, loaded.absPath)
  const tmpPath = `${loaded.absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, serialized, 'utf8')
  await renameFileWithRetry(tmpPath, loaded.absPath)
  return { vaultLinksPath: loaded.path, manifest, entry, replaced }
}

/** Tokenize a search query into deduplicated lowercase keywords. */
export function tokenizeSearchQuery(query?: string): string[] {
  if (!query) return []
  const cleaned = query.trim().toLowerCase()
  if (!cleaned) return []
  const parts = cleaned.split(/[\s,;/|]+/).filter((t) => t.length > 0)
  return [...new Set(parts)]
}

/** Score a candidate's metadata against query terms. */
export function scoreVaultCandidateMetadata(params: {
  queryTerms: readonly string[]
  filename: string
  relativePath: string
  title: string
  description?: string | null
  tags?: readonly string[]
}): number {
  if (params.queryTerms.length === 0) return 1
  const filenameLower = params.filename.toLowerCase()
  const pathLower = params.relativePath.toLowerCase()
  const titleLower = params.title.toLowerCase()
  const descLower = (params.description ?? '').toLowerCase()
  const tagsLower = (params.tags ?? []).map((t) => t.toLowerCase())

  let score = 0
  for (const term of params.queryTerms) {
    if (filenameLower === term) score += 20
    else if (filenameLower.includes(term)) score += 12
    if (titleLower.includes(term)) score += 10
    if (pathLower.includes(term)) score += 6
    if (descLower.includes(term)) score += 4
    if (tagsLower.some((tag) => tag.includes(term))) score += 8
  }
  return score
}

/** Extract a bounded snippet around the first matching query term without dumping full files. */
export function extractBoundedSnippet(
  text: string,
  queryTerms: readonly string[],
  maxLen = 240,
): { snippet: string; matchCount: number } | null {
  if (!text || queryTerms.length === 0) return null
  const normalized = text.replace(/\r\n/g, '\n')
  const lower = normalized.toLowerCase()
  let firstIdx = -1
  let matchCount = 0

  for (const term of queryTerms) {
    let pos = 0
    while (true) {
      const idx = lower.indexOf(term, pos)
      if (idx === -1) break
      matchCount += 1
      if (firstIdx === -1 || idx < firstIdx) firstIdx = idx
      pos = idx + term.length
      if (matchCount >= 50) break
    }
  }
  if (firstIdx === -1) return null

  const half = Math.floor(maxLen / 2)
  const start = Math.max(0, firstIdx - half)
  const end = Math.min(normalized.length, start + maxLen)
  const slice = normalized.slice(start, end).replace(/\s+/g, ' ').trim()
  const prefix = start > 0 ? '…' : ''
  const suffix = end < normalized.length ? '…' : ''
  return {
    snippet: `${prefix}${slice}${suffix}`,
    matchCount,
  }
}

export function isSnippetEligibleFile(relativePath: string, sizeBytes: number): boolean {
  if (sizeBytes < 0 || sizeBytes > MAX_VAULT_SNIPPET_FILE_BYTES) return false
  const ext = path.posix.extname(relativePath.replace(/\\/g, '/')).toLowerCase()
  return VAULT_SEARCH_SNIPPET_EXTENSIONS.has(ext)
}
