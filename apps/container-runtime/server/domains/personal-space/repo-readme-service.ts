// Engineering Repo `README.md` Project Briefing (`项目简报`) & Multi-Repo Switcher Metadata Service.
// Universal & domain-agnostic — ZERO hardcoded bidding-only metrics; 100% manual_release & pilot-safe.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { DirectoryIndex, Project, SandboxArea, SandboxFile } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { mapSandboxFile, toIso } from '../shared/mappers.ts'
import { shouldHideWorkingArea, type ProjectAccessContext } from '../shared/types.ts'
import {
  README_DIR_INDEX_END,
  README_DIR_INDEX_START,
  buildProjectDirectoryIndex,
  refreshMarkedReadmeDirectoryIndex,
  renderReadmeDirectoryIndexBlock,
} from '../spaces/dir-index-builder.ts'
import { classifyPreviewKind } from './preview-classifier.ts'
import {
  computeNextVersionLabel,
  ensureWorkspaceVersionsSchema,
  getLatestRepoVersionLabel,
  insertRepoVersionTx,
  listProjectRepoVersions,
  type RepoVersionAuthor,
  type RepoVersionItem,
} from './repo-versions-repo.ts'

export const UpdateProjectReadmeBodySchema = z.object({
  markdown: z.string().min(1, 'README markdown must not be empty').max(500_000),
  version: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[a-zA-Z0-9._-]+$/, 'version must be a safe version label (e.g. v0.2)')
    .optional(),
  summary: z.string().trim().min(1).max(500).optional(),
  createSnapshot: z.boolean().default(true),
})

export interface ProjectReadmeResponse {
  projectId: string
  title: string
  markdown: string
  source: 'file' | 'generated'
  fileId: string | null
  version: string
  updatedAt: string
  stats: {
    fileCount: number
    totalBytes: number
    versionCount: number
  }
}

export interface ProjectReadmeWriteResponse {
  projectId: string
  fileId: string
  version: string
  updatedAt: string
  snapshot: RepoVersionItem | null
}

export interface EnrichedProjectListItem extends Project {
  fileCount: number
  hasReadme: boolean
  latestVersion: string
  primaryDocFileId: string | null
  primaryDocFilename: string | null
}

function formatBytesHuman(bytes: number): string {
  const n = Math.max(0, Number(bytes || 0))
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function escapeMdCell(raw: string): string {
  return String(raw || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function formatProjectStatusLabel(status: string): string {
  switch (status) {
    case 'draft':
      return '草稿'
    case 'open':
      return '进行中'
    case 'claimed':
    case 'in_progress':
      return '协同处理中'
    case 'awaiting_customer':
      return '待确认'
    case 'delivered':
      return '已交付'
    case 'completed':
      return '已完成'
    case 'cancelled':
      return '已取消'
    default:
      return status
  }
}

function findVisibleReadmeFile(visibleFiles: SandboxFile[]): SandboxFile | null {
  const areaRank: Record<SandboxArea, number> = {
    deliverables: 0,
    working: 1,
    inputs: 2,
  }

  const rootMatches = visibleFiles
    .filter((f) => f.path.toLowerCase() === 'readme.md')
    .sort((a, b) => {
      const rankDiff = areaRank[a.area] - areaRank[b.area]
      if (rankDiff !== 0) return rankDiff
      return (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)
    })
  if (rootMatches[0]) return rootMatches[0]

  const basenameMatches = visibleFiles
    .filter((f) => f.filename.toLowerCase() === 'readme.md')
    .sort((a, b) => {
      const rankDiff = areaRank[a.area] - areaRank[b.area]
      if (rankDiff !== 0) return rankDiff
      return (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)
    })
  return basenameMatches[0] ?? null
}

function pickPrimaryDocFile(visibleFiles: SandboxFile[]): SandboxFile | null {
  const areaRank: Record<SandboxArea, number> = {
    deliverables: 0,
    working: 1,
    inputs: 2,
  }
  const kindRank: Record<string, number> = {
    a4_doc: 0,
    markdown: 1,
    pdf: 2,
    spreadsheet: 3,
    code: 4,
    image: 5,
    binary: 6,
  }

  const candidates = visibleFiles.filter(
    (f) => f.filename.toLowerCase() !== 'readme.md' && !f.mimeType.toLowerCase().startsWith('audio/'),
  )
  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    const areaDiff = areaRank[a.area] - areaRank[b.area]
    if (areaDiff !== 0) return areaDiff
    const kindA = kindRank[classifyPreviewKind(a.filename, a.mimeType)] ?? 9
    const kindB = kindRank[classifyPreviewKind(b.filename, b.mimeType)] ?? 9
    if (kindA !== kindB) return kindA - kindB
    return (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)
  })
  return candidates[0] ?? null
}

export function buildStarterReadmeMarkdown(input: {
  title: string
  description?: string
  initialPrompt?: string
  personalFileCount: number
  zeroFile?: boolean
  hasPreferences?: boolean
}): string {
  const cleanTitle = input.title.trim() || '新建工程仓库'
  const goalText = (input.description || input.initialPrompt || '').trim()
  const isZeroFile = Boolean(input.zeroFile) || input.personalFileCount === 0

  const lines: string[] = [
    `# ${cleanTitle}`,
    '',
    goalText
      ? goalText
      : '本工程仓库用于沉淀项目目标、结构化工作文档与可追溯版本记录，可在右侧主对话中持续推进与修订。',
    '',
  ]

  if (isZeroFile) {
    lines.push(
      '> **资料来源：**零参考件起草（可随时切换至「个人空间」补充参考资料并让 Agent 引用）。',
      '',
    )
  } else {
    lines.push(
      `> **资料来源：**个人资料空间已有 ${input.personalFileCount} 份参考原件，可随时按需引入本工程仓库。`,
      '',
    )
  }

  if (input.hasPreferences) {
    lines.push(
      '> **个人规范：**已关联个人偏好与规范.md（Agent 起草与修订将自动遵循）。',
      '',
    )
  }

  lines.push(
    '## 仓库概览',
    '',
    '| 维度 | 当前状态 |',
    '| --- | --- |',
    '| 工程状态 | 进行中 |',
    `| 启动方式 | ${isZeroFile ? '零资料直接立项' : '标准立项建仓'} |`,
    '| 初始版本 | `v0.1` |',
    '',
    README_DIR_INDEX_START,
    '## 资料目录索引（自动统计）',
    '',
    '当前仓库暂未收录项目资料文件，上传参考资料或生成工作文档后将在此自动汇总客观统计。',
    README_DIR_INDEX_END,
    '',
    '## 仓库文档',
    '',
    '- 尚无正式文档，请在右侧主对话中交代目标或从「个人空间」引入参考资料。',
    '',
    '## 版本记录',
    '',
    `- \`v0.1\` — ${isZeroFile ? '零参考件直接立项，初始化工程仓库与 README.md' : '初始化工程仓库与项目简报 README.md'}`,
    '',
  )

  return lines.join('\n')
}

export function buildGeneratedFallbackReadme(input: {
  project: Project
  visibleFiles: SandboxFile[]
  versions: RepoVersionItem[]
  hideWorking?: boolean
  directoryIndex?: DirectoryIndex
}): string {
  const { project, visibleFiles, versions } = input
  const totalBytes = visibleFiles.reduce((sum, f) => sum + Number(f.bytes || 0), 0)
  const directoryIndex =
    input.directoryIndex ??
    buildProjectDirectoryIndex({
      projectId: project.id,
      files: visibleFiles,
      hideWorking: Boolean(input.hideWorking),
    })

  const docFiles = [...visibleFiles]
    .filter((f) => f.filename.toLowerCase() !== 'readme.md')
    .sort((a, b) => {
      if (a.area === 'deliverables' && b.area !== 'deliverables') return -1
      if (b.area === 'deliverables' && a.area !== 'deliverables') return 1
      return (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)
    })
    .slice(0, 10)

  const lines: string[] = [
    `# ${project.title}`,
    '',
    `当前工程仓库共收录 **${visibleFiles.length} 份文件**（合计 ${formatBytesHuman(totalBytes)}），状态为「${formatProjectStatusLabel(project.status)}」。`,
    '',
    renderReadmeDirectoryIndexBlock(directoryIndex),
  ]

  lines.push('', '## 仓库文档', '')
  if (docFiles.length > 0) {
    for (const f of docFiles) {
      const areaNote =
        f.area === 'deliverables' ? '交付成果' : f.area === 'working' ? '工作文档' : '原始资料'
      lines.push(
        `- \`${escapeMdCell(f.path)}\` — ${areaNote}（${formatBytesHuman(f.bytes)}）`,
      )
    }
  } else {
    lines.push('- 仓库暂无文档，可直接发起对话生成或从个人空间引入资料。')
  }

  lines.push('', '## 版本记录', '')
  if (versions.length > 0) {
    for (const ver of versions.slice(0, 5)) {
      lines.push(`- \`${ver.version}\` — ${escapeMdCell(ver.summary)}`)
    }
  } else {
    lines.push(`- \`v0.1\` — 工程仓库创建于 ${project.createdAt.slice(0, 10)}`)
  }
  lines.push('')

  return lines.join('\n')
}

export async function getProjectReadme(
  store: ContainerStore,
  projectId: string,
  expectedAccess?: string | ProjectAccessContext,
): Promise<ProjectReadmeResponse> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  await ensureWorkspaceVersionsSchema(store.pool)

  const visibleFiles = await store.listProjectFiles(project.id, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)
  const directoryIndex = buildProjectDirectoryIndex({
    projectId: project.id,
    files: visibleFiles,
    hideWorking,
  })
  const versionInfo = await listProjectRepoVersions(store, project.id, expectedAccess)

  const totalBytes = visibleFiles.reduce((sum, f) => sum + Number(f.bytes || 0), 0)
  const readmeFile = findVisibleReadmeFile(visibleFiles)

  if (readmeFile) {
    const { bytes } = await store.getFileForDownload(project.id, readmeFile.id, expectedAccess)
    const rawMarkdown = Buffer.from(bytes).toString('utf8')
    const markdown = refreshMarkedReadmeDirectoryIndex(rawMarkdown, directoryIndex)
    const latestReadmeVer =
      versionInfo.versions.find((v) => v.path.toLowerCase() === 'readme.md')?.version ??
      readmeFile.version ??
      versionInfo.currentVersion

    const tsRes = await store.pool.query(
      `SELECT updated_at, created_at FROM sandbox_files
       WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
      [readmeFile.id, project.id],
    )
    const updatedAt = tsRes.rows[0]
      ? toIso(tsRes.rows[0].updated_at ?? tsRes.rows[0].created_at)
      : readmeFile.createdAt

    return {
      projectId: project.id,
      title: project.title,
      markdown,
      source: 'file',
      fileId: readmeFile.id,
      version: latestReadmeVer || 'v0.1',
      updatedAt,
      stats: {
        fileCount: visibleFiles.length,
        totalBytes,
        versionCount: versionInfo.versions.length,
      },
    }
  }

  const markdown = buildGeneratedFallbackReadme({
    project,
    visibleFiles,
    versions: versionInfo.versions,
    hideWorking,
    directoryIndex,
  })

  return {
    projectId: project.id,
    title: project.title,
    markdown,
    source: 'generated',
    fileId: null,
    version: versionInfo.currentVersion || 'v0.1',
    updatedAt: project.updatedAt,
    stats: {
      fileCount: visibleFiles.length,
      totalBytes,
      versionCount: versionInfo.versions.length,
    },
  }
}

export async function writeProjectReadme(
  store: ContainerStore,
  input: {
    projectId: string
    expectedAccess?: string | ProjectAccessContext
    rawBody: unknown
    createdBy: RepoVersionAuthor
  },
): Promise<ProjectReadmeWriteResponse> {
  const body = UpdateProjectReadmeBodySchema.parse(input.rawBody)
  const project = await store.getProjectOrThrow(input.projectId, input.expectedAccess)

  if (project.status === 'cancelled' || project.status === 'completed') {
    throw new HttpError(
      409,
      'project_closed',
      `Project ${project.id} is ${project.status} and README.md can no longer be updated`,
    )
  }

  await ensureWorkspaceVersionsSchema(store.pool)

  const data = Buffer.from(body.markdown, 'utf8')
  const blobId = `fil_${randomUUID().slice(0, 12)}`
  const stored = await store.storage.writeProjectFile({
    subject: project.subject,
    projectId: project.id,
    area: 'deliverables',
    fileId: blobId,
    relativePath: 'README.md',
    data,
    contentType: 'text/markdown; charset=utf-8',
  })

  let oldStorageRelPath: string | null = null
  try {
    const txRes = await withTransaction(store.pool, async (client) => {
      const projRes = await client.query(`SELECT purged_at FROM projects WHERE id = $1 FOR UPDATE`, [
        project.id,
      ])
      if (projRes.rows[0]?.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
      }

      const existingRes = await client.query(
        `SELECT * FROM sandbox_files
         WHERE project_id = $1 AND area = 'deliverables' AND LOWER(path) = 'readme.md'
           AND purged_at IS NULL AND deleted_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [project.id],
      )
      const existingRow = existingRes.rows[0] ?? null

      const latestVer = await getLatestRepoVersionLabel(client, project.id)
      const nextVersion = body.version ?? computeNextVersionLabel(latestVer)

      let fileId: string
      let updatedAt: string

      if (existingRow) {
        fileId = String(existingRow.id)
        oldStorageRelPath = String(existingRow.storage_rel_path || '')
        const updRes = await client.query(
          `UPDATE sandbox_files
           SET path = 'README.md',
               filename = 'README.md',
               mime_type = 'text/markdown; charset=utf-8',
               bytes = $3,
               sha256 = $4,
               version = $5,
               storage_rel_path = $6,
               updated_at = GREATEST(clock_timestamp(), COALESCE(updated_at, created_at) + INTERVAL '1 millisecond')
           WHERE id = $1 AND project_id = $2
           RETURNING *`,
          [fileId, project.id, stored.bytes, stored.sha256, nextVersion, stored.storageRelPath],
        )
        updatedAt = toIso(updRes.rows[0]!.updated_at ?? updRes.rows[0]!.created_at)
      } else {
        fileId = blobId
        const insRes = await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at, updated_at
           ) VALUES (
             $1, $2, $3, 'deliverables', 'README.md', 'README.md', 'text/markdown; charset=utf-8',
             $4, $5, $6, $7, $8, NOW(), NOW()
           )
           RETURNING *`,
          [
            fileId,
            project.id,
            project.subject,
            stored.bytes,
            stored.sha256,
            nextVersion,
            input.createdBy === 'customer' ? 'customer' : 'agent',
            stored.storageRelPath,
          ],
        )
        updatedAt = toIso(insRes.rows[0]!.updated_at ?? insRes.rows[0]!.created_at)
      }

      await client.query(`UPDATE projects SET updated_at = NOW() WHERE id = $1`, [project.id])

      let snapshot: RepoVersionItem | null = null
      if (body.createSnapshot !== false) {
        snapshot = await insertRepoVersionTx(client, {
          projectId: project.id,
          version: nextVersion,
          summary: body.summary ?? (existingRow ? '更新项目简报 README.md' : '初始化项目简报 README.md'),
          fileId,
          path: 'README.md',
          sha256: stored.sha256,
          contentSnapshot: body.markdown,
          createdBy: input.createdBy,
        })
      }

      return { fileId, version: nextVersion, updatedAt, snapshot }
    })

    if (oldStorageRelPath && oldStorageRelPath !== stored.storageRelPath) {
      await store.storage.deleteStoredFile(oldStorageRelPath).catch(() => {})
    }

    return {
      projectId: project.id,
      fileId: txRes.fileId,
      version: txRes.version,
      updatedAt: txRes.updatedAt,
      snapshot: txRes.snapshot,
    }
  } catch (err) {
    await store.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }
}

export async function enrichProjectsForList(
  store: ContainerStore,
  projects: Project[],
  expectedAccess?: string | ProjectAccessContext,
): Promise<EnrichedProjectListItem[]> {
  if (projects.length === 0) return []
  await ensureWorkspaceVersionsSchema(store.pool)

  const projectIds = projects.map((p) => p.id)
  const projectById = new Map(projects.map((p) => [p.id, p]))

  const filesRes = await store.pool.query(
    `SELECT id, project_id, subject, area, path, filename, mime_type, bytes, sha256, version, uploaded_by, created_at, updated_at
     FROM sandbox_files
     WHERE project_id = ANY($1::text[]) AND purged_at IS NULL AND deleted_at IS NULL
     ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC`,
    [projectIds],
  )
  const versionsRes = await store.pool.query(
    `SELECT DISTINCT ON (v.project_id) v.project_id, v.version, v.path, sf.area AS file_area
     FROM project_repo_versions v
     LEFT JOIN sandbox_files sf ON sf.id = v.file_id AND sf.project_id = v.project_id
     WHERE v.project_id = ANY($1::text[])
     ORDER BY v.project_id, v.created_at DESC, v.id DESC`,
    [projectIds],
  )

  const visibleFilesByProject = new Map<string, SandboxFile[]>()
  for (const id of projectIds) visibleFilesByProject.set(id, [])

  for (const row of filesRes.rows) {
    const pid = String(row.project_id)
    const proj = projectById.get(pid)
    if (!proj) continue
    if (String(row.area) === 'working' && shouldHideWorkingArea(proj, expectedAccess)) {
      continue
    }
    visibleFilesByProject.get(pid)!.push(mapSandboxFile(row))
  }

  const latestVersionByProject = new Map<string, string>()
  for (const row of versionsRes.rows) {
    const pid = String(row.project_id)
    const proj = projectById.get(pid)
    if (!proj) continue
    const hideWorking = shouldHideWorkingArea(proj, expectedAccess)
    const isWorking =
      String(row.file_area ?? '') === 'working' ||
      String(row.path ?? '').toLowerCase().startsWith('working')
    if (hideWorking && isWorking) continue
    latestVersionByProject.set(pid, String(row.version))
  }

  return projects.map((proj) => {
    const visibleFiles = visibleFilesByProject.get(proj.id) ?? []
    const readme = findVisibleReadmeFile(visibleFiles)
    const primaryDoc = pickPrimaryDocFile(visibleFiles)
    const fileVersionFallback = visibleFiles.find((f) => Boolean(f.version))?.version ?? null

    return {
      ...proj,
      fileCount: visibleFiles.length,
      hasReadme: Boolean(readme),
      latestVersion: latestVersionByProject.get(proj.id) ?? fileVersionFallback ?? 'v0.1',
      primaryDocFileId: primaryDoc?.id ?? null,
      primaryDocFilename: primaryDoc?.filename ?? null,
    }
  })
}
