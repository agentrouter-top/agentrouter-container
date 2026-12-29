// DDL migrations, Zod request/response schemas, structural TS parity types (CONTRACT.md §1.1 & §3.1),
// and shared safe-purge / naming primitives for Left-Sidebar File-Tree CRUD & External Mounts.
import path from 'node:path'
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  SafeRelativePathSchema,
  SandboxAreaSchema,
  type SandboxArea,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import { toIso } from '../shared/mappers.ts'

// ---- 1. Database DDL Statements (CONTRACT.md §1.1, idempotent PG 15+ & PGlite) ---------------------------

export const TREE_CRUD_SCHEMA_STATEMENTS: string[] = [
  `ALTER TABLE sandbox_files
     ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS deleted_by TEXT,
     ADD COLUMN IF NOT EXISTS trash_batch_id TEXT,
     ADD COLUMN IF NOT EXISTS original_bucket TEXT,
     ADD COLUMN IF NOT EXISTS original_path TEXT,
     ADD COLUMN IF NOT EXISTS lifecycle_bucket TEXT,
     ADD COLUMN IF NOT EXISTS version_num INTEGER NOT NULL DEFAULT 1`,

  `CREATE INDEX IF NOT EXISTS idx_sandbox_files_project_active
     ON sandbox_files(project_id, created_at DESC)
     WHERE purged_at IS NULL AND deleted_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS idx_sandbox_files_trash_expiry
     ON sandbox_files(deleted_at ASC)
     WHERE deleted_at IS NOT NULL AND purged_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS idx_sandbox_files_trash_batch
     ON sandbox_files(project_id, trash_batch_id)
     WHERE trash_batch_id IS NOT NULL AND purged_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS project_folders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    area TEXT NOT NULL CHECK (area IN ('inputs', 'working', 'deliverables')),
    lifecycle_bucket TEXT NOT NULL CHECK (lifecycle_bucket IN ('input', 'process', 'output', 'final')),
    path TEXT NOT NULL,
    deleted_at TIMESTAMPTZ,
    deleted_by TEXT,
    trash_batch_id TEXT,
    original_bucket TEXT,
    original_path TEXT,
    purged_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_folders_active_unique
     ON project_folders(project_id, lifecycle_bucket, path)
     WHERE deleted_at IS NULL AND purged_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS idx_project_folders_project_active
     ON project_folders(project_id, lifecycle_bucket, path)
     WHERE deleted_at IS NULL AND purged_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS idx_project_folders_trash_expiry
     ON project_folders(deleted_at ASC)
     WHERE deleted_at IS NOT NULL AND purged_at IS NULL`,

  `CREATE TABLE IF NOT EXISTS sandbox_file_versions (
    id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL REFERENCES sandbox_files(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version_num INTEGER NOT NULL,
    version_label TEXT NOT NULL,
    filename TEXT NOT NULL,
    path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes BIGINT NOT NULL,
    sha256 TEXT NOT NULL,
    storage_rel_path TEXT NOT NULL,
    note TEXT,
    created_by TEXT NOT NULL DEFAULT 'customer',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(file_id, version_num)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_sandbox_file_versions_file
     ON sandbox_file_versions(file_id, version_num DESC)`,

  `CREATE TABLE IF NOT EXISTS project_external_refs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    owner_subject TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('personal_space', 'project')),
    source_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    source_file_id TEXT,
    source_folder_path TEXT,
    target_type TEXT NOT NULL CHECK (target_type IN ('file', 'folder')),
    display_name TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT 'customer',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_project_external_refs_project
     ON project_external_refs(project_id, created_at ASC)`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_external_refs_unique_file
     ON project_external_refs(project_id, source_kind, COALESCE(source_project_id, ''), source_file_id)
     WHERE target_type = 'file' AND source_file_id IS NOT NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_external_refs_unique_folder
     ON project_external_refs(project_id, source_kind, COALESCE(source_project_id, ''), source_folder_path)
     WHERE target_type = 'folder' AND source_folder_path IS NOT NULL`,
]

// ---- 2. Structural TypeScript Parity Types (Matching CONTRACT.md §3.1 Field-for-Field) -------------------

export const LIFECYCLE_BUCKETS = ['input', 'process', 'output', 'final'] as const
export const LifecycleBucketSchema = z.enum(LIFECYCLE_BUCKETS)
export type LifecycleBucket = z.infer<typeof LifecycleBucketSchema>

export const LIFECYCLE_BUCKET_LABELS: Record<LifecycleBucket, string> = {
  input: '输入材料',
  process: '过程性材料',
  output: '输出材料',
  final: '最终材料',
}

export type TreeFileUpdatedOperation =
  | 'uploaded'
  | 'replaced'
  | 'rolled_back'
  | 'renamed'
  | 'moved'
  | 'trashed'
  | 'restored'
  | 'external_mounted'
  | 'external_unmounted'

export type SandboxFileWithTreeMeta = SandboxFile & {
  lifecycleBucket?: LifecycleBucket | null
  versionNum?: number
  versionCount?: number
  updatedAt?: string
}

export const ProjectFolderSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  area: SandboxAreaSchema,
  lifecycleBucket: LifecycleBucketSchema,
  path: z.string().min(1),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type ProjectFolder = z.infer<typeof ProjectFolderSchema>

export const SandboxFileVersionSchema = z.object({
  id: z.string().min(1),
  fileId: z.string().min(1),
  projectId: z.string().min(1),
  versionNum: z.number().int().positive(),
  versionLabel: z.string().min(1),
  filename: z.string().min(1),
  path: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  note: z.string().nullable().default(null),
  createdBy: z.string().min(1),
  createdAt: z.string().datetime(),
  isCurrent: z.boolean().optional(),
})
export type SandboxFileVersion = z.infer<typeof SandboxFileVersionSchema>

export const ProjectExternalRefSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  sourceKind: z.enum(['personal_space', 'project']),
  sourceProjectId: z.string().min(1).nullable().default(null),
  sourceProjectTitle: z.string().nullable().default(null),
  sourceFileId: z.string().min(1).nullable().default(null),
  sourceFolderPath: z.string().nullable().default(null),
  targetType: z.enum(['file', 'folder']),
  displayName: z.string().min(1),
  sourcePath: z.string().nullable().default(null),
  mimeType: z.string().nullable().default(null),
  bytes: z.number().int().nonnegative().default(0),
  fileCount: z.number().int().nonnegative().default(0),
  stale: z.boolean().default(false),
  createdAt: z.string().datetime(),
})
export type ProjectExternalRef = z.infer<typeof ProjectExternalRefSchema>

export const BridgeExternalRefFileDescriptorSchema = z.object({
  refId: z.string().min(1),
  sourceKind: z.enum(['personal_space', 'project']),
  sourceProjectId: z.string().min(1).nullable().default(null),
  sourceFileId: z.string().min(1),
  mountName: z.string().min(1),
  mountRelPath: SafeRelativePathSchema,
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  readOnly: z.literal(true).default(true),
  downloadPath: z.string().min(1),
})
export type BridgeExternalRefFileDescriptor = z.infer<typeof BridgeExternalRefFileDescriptorSchema>

// ---- 3. REST API Request Schemas (CONTRACT.md §1.5) ------------------------------------------------------

export const CreateFolderRequestSchema = z.object({
  bucket: LifecycleBucketSchema,
  parentPath: z.string().max(512).default(''),
  name: z.string().min(1).max(120),
})

export const RenameNodeRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    fileId: z.string().trim().min(1).max(128),
    newName: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal('folder'),
    bucket: LifecycleBucketSchema,
    folderPath: z.string().min(1).max(512),
    newName: z.string().min(1).max(120),
  }),
])

export const NodeTargetItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    fileId: z.string().trim().min(1).max(128),
  }),
  z.object({
    kind: z.literal('folder'),
    bucket: LifecycleBucketSchema,
    folderPath: z.string().min(1).max(512),
  }),
])
export type NodeTargetItem = z.infer<typeof NodeTargetItemSchema>

export const MoveNodesRequestSchema = z.object({
  items: z.array(NodeTargetItemSchema).min(1).max(500),
  targetBucket: LifecycleBucketSchema,
  targetFolderPath: z.string().max(512).default(''),
  collisionStrategy: z.enum(['reject', 'copy']).default('copy'),
})

export const MoveUndoEntrySchema = z.object({
  kind: z.enum(['file', 'folder']),
  id: z.string().trim().min(1).max(128),
  prevBucket: LifecycleBucketSchema,
  prevPath: z.string().min(1).max(1024),
  nextBucket: LifecycleBucketSchema.optional(),
  nextPath: z.string().min(1).max(1024).optional(),
})
export type MoveUndoEntry = z.infer<typeof MoveUndoEntrySchema>

export const UndoMoveNodesRequestSchema = z.object({
  undoSnapshot: z.array(MoveUndoEntrySchema).min(1).max(1000),
})

export const TrashNodesRequestSchema = z.object({
  items: z.array(NodeTargetItemSchema).min(1).max(500),
})

export const RestoreTrashRequestSchema = z
  .object({
    trashBatchId: z.string().trim().min(1).max(128).optional(),
    entryIds: z.array(z.string().trim().min(1).max(200)).min(1).max(500).optional(),
    restoreAll: z.boolean().optional(),
  })
  .refine(
    (v) => Boolean(v.trashBatchId || (v.entryIds && v.entryIds.length > 0) || v.restoreAll === true),
    { message: 'One of trashBatchId, entryIds, or restoreAll=true must be provided' },
  )

export const PurgeTrashRequestSchema = z
  .object({
    entryIds: z.array(z.string().trim().min(1).max(200)).min(1).max(500).optional(),
    emptyAll: z.boolean().optional(),
    confirmPermanent: z.literal(true),
  })
  .refine((v) => Boolean((v.entryIds && v.entryIds.length > 0) || v.emptyAll === true), {
    message: 'Either entryIds or emptyAll=true is required for permanent deletion',
  })

export const CreateExternalRefRequestSchema = z
  .object({
    sourceKind: z.enum(['personal_space', 'project']),
    sourceProjectId: z.string().trim().min(1).max(128).nullable().optional(),
    targetType: z.enum(['file', 'folder']),
    sourceFileId: z.string().trim().min(1).max(128).nullable().optional(),
    sourceFolderPath: z.string().trim().min(1).max(512).nullable().optional(),
    displayName: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.sourceKind === 'project' && !v.sourceProjectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'sourceProjectId is required when sourceKind is "project"',
      })
    }
    if (v.targetType === 'file' && !v.sourceFileId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'sourceFileId is required when targetType is "file"',
      })
    }
    if (v.targetType === 'folder' && !v.sourceFolderPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'sourceFolderPath is required when targetType is "folder"',
      })
    }
  })

export const AttachExternalRefFilesRequestSchema = z.object({
  sourceProjectId: z.string().trim().min(1).max(128),
  fileIds: z.array(z.string().trim().min(1).max(128)).min(1).max(50),
})

export const ExtractFolderToProjectRequestSchema = z.object({
  bucket: LifecycleBucketSchema,
  folderPath: z.string().min(1).max(512),
  newProjectTitle: z.string().trim().min(1).max(200),
  mode: z.enum(['copy', 'migrate']).default('copy'),
})

export const PromoteFolderToPersonalRequestSchema = z.object({
  bucket: LifecycleBucketSchema,
  folderPath: z.string().min(1).max(512),
  targetPersonalFolder: z.string().trim().min(1).max(256).optional(),
  convertToMount: z.boolean().default(false),
})

// ---- 4. Shared Validation, Mapping & Safe Physical Purge Helpers -----------------------------------------

export function bucketToDefaultArea(bucket: LifecycleBucket): SandboxArea {
  switch (bucket) {
    case 'input':
      return 'inputs'
    case 'process':
      return 'working'
    case 'output':
    case 'final':
      return 'deliverables'
  }
}

export function validateSafeNodeName(raw: string, maxLen = 120): string {
  const trimmed = String(raw ?? '').trim()
  if (
    !trimmed ||
    trimmed.length > maxLen ||
    trimmed === '.' ||
    trimmed === '..' ||
    /^\.ar-/i.test(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    /[\u0000-\u001f\u007f/\\]/.test(trimmed)
  ) {
    throw new HttpError(
      400,
      'invalid_node_name',
      `Invalid name "${trimmed}": must be 1..${maxLen} chars without path separators, control chars, or reserved prefixes`,
    )
  }
  return trimmed
}

export function normalizeFolderPath(raw: string, allowEmpty = true): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) {
    if (!allowEmpty) {
      throw new HttpError(400, 'invalid_folder_path', 'Folder path cannot be empty')
    }
    return ''
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new HttpError(400, 'invalid_folder_path', `Unsafe folder path "${raw}"`)
  }
  const clean = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!clean) {
    if (!allowEmpty) {
      throw new HttpError(400, 'invalid_folder_path', 'Folder path cannot be empty')
    }
    return ''
  }
  if (clean.includes('//')) {
    throw new HttpError(400, 'invalid_folder_path', `Unsafe folder path "${raw}"`)
  }
  const segments = clean.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.ar-')) {
      throw new HttpError(400, 'invalid_folder_path', `Invalid folder segment "${seg}"`)
    }
  }
  const parsed = SafeRelativePathSchema.safeParse(clean)
  if (!parsed.success) {
    throw new HttpError(400, 'invalid_folder_path', `Invalid folder path "${raw}"`)
  }
  return parsed.data
}

// Matches standard ASCII file extensions (e.g. `.txt`, `.md`, `.json`, `.7z`, `.3gp`),
// while avoiding mistaking numeric version folders (`v1.4`) or CJK numbered folders (`01.正式件`)
// for filenames with extensions.
const LIKELY_FILE_EXT_RE = /^\.(?:[a-z][a-z0-9]{0,11}|7z|3gp)$/i

export function hasLikelyFileExtension(segment: string): boolean {
  const ext = path.posix.extname(String(segment ?? '').trim())
  return Boolean(ext && LIKELY_FILE_EXT_RE.test(ext))
}

/**
 * Pure bare-directory guard for internal `store.uploadFile` / `uploadFileStream` callers:
 * if `relativePath` ends with `/` or `\` or its final segment has no file extension while
 * `filename` has a real file extension (and differs from the final segment), auto-joins
 * `path.posix.join(cleanDir, filename)` so distinct files never collide onto a bare directory
 * `fileId`. Does not block internal `.ar-*` paths used by system/test fixtures (HTTP routes
 * enforce full `normalizeSafeUploadRelativePath` rejection).
 */
export function resolveBareDirectoryUploadPath(
  rawRelativePath: string,
  rawFilename?: string,
): string {
  const trimmed = String(rawRelativePath ?? '').trim()
  const filename = String(rawFilename ?? '').trim()
  if (!trimmed || !filename || filename.includes('/') || filename.includes('\\')) {
    return rawRelativePath
  }
  const trailingSlash = trimmed.endsWith('/') || trimmed.endsWith('\\')
  const clean = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  const segments = clean.split('/').filter(Boolean)
  if (segments.length === 0) return rawRelativePath
  const lastSeg = segments[segments.length - 1]!
  if (
    trailingSlash ||
    (!hasLikelyFileExtension(lastSeg) &&
      hasLikelyFileExtension(filename) &&
      lastSeg.toLowerCase() !== filename.toLowerCase())
  ) {
    return path.posix.join(...segments, filename)
  }
  return rawRelativePath
}

export function normalizeSafeUploadRelativePath(
  raw: string,
  fallbackFilename?: string,
): string {
  const trimmed = String(raw ?? '').trim()
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.includes('//') ||
    trimmed.includes('\\\\')
  ) {
    throw new HttpError(400, 'invalid_path', `Unsafe upload path "${raw}"`)
  }
  const trailingSlash = trimmed.endsWith('/') || trimmed.endsWith('\\')
  const clean = trimmed.replace(/\\/g, '/').replace(/\/+$/, '')
  const segments = clean.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || /^\.ar-/i.test(seg)) {
      throw new HttpError(400, 'invalid_path', `Invalid or reserved path segment "${seg}"`)
    }
  }
  const trimmedFallback = fallbackFilename !== undefined ? String(fallbackFilename).trim() : ''
  if (trimmedFallback) {
    const safeFallback = validateSafeNodeName(trimmedFallback, 260)
    if (/^\.ar-/i.test(safeFallback)) {
      throw new HttpError(400, 'invalid_path', `Invalid or reserved path segment "${safeFallback}"`)
    }
    const lastSeg = segments[segments.length - 1]!
    if (
      trailingSlash ||
      (!hasLikelyFileExtension(lastSeg) &&
        hasLikelyFileExtension(safeFallback) &&
        lastSeg.toLowerCase() !== safeFallback.toLowerCase())
    ) {
      segments.push(safeFallback)
    }
  }
  const normalized = path.posix.join(...segments)
  const parsed = SafeRelativePathSchema.safeParse(normalized)
  if (!parsed.success) {
    throw new HttpError(400, 'invalid_path', `Invalid upload path "${raw}"`)
  }
  return parsed.data
}

export function joinRelativePath(parentDir: string, leaf: string): string {
  const cleanParent = parentDir.replace(/^\/+|\/+$/g, '')
  const cleanLeaf = leaf.replace(/^\/+|\/+$/g, '')
  const joined = cleanParent ? `${cleanParent}/${cleanLeaf}` : cleanLeaf
  return SafeRelativePathSchema.parse(joined)
}

export function splitParentAndName(relPath: string): { parentDir: string; name: string } {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const idx = clean.lastIndexOf('/')
  if (idx < 0) return { parentDir: '', name: clean }
  return { parentDir: clean.slice(0, idx), name: clean.slice(idx + 1) }
}

export function generateUniqueSiblingName(
  baseName: string,
  existingLowerNames: ReadonlySet<string>,
  style: 'copy' | 'restore' = 'copy',
  isFolder = false,
): string {
  if (!existingLowerNames.has(baseName.toLowerCase())) {
    return baseName
  }
  const ext = isFolder ? '' : path.posix.extname(baseName)
  const stem = ext && baseName.length > ext.length ? baseName.slice(0, -ext.length) : baseName

  if (style === 'restore') {
    const first = `${stem} (恢复)${ext}`
    if (!existingLowerNames.has(first.toLowerCase())) return first
    for (let i = 2; i <= 9999; i += 1) {
      const candidate = `${stem} (恢复 ${i})${ext}`
      if (!existingLowerNames.has(candidate.toLowerCase())) return candidate
    }
  } else {
    for (let i = 1; i <= 9999; i += 1) {
      const candidate = `${stem} (${i})${ext}`
      if (!existingLowerNames.has(candidate.toLowerCase())) return candidate
    }
  }
  throw new HttpError(409, 'name_conflict', `Could not resolve unique sibling name for "${baseName}"`)
}

export function mapProjectFolder(row: Record<string, unknown>): ProjectFolder {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    area: String(row.area) as SandboxArea,
    lifecycleBucket: String(row.lifecycle_bucket) as LifecycleBucket,
    path: String(row.path),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at ?? row.created_at),
  }
}

export function mapSandboxFileVersion(row: Record<string, unknown>): SandboxFileVersion {
  return {
    id: String(row.id),
    fileId: String(row.file_id),
    projectId: String(row.project_id),
    versionNum: Number(row.version_num ?? 1),
    versionLabel: String(row.version_label ?? `v${Number(row.version_num ?? 1)}`),
    filename: String(row.filename),
    path: String(row.path),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes ?? 0),
    sha256: String(row.sha256),
    note: row.note !== null && row.note !== undefined ? String(row.note) : null,
    createdBy: String(row.created_by ?? 'customer'),
    createdAt: toIso(row.created_at),
    isCurrent: false,
  }
}

/**
 * §1.3 Safe Physical Purge: atomically purges the given `sandbox_files` rows AND their
 * `sandbox_file_versions` rows, then deletes every distinct physical blob key that is
 * no longer referenced by any remaining non-purged `sandbox_files` or `sandbox_file_versions` row.
 */
export async function safePurgeSandboxFileIds(
  pool: Pool,
  storage: SandboxStorage,
  fileIds: string[],
  projectId?: string,
): Promise<{ purgedFilesCount: number; reclaimedBytes: number; deletedBlobCount: number }> {
  const uniqueIds = Array.from(new Set(fileIds.filter(Boolean)))
  if (uniqueIds.length === 0) {
    return { purgedFilesCount: 0, reclaimedBytes: 0, deletedBlobCount: 0 }
  }

  const txResult = await withTransaction(pool, async (client) => {
    const fileRes = projectId
      ? await client.query(
          `SELECT id, bytes, storage_rel_path
           FROM sandbox_files
           WHERE id = ANY($1::text[]) AND project_id = $2 AND purged_at IS NULL
           FOR UPDATE`,
          [uniqueIds, projectId],
        )
      : await client.query(
          `SELECT id, bytes, storage_rel_path
           FROM sandbox_files
           WHERE id = ANY($1::text[]) AND purged_at IS NULL
           FOR UPDATE`,
          [uniqueIds],
        )

    if (fileRes.rows.length === 0) {
      return { purgedFilesCount: 0, reclaimedBytes: 0, candidateKeys: [] as string[] }
    }

    const matchedIds = fileRes.rows.map((r) => String(r.id))
    let reclaimedBytes = 0
    const keySet = new Set<string>()
    for (const r of fileRes.rows) {
      reclaimedBytes += Number(r.bytes ?? 0)
      const rel = String(r.storage_rel_path ?? '').trim()
      if (rel) keySet.add(rel)
    }

    const verRes = await client.query(
      `SELECT bytes, storage_rel_path
       FROM sandbox_file_versions
       WHERE file_id = ANY($1::text[])`,
      [matchedIds],
    )
    for (const r of verRes.rows) {
      const rel = String(r.storage_rel_path ?? '').trim()
      if (rel) keySet.add(rel)
    }

    await client.query(`DELETE FROM sandbox_file_versions WHERE file_id = ANY($1::text[])`, [
      matchedIds,
    ])
    // Sync Artifact Substrate on permanent purge: archive affected artifacts & revoke their single-artifact share links
    try {
      await client.query(`SAVEPOINT sp_artifact_purge`)
      const archivedArts = await client.query(
        `UPDATE project_artifacts
         SET status = 'archived', updated_at = NOW()
         WHERE file_id = ANY($1::text[]) AND status <> 'archived'
         RETURNING id`,
        [matchedIds],
      )
      const archivedArtIds = archivedArts.rows.map((r) => String(r.id))
      if (archivedArtIds.length > 0) {
        await client.query(
          `UPDATE artifact_share_links
           SET revoked_at = COALESCE(revoked_at, NOW()), updated_at = NOW()
           WHERE scope = 'single_artifact' AND artifact_id = ANY($1::text[]) AND revoked_at IS NULL`,
          [archivedArtIds],
        )
      }
      await client.query(`RELEASE SAVEPOINT sp_artifact_purge`)
    } catch (artErr) {
      await client.query(`ROLLBACK TO SAVEPOINT sp_artifact_purge`).catch(() => {})
      const pgCode = (artErr as { code?: string })?.code
      if (pgCode !== '42P01') throw artErr
    }
    await client.query(
      `UPDATE sandbox_files
       SET purged_at = NOW(), storage_rel_path = '', updated_at = NOW()
       WHERE id = ANY($1::text[]) AND purged_at IS NULL`,
      [matchedIds],
    )

    return {
      purgedFilesCount: matchedIds.length,
      reclaimedBytes,
      candidateKeys: [...keySet],
    }
  })

  let deletedBlobCount = 0
  if (txResult.candidateKeys.length > 0) {
    // Defensive safety check: only delete keys not referenced by any remaining non-purged row
    const activeRefs = await pool.query(
      `SELECT storage_rel_path FROM sandbox_files
       WHERE storage_rel_path = ANY($1::text[]) AND purged_at IS NULL
       UNION
       SELECT storage_rel_path FROM sandbox_file_versions
       WHERE storage_rel_path = ANY($1::text[])`,
      [txResult.candidateKeys],
    )
    const stillReferenced = new Set(activeRefs.rows.map((r) => String(r.storage_rel_path ?? '')))
    for (const key of txResult.candidateKeys) {
      if (!key || stillReferenced.has(key)) continue
      try {
        await storage.deleteStoredFile(key)
        deletedBlobCount += 1
      } catch {
        // Non-fatal: missing blob on disk or transient storage glitch
      }
    }
  }

  return {
    purgedFilesCount: txResult.purgedFilesCount,
    reclaimedBytes: txResult.reclaimedBytes,
    deletedBlobCount,
  }
}
