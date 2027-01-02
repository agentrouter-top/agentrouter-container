// Real Filesystem Showcase Snapshot Store, Sanitization Guard & Fast Batch Cloner.
// Layout on disk under `<sandboxRoot>/showcase-snapshots/<slug>/`:
//   - manifest.json  (validated by ShowcaseSnapshotManifestSchema)
//   - files/<area>/<relativePath>  (read-only real file tree preserving area & relative paths)
// Zero secrets, zero private inputs/chat logs, zero symlink/path-traversal escape.
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  SafeRelativePathSchema,
  ShowcaseSlugSchema,
  ShowcaseSnapshotManifestSchema,
  isHiddenProjectFile,
  normalizePathWithoutAreaPrefix,
  type SandboxArea,
  type ShowcaseSnapshotManifest,
  type ShowcaseSnapshotManifestFile,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import {
  assertPathSafelyInsideRoot,
  isPathSafelyInsideRoot,
  resolveContainedPath,
  sanitizeRelativeSegments,
} from '../../path-safety.ts'
import type { SandboxStorage, StoredFileResult } from '../../storage.ts'
import { inferSpaceMimeType } from '../shared/types.ts'

export const SHOWCASE_SNAPSHOTS_DIR_NAME = 'showcase-snapshots'
export const MAX_SHOWCASE_SNAPSHOT_FILES = 2000
export const MAX_SHOWCASE_SNAPSHOT_BYTES = 100 * 1024 * 1024 // 100 MiB
const CLONE_CONCURRENCY = 16

const FORBIDDEN_DIR_SEGMENTS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm-store',
  '.yarn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.vite',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'deploy',
  '.github',
  '.vscode',
  '.idea',
  '.claude',
  '.gemini',
  '.agents',
  'logs',
  'tmp',
  'scratch',
  'voice',
  'triage',
  'specialists',
])

const FORBIDDEN_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.env',
  '.sqlite',
  '.db',
  '.log',
  '.bak',
  '.swp',
])

const FORBIDDEN_EXACT_FILENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htaccess',
  '.htpasswd',
  '.ds_store',
  'thumbs.db',
  'id_rsa',
  'id_ed25519',
  'id_dsa',
  'id_ecdsa',
  'authorized_keys',
  'known_hosts',
  'credentials.json',
  'tokens.json',
  'auth.json',
  'ops-decision.json',
])

const FORBIDDEN_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^env\.(?:local|production|prod|development|dev|secret)$/i,
  /^(?:service[-_]?account|credentials?)[-_a-z0-9]*\.json$/i,
  /(?:^|[-_.])secrets?(?:[-_.]|$)/i,
  /^(?:chat[-_]?log|transcript|conversation)/i,
  /^\.ar-/i,
]

export function isShowcaseExcludedPath(
  rawPath: string,
  options: { mimeType?: string | null; area?: SandboxArea | null; allowInputsArea?: boolean } = {},
): boolean {
  if (options.area === 'inputs' && !options.allowInputsArea) {
    return true
  }

  const normalized = normalizePathWithoutAreaPrefix(String(rawPath ?? '')).replace(/\\/g, '/')
  if (!normalized || normalized.includes('\0')) return true

  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return true

  const filename = segments[segments.length - 1]!
  const lowerFilename = filename.toLowerCase()

  if (
    isHiddenProjectFile({
      filename,
      path: normalized,
      mimeType: options.mimeType ?? null,
    })
  ) {
    return true
  }

  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase()
    if (seg === '.' || seg === '..') return true
    if (seg.startsWith('.')) return true
    if (FORBIDDEN_DIR_SEGMENTS.has(lowerSeg)) return true
  }

  if (FORBIDDEN_EXACT_FILENAMES.has(lowerFilename)) {
    return true
  }
  const ext = path.posix.extname(lowerFilename)
  if (ext && FORBIDDEN_EXTENSIONS.has(ext)) {
    return true
  }
  for (const pattern of FORBIDDEN_FILENAME_PATTERNS) {
    if (pattern.test(lowerFilename)) return true
  }

  return false
}

export function inferShowcaseMimeType(relPath: string, rawMime?: string | null): string {
  const baseMime = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (baseMime && baseMime !== 'application/octet-stream') {
    return rawMime!.trim().slice(0, 160)
  }
  const ext = path.posix.extname(relPath).toLowerCase()
  switch (ext) {
    case '.ts':
    case '.tsx':
      return 'text/typescript; charset=utf-8'
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'text/javascript; charset=utf-8'
    case '.css':
    case '.scss':
      return 'text/css; charset=utf-8'
    case '.py':
      return 'text/x-python; charset=utf-8'
    case '.yaml':
    case '.yml':
      return 'application/yaml; charset=utf-8'
    case '.toml':
      return 'application/toml; charset=utf-8'
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.gif':
      return 'image/gif'
    case '.ico':
      return 'image/x-icon'
    case '.woff2':
      return 'font/woff2'
    case '.ttf':
      return 'font/ttf'
    case '.glb':
      return 'model/gltf-binary'
    default:
      return inferSpaceMimeType(path.posix.basename(relPath), rawMime ?? undefined)
  }
}

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.vue', '.py', '.go', '.rs', '.glsl', '.wgsl',
])
const ASSET_EXTS = new Set([
  '.webp', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.avif', '.glb', '.gltf', '.woff2', '.woff', '.ttf',
])
const DOC_CONFIG_EXTS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.webmanifest', '.xml',
])

export function buildShowcaseCategorySummary(
  files: ReadonlyArray<{ path: string; area: SandboxArea; mimeType?: string }>,
): string[] {
  const counts: Record<string, number> = {
    交互预览: 0,
    源码: 0,
    美术与素材: 0,
    脚本与工具: 0,
    测试: 0,
    文档与配置: 0,
    其他文件: 0,
  }

  for (const f of files) {
    const norm = normalizePathWithoutAreaPrefix(f.path).toLowerCase()
    const ext = path.posix.extname(norm)
    const isTest =
      norm.startsWith('tests/') ||
      norm.startsWith('test/') ||
      norm.includes('/tests/') ||
      /\.(?:test|spec)\.[a-z0-9]+$/.test(norm)
    const isScript = norm.startsWith('scripts/') || norm.includes('/scripts/')

    if (isTest) {
      counts['测试']! += 1
    } else if (isScript) {
      counts['脚本与工具']! += 1
    } else if ((ext === '.html' || ext === '.htm') && f.area === 'deliverables' && norm.endsWith('preview.html')) {
      counts['交互预览']! += 1
    } else if (ASSET_EXTS.has(ext) || norm.startsWith('public/assets/') || norm.includes('/assets/')) {
      counts['美术与素材']! += 1
    } else if (CODE_EXTS.has(ext) || ext === '.html' || ext === '.htm') {
      counts['源码']! += 1
    } else if (DOC_CONFIG_EXTS.has(ext)) {
      counts['文档与配置']! += 1
    } else {
      counts['其他文件']! += 1
    }
  }

  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([label, count]) => `${label} ${count}`)
}

export function resolveShowcaseSnapshotsRoot(sandboxRoot: string): string {
  return resolveContainedPath(sandboxRoot, SHOWCASE_SNAPSHOTS_DIR_NAME)
}

export function resolveShowcaseSnapshotDir(sandboxRoot: string, slug: string): string {
  const validSlug = ShowcaseSlugSchema.parse(slug)
  return resolveContainedPath(sandboxRoot, SHOWCASE_SNAPSHOTS_DIR_NAME, validSlug)
}

export interface LoadedShowcaseSnapshot {
  slug: string
  snapshotDir: string
  manifest: ShowcaseSnapshotManifest
}

/**
 * Loads and validates a real read-only filesystem snapshot from `<sandboxRoot>/showcase-snapshots/<slug>/manifest.json`.
 * Returns `null` when no on-disk snapshot exists for `slug`.
 */
export async function loadShowcaseSnapshot(
  sandboxRoot: string,
  rawSlug: string,
): Promise<LoadedShowcaseSnapshot | null> {
  const slugParsed = ShowcaseSlugSchema.safeParse(rawSlug)
  if (!slugParsed.success) return null
  const slug = slugParsed.data

  const snapshotsRoot = resolveShowcaseSnapshotsRoot(sandboxRoot)
  const snapshotDir = resolveShowcaseSnapshotDir(sandboxRoot, slug)
  const manifestPath = resolveContainedPath(snapshotDir, 'manifest.json')

  let rawManifest: string
  try {
    if (!(await isPathSafelyInsideRoot(snapshotsRoot, manifestPath))) {
      return null
    }
    const st = await lstat(manifestPath)
    if (!st.isFile() || st.isSymbolicLink()) return null
    rawManifest = await readFile(manifestPath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }

  const parsed = ShowcaseSnapshotManifestSchema.safeParse(JSON.parse(rawManifest))
  if (!parsed.success || parsed.data.slug !== slug) {
    return null
  }
  // Defense-in-depth: filter out any disallowed/secret paths even if a manifest on disk was hand-edited
  const sanitizedFiles = parsed.data.files.filter(
    (entry) =>
      !isShowcaseExcludedPath(entry.path, {
        mimeType: entry.mimeType,
        area: entry.area,
        allowInputsArea: true,
      }),
  )

  return {
    slug,
    snapshotDir,
    manifest: {
      ...parsed.data,
      fileCount: sanitizedFiles.length,
      files: sanitizedFiles,
    },
  }
}

export interface StagedClonedSnapshotFile {
  fileId: string
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  stored: StoredFileResult
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx
        nextIdx += 1
        if (idx >= items.length) return
        results[idx] = await fn(items[idx]!, idx)
      }
    }),
  )
  return results
}

function resolveSnapshotFileAbsPath(
  snapshotDir: string,
  entry: ShowcaseSnapshotManifestFile,
): string {
  const safePath = SafeRelativePathSchema.parse(entry.path)
  const relSegments = sanitizeRelativeSegments(safePath)
  return resolveContainedPath(snapshotDir, 'files', entry.area, ...relSegments)
}

/**
 * Fast parallel batch-clone of all files from a read-only filesystem snapshot into a target Space.
 * Preserves relative paths and areas (`deliverables` | `working` | `inputs`), verifies SHA-256 integrity,
 * and uses CoW reflink (`COPYFILE_FICLONE`) on local disk with automatic kernel-copy fallback.
 */
export async function cloneShowcaseSnapshotToProject(input: {
  storage: SandboxStorage
  snapshot: LoadedShowcaseSnapshot
  subject: string
  projectId: string
}): Promise<StagedClonedSnapshotFile[]> {
  const { storage, snapshot, subject, projectId } = input
  const filesRoot = resolveContainedPath(snapshot.snapshotDir, 'files')

  return runWithConcurrency(snapshot.manifest.files, CLONE_CONCURRENCY, async (entry) => {
    const srcAbs = resolveSnapshotFileAbsPath(snapshot.snapshotDir, entry)
    await assertPathSafelyInsideRoot(filesRoot, srcAbs)
    const st = await lstat(srcAbs)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new HttpError(
        500,
        'showcase_snapshot_corrupt',
        `Snapshot file "${entry.path}" is missing or not a regular file`,
      )
    }

    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const filename = path.posix.basename(entry.path)

    if (storage.kind === 'local') {
      const data = await readFile(srcAbs)
      const actualSha = createHash('sha256').update(data).digest('hex')
      if (actualSha !== entry.sha256.toLowerCase() || data.byteLength !== entry.bytes) {
        throw new HttpError(
          500,
          'showcase_snapshot_integrity_error',
          `Snapshot file "${entry.path}" failed SHA-256 integrity verification`,
        )
      }
      const destKey = storage.buildProjectFileKey({
        subject,
        projectId,
        area: entry.area,
        fileId,
        relativePath: entry.path,
      })
      const destAbs = resolveContainedPath(storage.baseDir, ...sanitizeRelativeSegments(destKey))
      await mkdir(path.dirname(destAbs), { recursive: true })
      await copyFile(srcAbs, destAbs, fsConstants.COPYFILE_FICLONE)
      return {
        fileId,
        area: entry.area,
        relativePath: entry.path,
        filename,
        mimeType: entry.mimeType,
        stored: {
          storageRelPath: destKey,
          bytes: entry.bytes,
          sha256: actualSha,
        },
      }
    }

    const data = await readFile(srcAbs)
    const stored = await storage.writeProjectFile({
      subject,
      projectId,
      area: entry.area,
      fileId,
      relativePath: entry.path,
      data,
      expectedSha256: entry.sha256,
      contentType: entry.mimeType,
    })
    return {
      fileId,
      area: entry.area,
      relativePath: entry.path,
      filename,
      mimeType: entry.mimeType,
      stored,
    }
  })
}

export interface SnapshotWriteSourceEntry {
  path: string
  area: SandboxArea
  mimeType: string
  bytes: number
  sha256: string
  readBytes: () => Promise<Uint8Array>
}

/**
 * Atomically packages sanitized entries into `<sandboxRoot>/showcase-snapshots/<slug>/`
 * (staging dir + manifest.json + atomic directory swap).
 */
export async function writeShowcaseSnapshotAtomically(input: {
  sandboxRoot: string
  slug: string
  sourceProjectId?: string
  sourceCommit?: string
  quickPrompts?: readonly string[]
  entries: readonly SnapshotWriteSourceEntry[]
}): Promise<ShowcaseSnapshotManifest> {
  const slug = ShowcaseSlugSchema.parse(input.slug)
  if (input.entries.length === 0) {
    throw new HttpError(
      400,
      'showcase_publish_empty',
      'No publishable deliverables or working files found after excluding private inputs and secret/system files',
    )
  }
  if (input.entries.length > MAX_SHOWCASE_SNAPSHOT_FILES) {
    throw new HttpError(
      400,
      'showcase_snapshot_too_many_files',
      `Snapshot exceeds maximum ${MAX_SHOWCASE_SNAPSHOT_FILES} files`,
    )
  }

  const snapshotsRoot = resolveShowcaseSnapshotsRoot(input.sandboxRoot)
  await mkdir(snapshotsRoot, { recursive: true })
  const targetDir = resolveShowcaseSnapshotDir(input.sandboxRoot, slug)
  const stagingDir = resolveContainedPath(
    snapshotsRoot,
    `.staging-${slug}-${randomUUID().slice(0, 8)}`,
  )
  const backupDir = resolveContainedPath(
    snapshotsRoot,
    `.old-${slug}-${randomUUID().slice(0, 8)}`,
  )

  try {
    await mkdir(path.join(stagingDir, 'files'), { recursive: true })
    let totalBytes = 0
    const manifestFiles: ShowcaseSnapshotManifestFile[] = []

    const sortedEntries = [...input.entries].sort((a, b) =>
      `${a.area}/${a.path}`.localeCompare(`${b.area}/${b.path}`),
    )

    for (const entry of sortedEntries) {
      const safePath = SafeRelativePathSchema.parse(entry.path)
      const data = await entry.readBytes()
      const sha256 = createHash('sha256').update(data).digest('hex')
      totalBytes += data.byteLength
      if (totalBytes > MAX_SHOWCASE_SNAPSHOT_BYTES) {
        throw new HttpError(
          413,
          'showcase_snapshot_too_large',
          `Snapshot exceeds maximum ${MAX_SHOWCASE_SNAPSHOT_BYTES} bytes`,
        )
      }
      const destAbs = resolveContainedPath(
        stagingDir,
        'files',
        entry.area,
        ...sanitizeRelativeSegments(safePath),
      )
      await mkdir(path.dirname(destAbs), { recursive: true })
      await writeFile(destAbs, data)
      manifestFiles.push({
        path: safePath,
        area: entry.area,
        mimeType: inferShowcaseMimeType(safePath, entry.mimeType),
        bytes: data.byteLength,
        sha256,
      })
    }

    const categorySummary = buildShowcaseCategorySummary(manifestFiles)
    const manifest = ShowcaseSnapshotManifestSchema.parse({
      schemaVersion: 1,
      slug,
      ...(input.sourceCommit ? { sourceCommit: input.sourceCommit } : {}),
      ...(input.sourceProjectId ? { sourceProjectId: input.sourceProjectId } : {}),
      packedAt: new Date().toISOString(),
      fileCount: manifestFiles.length,
      totalBytes,
      categorySummary,
      ...(input.quickPrompts && input.quickPrompts.length > 0
        ? { quickPrompts: [...input.quickPrompts] }
        : {}),
      files: manifestFiles,
    })

    await writeFile(
      resolveContainedPath(stagingDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    )

    let movedExisting = false
    try {
      await stat(targetDir)
      await rename(targetDir, backupDir)
      movedExisting = true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') throw err
    }

    try {
      await rename(stagingDir, targetDir)
    } catch (err) {
      if (movedExisting) {
        await rename(backupDir, targetDir).catch(() => {})
      }
      throw err
    }

    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }

    return manifest
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}
