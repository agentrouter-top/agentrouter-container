// Engineering Repo Version History (`project_repo_versions`) repository, line-level diff & safe 1-click restore.
// Self-bootstraps via idempotent `CREATE TABLE IF NOT EXISTS` cached per Pool (zero `server/db.ts` edits).
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { SafeRelativePathSchema, type SandboxArea, type SandboxFile } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { mapSandboxFile, toIso } from '../shared/mappers.ts'
import { shouldHideWorkingArea, type ProjectAccessContext } from '../shared/types.ts'
import { classifyPreviewKind } from './preview-classifier.ts'

export type RepoVersionAuthor = 'customer' | 'agent' | 'system'

export interface RepoVersionItem {
  id: string
  projectId: string
  version: string
  summary: string
  fileId: string | null
  path: string
  sha256: string
  createdBy: RepoVersionAuthor
  createdAt: string
  hasContentSnapshot: boolean
  synthetic?: boolean
}

export interface RepoVersionListResponse {
  projectId: string
  currentVersion: string
  versions: RepoVersionItem[]
}

export interface RepoVersionDiffLine {
  type: 'context' | 'add' | 'del'
  text: string
  oldLine?: number
  newLine?: number
}

export interface RepoVersionDiffResponse {
  projectId: string
  path: string
  fromVersion: string
  toVersion: string
  stats: { added: number; removed: number }
  lines: RepoVersionDiffLine[]
}

export interface RepoVersionRestoreResponse {
  ok: true
  restoredFromVersion: string
  newVersion: string
  fileId: string
  snapshot: RepoVersionItem
}

const schemaInitCache = new WeakMap<Pool, Promise<void>>()

export function ensureWorkspaceVersionsSchema(pool: Pool): Promise<void> {
  const existing = schemaInitCache.get(pool)
  if (existing) return existing

  const initPromise = withTransaction(pool, async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS project_repo_versions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        version TEXT NOT NULL,
        summary TEXT NOT NULL,
        file_id TEXT,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        content_snapshot TEXT,
        created_by TEXT NOT NULL CHECK (created_by IN ('customer', 'agent', 'system')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_project_repo_versions_project
        ON project_repo_versions (project_id, created_at DESC)
    `)
  }).catch((err) => {
    schemaInitCache.delete(pool)
    throw err
  })

  schemaInitCache.set(pool, initPromise)
  return initPromise
}

export function computeNextVersionLabel(latestVersion: string | null | undefined): string {
  const raw = String(latestVersion ?? '').trim()
  if (!raw) return 'v0.1'

  const semverMatch = raw.match(/^(v?)(\d+)\.(\d+)(?:\.(\d+))?$/)
  if (semverMatch) {
    const prefix = semverMatch[1] || 'v'
    const major = Number(semverMatch[2])
    const minor = Number(semverMatch[3])
    if (semverMatch[4] !== undefined) {
      const patch = Number(semverMatch[4]) + 1
      return `${prefix}${major}.${minor}.${patch}`
    }
    return `${prefix}${major}.${minor + 1}`
  }

  const trailingInt = raw.match(/^(.*?)(\d+)$/)
  if (trailingInt) {
    return `${trailingInt[1]}${Number(trailingInt[2]) + 1}`
  }
  return 'v0.2'
}

export function mapRepoVersionRow(row: Record<string, unknown>): RepoVersionItem {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    version: String(row.version),
    summary: String(row.summary),
    fileId: row.file_id ? String(row.file_id) : null,
    path: String(row.path),
    sha256: String(row.sha256),
    createdBy: row.created_by as RepoVersionAuthor,
    createdAt: toIso(row.created_at),
    hasContentSnapshot:
      row.content_snapshot !== null && row.content_snapshot !== undefined,
  }
}

export async function insertRepoVersionTx(
  queryable: Pool | PoolClient,
  input: {
    projectId: string
    version: string
    summary: string
    fileId: string | null
    path: string
    sha256: string
    contentSnapshot: string | null
    createdBy: RepoVersionAuthor
  },
): Promise<RepoVersionItem> {
  const id = `ver_${randomUUID().slice(0, 12)}`
  const { rows } = await queryable.query(
    `INSERT INTO project_repo_versions (
       id, project_id, version, summary, file_id, path, sha256, content_snapshot, created_by, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
     RETURNING *`,
    [
      id,
      input.projectId,
      input.version,
      input.summary.slice(0, 500),
      input.fileId,
      input.path,
      input.sha256,
      input.contentSnapshot,
      input.createdBy,
    ],
  )
  return mapRepoVersionRow(rows[0]!)
}

export async function getLatestRepoVersionLabel(
  queryable: Pool | PoolClient,
  projectId: string,
): Promise<string | null> {
  const { rows } = await queryable.query(
    `SELECT version FROM project_repo_versions
     WHERE project_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [projectId],
  )
  return rows[0]?.version ? String(rows[0].version) : null
}

function isHiddenWorkingPath(filePath: string, area?: string | null): boolean {
  if (area === 'working') return true
  const norm = String(filePath || '').replace(/\\/g, '/').toLowerCase()
  return norm.startsWith('working/') || norm.startsWith('working-drafts/')
}

function synthesizeLegacyVersions(
  projectId: string,
  visibleFiles: SandboxFile[],
): RepoVersionItem[] {
  const byLatest = (a: SandboxFile, b: SandboxFile): number =>
    (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt) ||
    b.createdAt.localeCompare(a.createdAt)

  const prioritized = [...visibleFiles]
    .filter((f) => f.area === 'deliverables' || f.path.toLowerCase() === 'readme.md' || Boolean(f.version))
    .sort(byLatest)
    .slice(0, 20)

  const list = prioritized.length > 0 ? prioritized : [...visibleFiles].sort(byLatest).slice(0, 5)
  return list.map((file, idx) => ({
    id: `syn_${file.id}`,
    projectId,
    version: file.version || `v0.${Math.max(1, list.length - idx)}`,
    summary:
      file.path.toLowerCase() === 'readme.md'
        ? '项目简报 README.md'
        : `仓库文件 ${file.filename}`,
    fileId: file.id,
    path: file.path,
    sha256: file.sha256,
    createdBy: file.uploadedBy === 'customer' ? 'customer' : 'agent',
    createdAt: file.updatedAt ?? file.createdAt,
    hasContentSnapshot: isTextDiffableFile(file.filename, file.mimeType),
    synthetic: true,
  }))
}

export function isTextDiffableFile(filename: string, mimeType?: string | null): boolean {
  const kind = classifyPreviewKind(filename, mimeType)
  return kind === 'markdown' || kind === 'code'
}

export async function listProjectRepoVersions(
  store: ContainerStore,
  projectId: string,
  expectedAccess?: string | ProjectAccessContext,
): Promise<RepoVersionListResponse> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  await ensureWorkspaceVersionsSchema(store.pool)

  const hideWorking = shouldHideWorkingArea(project, expectedAccess)
  const { rows } = await store.pool.query(
    `SELECT v.*, sf.area AS file_area
     FROM project_repo_versions v
     LEFT JOIN sandbox_files sf ON sf.id = v.file_id AND sf.project_id = v.project_id
     WHERE v.project_id = $1
     ORDER BY v.created_at DESC, v.id DESC
     LIMIT 100`,
    [project.id],
  )

  const persisted = rows
    .filter((row) => !hideWorking || !isHiddenWorkingPath(String(row.path ?? ''), row.file_area ? String(row.file_area) : null))
    .map(mapRepoVersionRow)

  if (persisted.length > 0) {
    return {
      projectId: project.id,
      currentVersion: persisted[0]!.version,
      versions: persisted,
    }
  }

  const visibleFiles = await store.listProjectFiles(project.id, expectedAccess)
  const synthetic = synthesizeLegacyVersions(project.id, visibleFiles)
  return {
    projectId: project.id,
    currentVersion: synthetic[0]?.version ?? 'v0.1',
    versions: synthetic,
  }
}

// ---- Deterministic Zero-Dependency Line Diff (LCS with common-prefix/suffix trim) -----------------------

const MAX_LCS_CELLS = 2_000_000

function splitLines(text: string): string[] {
  if (!text) return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

export function computeLineDiff(fromText: string, toText: string): {
  stats: { added: number; removed: number }
  lines: RepoVersionDiffLine[]
} {
  const a = splitLines(fromText)
  const b = splitLines(toText)

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)

  const lines: RepoVersionDiffLine[] = []
  let added = 0
  let removed = 0

  for (let i = 0; i < prefix; i += 1) {
    lines.push({ type: 'context', text: a[i]!, oldLine: i + 1, newLine: i + 1 })
  }

  if (midA.length === 0 && midB.length === 0) {
    // identical
  } else if (midA.length * midB.length > MAX_LCS_CELLS) {
    // Safe O(n+m) fallback for very large files so diff never OOMs or hangs
    for (let i = 0; i < midA.length; i += 1) {
      removed += 1
      lines.push({ type: 'del', text: midA[i]!, oldLine: prefix + i + 1 })
    }
    for (let j = 0; j < midB.length; j += 1) {
      added += 1
      lines.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
    }
  } else {
    const n = midA.length
    const m = midB.length
    const dp = new Uint32Array((n + 1) * (m + 1))
    const stride = m + 1
    for (let i = n - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride
      const nextRowOffset = (i + 1) * stride
      for (let j = m - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1
        } else {
          const down = dp[nextRowOffset + j]!
          const right = dp[rowOffset + j + 1]!
          dp[rowOffset + j] = down >= right ? down : right
        }
      }
    }

    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        lines.push({
          type: 'context',
          text: midA[i]!,
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        })
        i += 1
        j += 1
      } else if (i < n && (j === m || dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!)) {
        removed += 1
        lines.push({ type: 'del', text: midA[i]!, oldLine: prefix + i + 1 })
        i += 1
      } else {
        added += 1
        lines.push({ type: 'add', text: midB[j]!, newLine: prefix + j + 1 })
        j += 1
      }
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const oldIdx = a.length - suffix + s
    const newIdx = b.length - suffix + s
    lines.push({ type: 'context', text: a[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 })
  }

  return { stats: { added, removed }, lines }
}

interface ResolvedSnapshot {
  id: string
  version: string
  path: string
  fileId: string | null
  content: string
  createdAt: string
}

async function resolveSnapshotContent(
  store: ContainerStore,
  projectId: string,
  versionId: string,
  expectedAccess?: string | ProjectAccessContext,
): Promise<ResolvedSnapshot> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  await ensureWorkspaceVersionsSchema(store.pool)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)

  if (versionId.startsWith('syn_')) {
    const fileId = versionId.slice(4)
    const { meta, bytes } = await store.getFileForDownload(project.id, fileId, expectedAccess)
    if (!isTextDiffableFile(meta.filename, meta.mimeType)) {
      throw new HttpError(
        400,
        'diff_unsupported_binary',
        `File "${meta.filename}" is binary and does not support textual diff or text restore`,
      )
    }
    return {
      id: versionId,
      version: meta.version || 'v0.1',
      path: meta.path,
      fileId: meta.id,
      content: Buffer.from(bytes).toString('utf8'),
      createdAt: meta.createdAt,
    }
  }

  const { rows } = await store.pool.query(
    `SELECT v.*, sf.area AS file_area
     FROM project_repo_versions v
     LEFT JOIN sandbox_files sf ON sf.id = v.file_id AND sf.project_id = v.project_id
     WHERE v.id = $1 AND v.project_id = $2`,
    [versionId, project.id],
  )
  const row = rows[0]
  if (
    !row ||
    (hideWorking &&
      isHiddenWorkingPath(String(row.path ?? ''), row.file_area ? String(row.file_area) : null))
  ) {
    throw new HttpError(404, 'version_not_found', `Repo version not found: ${versionId}`)
  }

  let content: string | null =
    row.content_snapshot !== null && row.content_snapshot !== undefined
      ? String(row.content_snapshot)
      : null

  if (content === null) {
    if (!row.file_id) {
      throw new HttpError(
        400,
        'snapshot_content_unavailable',
        `Version ${String(row.version)} does not have a text snapshot`,
      )
    }
    const { meta, bytes } = await store.getFileForDownload(
      project.id,
      String(row.file_id),
      expectedAccess,
    )
    if (!isTextDiffableFile(meta.filename, meta.mimeType)) {
      throw new HttpError(
        400,
        'diff_unsupported_binary',
        `File "${meta.filename}" is binary and does not support textual diff`,
      )
    }
    content = Buffer.from(bytes).toString('utf8')
  }

  return {
    id: String(row.id),
    version: String(row.version),
    path: String(row.path),
    fileId: row.file_id ? String(row.file_id) : null,
    content,
    createdAt: toIso(row.created_at),
  }
}

async function resolveCurrentPathContent(
  store: ContainerStore,
  projectId: string,
  targetPath: string,
  expectedAccess?: string | ProjectAccessContext,
): Promise<{ version: string; content: string } | null> {
  const visibleFiles = await store.listProjectFiles(projectId, expectedAccess)
  const lowerTarget = targetPath.toLowerCase()
  const areaPriority: Record<SandboxArea, number> = {
    deliverables: 0,
    working: 1,
    inputs: 2,
  }
  const matching = visibleFiles
    .filter((f) => f.path.toLowerCase() === lowerTarget)
    .sort((a, b) => {
      const pDiff = areaPriority[a.area] - areaPriority[b.area]
      if (pDiff !== 0) return pDiff
      return b.createdAt.localeCompare(a.createdAt)
    })

  const activeFile = matching[0]
  if (!activeFile) return null
  if (!isTextDiffableFile(activeFile.filename, activeFile.mimeType)) {
    throw new HttpError(
      400,
      'diff_unsupported_binary',
      `Current file "${activeFile.filename}" is binary and cannot be text-diffed`,
    )
  }
  const { bytes } = await store.getFileForDownload(projectId, activeFile.id, expectedAccess)
  const latestVer = await getLatestRepoVersionLabel(store.pool, projectId)
  return {
    version: activeFile.version || latestVer || 'current',
    content: Buffer.from(bytes).toString('utf8'),
  }
}

export async function diffProjectRepoVersion(
  store: ContainerStore,
  projectId: string,
  versionId: string,
  compareTo: string | null | undefined,
  expectedAccess?: string | ProjectAccessContext,
): Promise<RepoVersionDiffResponse> {
  const baseSnap = await resolveSnapshotContent(store, projectId, versionId, expectedAccess)
  const normalizedCompare = compareTo?.trim() || ''

  if (normalizedCompare && normalizedCompare !== 'current') {
    const targetSnap = await resolveSnapshotContent(
      store,
      projectId,
      normalizedCompare,
      expectedAccess,
    )
    const diff = computeLineDiff(baseSnap.content, targetSnap.content)
    return {
      projectId,
      path: baseSnap.path,
      fromVersion: baseSnap.version,
      toVersion: targetSnap.version,
      stats: diff.stats,
      lines: diff.lines,
    }
  }

  // Compare against current file if explicitly requested or if baseSnap is not the latest snapshot for this path
  const samePathRes = await store.pool.query(
    `SELECT id, version, content_snapshot, file_id, created_at
     FROM project_repo_versions
     WHERE project_id = $1 AND LOWER(path) = LOWER($2)
     ORDER BY created_at DESC, id DESC`,
    [projectId, baseSnap.path],
  )

  const latestRow = samePathRes.rows[0]
  const isLatestSnapshot = Boolean(latestRow && String(latestRow.id) === baseSnap.id)

  if (!normalizedCompare && isLatestSnapshot) {
    const prevRow = samePathRes.rows[1]
    if (prevRow) {
      const prevSnap = await resolveSnapshotContent(
        store,
        projectId,
        String(prevRow.id),
        expectedAccess,
      )
      const diff = computeLineDiff(prevSnap.content, baseSnap.content)
      return {
        projectId,
        path: baseSnap.path,
        fromVersion: prevSnap.version,
        toVersion: baseSnap.version,
        stats: diff.stats,
        lines: diff.lines,
      }
    }
    const diff = computeLineDiff('', baseSnap.content)
    return {
      projectId,
      path: baseSnap.path,
      fromVersion: 'empty',
      toVersion: baseSnap.version,
      stats: diff.stats,
      lines: diff.lines,
    }
  }

  const currentDoc = await resolveCurrentPathContent(
    store,
    projectId,
    baseSnap.path,
    expectedAccess,
  )
  const toText = currentDoc ? currentDoc.content : baseSnap.content
  const toVersion = currentDoc ? currentDoc.version : 'current'
  const diff = computeLineDiff(baseSnap.content, toText)

  return {
    projectId,
    path: baseSnap.path,
    fromVersion: baseSnap.version,
    toVersion,
    stats: diff.stats,
    lines: diff.lines,
  }
}

export async function restoreProjectRepoVersion(
  store: ContainerStore,
  projectId: string,
  versionId: string,
  expectedAccess: string | ProjectAccessContext,
  options: {
    writeReadme: (input: {
      projectId: string
      expectedAccess: string | ProjectAccessContext
      markdown: string
      summary: string
      createdBy: RepoVersionAuthor
    }) => Promise<{ fileId: string; version: string; snapshot: RepoVersionItem | null }>
  },
): Promise<RepoVersionRestoreResponse> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(
      409,
      'project_closed',
      `Project ${project.id} is ${project.status} and cannot restore versions`,
    )
  }

  const snap = await resolveSnapshotContent(store, project.id, versionId, expectedAccess)
  const restoreSummary = `从 ${snap.version} 恢复`

  if (snap.path.toLowerCase() === 'readme.md') {
    const written = await options.writeReadme({
      projectId: project.id,
      expectedAccess,
      markdown: snap.content,
      summary: restoreSummary,
      createdBy: 'customer',
    })
    if (!written.snapshot) {
      throw new HttpError(500, 'restore_snapshot_failed', 'Failed to record restored version snapshot')
    }
    return {
      ok: true,
      restoredFromVersion: snap.version,
      newVersion: written.version,
      fileId: written.fileId,
      snapshot: written.snapshot,
    }
  }

  // Non-README text file: non-destructive forward restore as new deliverable snapshot
  await ensureWorkspaceVersionsSchema(store.pool)
  const relPath = SafeRelativePathSchema.parse(snap.path)
  const filename = relPath.split('/').pop() || 'restored.md'
  const data = Buffer.from(snap.content, 'utf8')
  const newFileId = `fil_${randomUUID().slice(0, 12)}`
  const stored = await store.storage.writeProjectFile({
    subject: project.subject,
    projectId: project.id,
    area: 'deliverables',
    fileId: newFileId,
    relativePath: relPath,
    data,
  })

  try {
    const txRes = await withTransaction(store.pool, async (client) => {
      const projRes = await client.query(`SELECT purged_at FROM projects WHERE id = $1 FOR UPDATE`, [
        project.id,
      ])
      if (projRes.rows[0]?.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
      }
      const latestVer = await getLatestRepoVersionLabel(client, project.id)
      const nextVer = computeNextVersionLabel(latestVer)
      const mimeType =
        classifyPreviewKind(filename) === 'markdown'
          ? 'text/markdown; charset=utf-8'
          : 'text/plain; charset=utf-8'

      const fileRes = await client.query(
        `INSERT INTO sandbox_files (
           id, project_id, subject, area, path, filename, mime_type,
           bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
         ) VALUES ($1, $2, $3, 'deliverables', $4, $5, $6, $7, $8, $9, 'customer', $10, NOW(), NOW())
         RETURNING *`,
        [
          newFileId,
          project.id,
          project.subject,
          relPath,
          filename,
          mimeType,
          stored.bytes,
          stored.sha256,
          nextVer,
          stored.storageRelPath,
        ],
      )
      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])
      const createdFile = mapSandboxFile(fileRes.rows[0]!)
      const snapshot = await insertRepoVersionTx(client, {
        projectId: project.id,
        version: nextVer,
        summary: restoreSummary,
        fileId: createdFile.id,
        path: relPath,
        sha256: stored.sha256,
        contentSnapshot: snap.content,
        createdBy: 'customer',
      })
      return { fileId: createdFile.id, newVersion: nextVer, snapshot }
    })

    return {
      ok: true,
      restoredFromVersion: snap.version,
      newVersion: txRes.newVersion,
      fileId: txRes.fileId,
      snapshot: txRes.snapshot,
    }
  } catch (err) {
    await store.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }
}
