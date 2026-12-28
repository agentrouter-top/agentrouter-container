// Decoupled Personal Material Space (`个人资料空间`) service.
// Backed by `space_files` (`scope = 'shared_customer'`, `owner_subject = <subject>`) stored under
// `spaces/customers/<subject>/...` — strictly isolated from every `projects/prj_*` tree while
// staying 100% unified with bridge `/spaces`, `container_space_*`, and `import-shared`.
import path from 'node:path'
import {
  SafeRelativePathSchema,
  type SandboxFile,
  type SpaceFile,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import {
  resolveContainedPath,
  safeEntitySegment,
  sanitizeRelativeSegments,
} from '../../path-safety.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { mapSpaceFile } from '../shared/mappers.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import {
  classifyPreviewKind,
  withPreviewKind,
  type PreviewKind,
} from './preview-classifier.ts'

export interface PersonalSpaceFileItem {
  id: string
  path: string
  folder: string | null
  filename: string
  mimeType: string
  previewKind: PreviewKind
  bytes: number
  sha256: string
  uploadedBy: 'customer' | 'agent' | 'admin'
  description: string | null
  tags: string[]
  createdAt: string
  updatedAt: string
  contentUrl: string
}

export interface PersonalSpaceFolderGroup {
  folder: string
  fileCount: number
  totalBytes: number
  latestAt: string
  files: PersonalSpaceFileItem[]
}

export interface PersonalSpaceTreeNode {
  kind: 'folder' | 'file'
  name: string
  path: string
  fileCount?: number
  totalBytes?: number
  children?: PersonalSpaceTreeNode[]
  file?: PersonalSpaceFileItem
}

export interface PersonalSpaceListing {
  ownerSubject: string
  totalFiles: number
  totalBytes: number
  hasPreferences: boolean
  groups: PersonalSpaceFolderGroup[]
  looseFiles: PersonalSpaceFileItem[]
  files: PersonalSpaceFileItem[]
  tree: PersonalSpaceTreeNode[]
}

export interface PersonalSpaceUploadItemInput {
  relativePath: string
  filename?: string
  mimeType?: string
  description?: string
  tags?: string[]
  expectedSha256?: string
  data: Uint8Array
}

export interface PersonalSpaceUploadError {
  path: string
  code: string
  message: string
}

export interface PersonalSpaceUploadResult {
  file: PersonalSpaceFileItem
  uploaded: PersonalSpaceFileItem[]
  totalFiles: number
  errors: PersonalSpaceUploadError[]
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//

export function validatePersonalSpaceRelativePath(rawPath: string): {
  normalizedPath: string
  filename: string
} {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) {
    throw new HttpError(400, 'invalid_path', 'File path must not be empty')
  }
  if (
    CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed) ||
    SCHEME_RE.test(trimmed) ||
    /^file:/i.test(trimmed)
  ) {
    throw new HttpError(
      400,
      'path_traversal_blocked',
      `Disallowed personal space path: "${trimmed}"`,
    )
  }

  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new HttpError(
        400,
        'path_traversal_blocked',
        `Path traversal or empty segment is not allowed in "${trimmed}"`,
      )
    }
    if (seg.startsWith('.ar-')) {
      throw new HttpError(
        400,
        'invalid_path',
        `Reserved internal path prefix is not allowed in "${trimmed}"`,
      )
    }
  }

  const parsed = SafeRelativePathSchema.safeParse(trimmed)
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_path',
      parsed.error.issues[0]?.message ?? 'Invalid relative file path',
    )
  }

  const normalizedPath = parsed.data
  const filename = path.posix.basename(normalizedPath)
  if (!filename || filename === '.' || filename === '..') {
    throw new HttpError(400, 'invalid_filename', 'Invalid filename in personal space path')
  }

  return { normalizedPath, filename }
}

export function assertContainedPersonalStorageKey(
  storage: SandboxStorage,
  storageRelPath: string,
  ownerSubject: string,
): void {
  const safeSubject = safeEntitySegment(ownerSubject, 'tenant')
  const expectedPrefix = `spaces/customers/${safeSubject}/`

  let normalizedSegments: string[]
  try {
    normalizedSegments = sanitizeRelativeSegments(storageRelPath)
  } catch {
    throw new HttpError(400, 'path_traversal_blocked', 'Stored file path failed safety validation')
  }

  const normalizedKey = normalizedSegments.join('/')
  if (!normalizedKey.startsWith(expectedPrefix)) {
    throw new HttpError(
      403,
      'path_traversal_blocked',
      'Stored file path escaped owner personal space boundary',
    )
  }

  if (storage.kind === 'local') {
    try {
      resolveContainedPath(storage.baseDir, ...normalizedSegments)
    } catch {
      throw new HttpError(
        403,
        'path_traversal_blocked',
        'Resolved storage path escaped sandbox root',
      )
    }
  }
}

export function mapSpaceFileToPersonalItem(sf: SpaceFile): PersonalSpaceFileItem {
  const slashIdx = sf.path.lastIndexOf('/')
  const folder = slashIdx > 0 ? sf.path.slice(0, slashIdx) : null
  return {
    id: sf.id,
    path: sf.path,
    folder,
    filename: sf.filename,
    mimeType: sf.mimeType,
    previewKind: classifyPreviewKind(sf.filename, sf.mimeType),
    bytes: sf.sizeBytes,
    sha256: sf.sha256,
    uploadedBy: sf.uploadedBy,
    description: sf.description ?? null,
    tags: sf.tags,
    createdAt: sf.createdAt,
    updatedAt: sf.updatedAt,
    contentUrl: `/api/personal-space/files/${encodeURIComponent(sf.id)}/content`,
  }
}

function buildPersonalSpaceTree(files: PersonalSpaceFileItem[]): PersonalSpaceTreeNode[] {
  interface MutableDir {
    name: string
    path: string
    dirs: Map<string, MutableDir>
    files: PersonalSpaceFileItem[]
  }

  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] }

  for (const item of files) {
    const parts = item.path.split('/').filter(Boolean)
    if (parts.length <= 1) {
      root.files.push(item)
      continue
    }
    let cursor = root
    let accPath = ''
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!
      accPath = accPath ? `${accPath}/${seg}` : seg
      let child = cursor.dirs.get(seg)
      if (!child) {
        child = { name: seg, path: accPath, dirs: new Map(), files: [] }
        cursor.dirs.set(seg, child)
      }
      cursor = child
    }
    cursor.files.push(item)
  }

  const finalize = (dir: MutableDir): {
    nodes: PersonalSpaceTreeNode[]
    fileCount: number
    totalBytes: number
    latestUpdatedAt: string
  } => {
    const nodes: PersonalSpaceTreeNode[] = []
    let fileCount = 0
    let totalBytes = 0
    let latestUpdatedAt = ''

    const resolvedDirs = [...dir.dirs.values()].map((sub) => ({
      sub,
      res: finalize(sub),
    }))
    resolvedDirs.sort(
      (a, b) =>
        b.res.latestUpdatedAt.localeCompare(a.res.latestUpdatedAt) ||
        a.sub.name.localeCompare(b.sub.name, 'zh-CN'),
    )
    for (const { sub, res: subRes } of resolvedDirs) {
      fileCount += subRes.fileCount
      totalBytes += subRes.totalBytes
      if (subRes.latestUpdatedAt > latestUpdatedAt) latestUpdatedAt = subRes.latestUpdatedAt
      nodes.push({
        kind: 'folder',
        name: sub.name,
        path: sub.path,
        fileCount: subRes.fileCount,
        totalBytes: subRes.totalBytes,
        children: subRes.nodes,
      })
    }

    const sortedFiles = [...dir.files].sort(
      (a, b) =>
        (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt) ||
        a.filename.localeCompare(b.filename, 'zh-CN'),
    )
    for (const f of sortedFiles) {
      fileCount += 1
      totalBytes += f.bytes
      const ts = f.updatedAt || f.createdAt
      if (ts > latestUpdatedAt) latestUpdatedAt = ts
      nodes.push({
        kind: 'file',
        name: f.filename,
        path: f.path,
        totalBytes: f.bytes,
        file: f,
      })
    }

    return { nodes, fileCount, totalBytes, latestUpdatedAt }
  }

  return finalize(root).nodes
}

export async function countOwnerPersonalSpaceFiles(
  store: ContainerStore,
  ownerSubject: string,
): Promise<number> {
  const res = await store.pool.query(
    `SELECT COUNT(*)::int AS cnt
     FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1`,
    [ownerSubject],
  )
  return Number(res.rows[0]?.cnt ?? 0)
}

export async function listPersonalSpaceFiles(
  store: ContainerStore,
  ownerSubject: string,
): Promise<PersonalSpaceListing> {
  const { rows } = await store.pool.query(
    `SELECT * FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1
     ORDER BY updated_at DESC, created_at DESC`,
    [ownerSubject],
  )

  const files = rows.map((row) => mapSpaceFileToPersonalItem(mapSpaceFile(row)))
  const looseFiles: PersonalSpaceFileItem[] = []
  const groupMap = new Map<string, PersonalSpaceFolderGroup>()
  let totalBytes = 0

  for (const item of files) {
    totalBytes += item.bytes
    const firstSlash = item.path.indexOf('/')
    if (firstSlash <= 0) {
      looseFiles.push(item)
      continue
    }
    const topFolder = item.path.slice(0, firstSlash)
    let group = groupMap.get(topFolder)
    if (!group) {
      group = {
        folder: topFolder,
        fileCount: 0,
        totalBytes: 0,
        latestAt: item.updatedAt,
        files: [],
      }
      groupMap.set(topFolder, group)
    }
    group.fileCount += 1
    group.totalBytes += item.bytes
    if (item.updatedAt > group.latestAt) {
      group.latestAt = item.updatedAt
    }
    group.files.push(item)
  }

  const groups = [...groupMap.values()].sort((a, b) => b.latestAt.localeCompare(a.latestAt))
  const tree = buildPersonalSpaceTree(files)
  const hasPreferences = files.some((f) => f.path === '偏好与规范.md' && f.bytes > 0)

  return {
    ownerSubject,
    totalFiles: files.length,
    totalBytes,
    hasPreferences,
    groups,
    looseFiles,
    files,
    tree,
  }
}

export async function uploadPersonalSpaceItems(
  store: ContainerStore,
  ownerSubject: string,
  items: PersonalSpaceUploadItemInput[],
  options: { maxFileBytes: number; uploadedBy?: 'customer' | 'agent' | 'admin' },
): Promise<PersonalSpaceUploadResult> {
  if (items.length === 0) {
    throw new HttpError(400, 'missing_file', 'At least one file is required for upload')
  }

  const uploaded: PersonalSpaceFileItem[] = []
  const errors: PersonalSpaceUploadError[] = []
  const isSingle = items.length === 1

  for (const item of items) {
    const rawDisplayPath = String(item.relativePath || item.filename || 'file.bin')
    try {
      const validatedPath = validatePersonalSpaceRelativePath(rawDisplayPath)
      const explicitFilename = item.filename?.trim()
      if (
        explicitFilename &&
        (explicitFilename === '.' ||
          explicitFilename === '..' ||
          explicitFilename.includes('/') ||
          explicitFilename.includes('\\') ||
          CONTROL_CHARS_RE.test(explicitFilename))
      ) {
        throw new HttpError(
          400,
          'invalid_filename',
          `Invalid filename "${explicitFilename}"`,
        )
      }
      const filename = explicitFilename || validatedPath.filename
      const spaceFile = await store.uploadSpaceFile({
        scope: 'shared_customer',
        ownerSubject,
        relativePath: validatedPath.normalizedPath,
        filename,
        mimeType: item.mimeType,
        uploadedBy: options.uploadedBy ?? 'customer',
        description: item.description,
        tags: item.tags,
        data: item.data,
        expectedSha256: item.expectedSha256,
        maxFileBytes: options.maxFileBytes,
      })
      uploaded.push(mapSpaceFileToPersonalItem(spaceFile))
    } catch (err) {
      if (isSingle) {
        throw err
      }
      if (err instanceof HttpError) {
        errors.push({
          path: rawDisplayPath,
          code: err.code,
          message: err.message,
        })
      } else {
        errors.push({
          path: rawDisplayPath,
          code: 'upload_failed',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  if (uploaded.length === 0) {
    const allTooLarge = errors.length > 0 && errors.every((e) => e.code === 'payload_too_large')
    const first = errors[0]
    throw new HttpError(
      allTooLarge ? 413 : 400,
      first?.code ?? 'upload_failed',
      first?.message ?? 'All uploaded files failed validation',
      { errors },
    )
  }

  const totalFiles = await countOwnerPersonalSpaceFiles(store, ownerSubject)
  return {
    file: uploaded[0]!,
    uploaded,
    totalFiles,
    errors,
  }
}

export async function getPersonalSpaceFileContent(
  store: ContainerStore,
  ownerSubject: string,
  fileId: string,
): Promise<{ meta: PersonalSpaceFileItem; bytes: Uint8Array }> {
  const { rows } = await store.pool.query(
    `SELECT * FROM space_files
     WHERE id = $1 AND scope = 'shared_customer' AND owner_subject = $2`,
    [fileId, ownerSubject],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(
      404,
      'personal_space_file_not_found',
      `Personal space file not found: ${fileId}`,
    )
  }
  const storageRelPath = String(row.storage_rel_path || '')
  assertContainedPersonalStorageKey(store.storage, storageRelPath, ownerSubject)

  const sf = mapSpaceFile(row)
  const bytes = await store.storage.readStoredFile(storageRelPath, sf.sha256)
  return {
    meta: mapSpaceFileToPersonalItem(sf),
    bytes,
  }
}

export async function deletePersonalSpaceFile(
  store: ContainerStore,
  ownerSubject: string,
  fileId: string,
): Promise<{ deleted: true; id: string }> {
  const { rows } = await store.pool.query(
    `SELECT id, storage_rel_path FROM space_files
     WHERE id = $1 AND scope = 'shared_customer' AND owner_subject = $2`,
    [fileId, ownerSubject],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(
      404,
      'personal_space_file_not_found',
      `Personal space file not found: ${fileId}`,
    )
  }
  const storageRelPath = String(row.storage_rel_path || '')
  if (storageRelPath) {
    assertContainedPersonalStorageKey(store.storage, storageRelPath, ownerSubject)
  }

  await store.pool.query(
    `DELETE FROM space_files
     WHERE id = $1 AND scope = 'shared_customer' AND owner_subject = $2`,
    [fileId, ownerSubject],
  )
  if (storageRelPath) {
    await store.storage.deleteStoredFile(storageRelPath)
  }
  return { deleted: true, id: fileId }
}

/**
 * Clean service helper allowing projects, routes, and Agent MCP integrations to
 * link/import raw materials from an owner's Personal Material Space into an Engineering Repo.
 */
export async function linkPersonalSpaceFileToProject(
  store: ContainerStore,
  expectedAccess: string | ProjectAccessContext,
  projectId: string,
  spaceFileId: string,
  options: { maxFileBytes?: number; maxProjectStorageBytes?: number } = {},
): Promise<{ file: SandboxFile & { previewKind: PreviewKind }; deduplicated: boolean }> {
  const result = await store.importSharedFileToProject(
    expectedAccess,
    projectId,
    { spaceFileId },
    options,
  )
  return {
    file: withPreviewKind(result.file),
    deduplicated: result.deduplicated,
  }
}

/**
 * Read-only helper for projects & Agent MCP services to inspect the project owner's Personal Material Space.
 */
export async function listPersonalSpaceFilesForProjectOwner(
  store: ContainerStore,
  projectId: string,
  expectedAccess?: string | ProjectAccessContext,
): Promise<PersonalSpaceListing> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  return listPersonalSpaceFiles(store, project.subject)
}
