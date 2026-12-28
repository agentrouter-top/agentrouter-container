import type {
  BridgeExternalRefFileDescriptor,
  DirectoryIndex,
  Project,
  SandboxArea,
  SandboxFileDescriptor,
  SharedSpacesSnapshot,
  VaultItem,
  VaultProfile,
  WorkspaceTreeFileItem,
  WorkspaceTreeResponse,
  WorkspaceTreeRootNode,
} from '@agentrouter-top/container-protocol'
import { mapVaultItem, mapVaultProfile, toIso } from '../../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../../shared/types.ts'
import { buildProjectDirectoryIndex } from '../dir-index-builder.ts'
import { listProjectFiles } from './working-draft-ops.ts'

export interface BuildUnifiedWorkspaceTreeInput {
  projects: Project[]
  sharedSpaces: SharedSpacesSnapshot
  expectedAccess: string | ProjectAccessContext
  includeArchived?: boolean
}

function isHiddenInternalSpaceFile(filename: string, relPath: string, mimeType: string): boolean {
  const cleanName = String(filename || '').trim()
  const cleanPath = String(relPath || '').replace(/\\/g, '/').trim()
  const mime = String(mimeType || '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  if (cleanName.startsWith('.ar-') || cleanPath.startsWith('.ar-') || cleanPath.includes('/.ar-')) {
    return true
  }
  if (cleanPath.startsWith('working/specialists/') || cleanPath.startsWith('specialists/')) {
    return true
  }
  return false
}

export async function getSandboxManifest(
  ctx: StoreDomainContext,
  projectId: string,
): Promise<{
  project: Project
  files: SandboxFileDescriptor[]
  vault: { profile: VaultProfile; items: VaultItem[] } | null
  externalRefs?: BridgeExternalRefFileDescriptor[]
  directoryIndex?: DirectoryIndex
}> {
  const project = await ctx.getProjectOrThrow(projectId)
  const projectFiles = await listProjectFiles(ctx, projectId)
  const files = projectFiles.map((meta) => ({
    ...meta,
    downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
  }))
  const externalRefs = (await ctx.listBridgeExternalRefDescriptors?.(project.id)) ?? []
  const directoryIndex = buildProjectDirectoryIndex({
    projectId: project.id,
    files: projectFiles,
    hideWorking: false,
  })

  let vault: { profile: VaultProfile; items: VaultItem[] } | null = null
  if (project.mountedVaultProfileId) {
    const profRes = await ctx.pool.query(
      `SELECT * FROM vault_profiles WHERE id = $1 AND subject = $2`,
      [project.mountedVaultProfileId, project.subject],
    )
    if (profRes.rows[0]) {
      const profile = mapVaultProfile(profRes.rows[0])
      const itemsRes = await ctx.pool.query(
        `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
        [profile.id],
      )
      vault = { profile, items: itemsRes.rows.map(mapVaultItem) }
    }
  }

  return { project, files, vault, externalRefs, directoryIndex }
}

export async function buildUnifiedWorkspaceTree(
  ctx: StoreDomainContext,
  input: BuildUnifiedWorkspaceTreeInput,
): Promise<WorkspaceTreeResponse> {
  const includeArchived = Boolean(input.includeArchived)
  const eligibleProjects = input.projects.filter((p) => {
    if (!p) return false
    if (!includeArchived && p.archivedAt) return false
    return true
  })

  const projectIds = eligibleProjects.map((p) => p.id)
  const filesByProject = new Map<string, WorkspaceTreeFileItem[]>()
  for (const pid of projectIds) {
    filesByProject.set(pid, [])
  }

  if (projectIds.length > 0) {
    const projectById = new Map(eligibleProjects.map((p) => [p.id, p]))
    const { rows } = await ctx.pool.query(
      `SELECT * FROM sandbox_files
       WHERE project_id = ANY($1::text[]) AND purged_at IS NULL AND deleted_at IS NULL
       ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, path ASC`,
      [projectIds],
    )
    for (const row of rows) {
      const pid = String(row.project_id)
      const proj = projectById.get(pid)
      if (!proj) continue
      if (String(row.area) === 'working' && shouldHideWorkingArea(proj, input.expectedAccess)) {
        continue
      }
      const filename = String(row.filename)
      const relPath = String(row.path)
      const mimeType = String(row.mime_type)
      if (isHiddenInternalSpaceFile(filename, relPath, mimeType)) {
        continue
      }
      const id = String(row.id)
      const list = filesByProject.get(pid)
      if (!list) continue
      list.push({
        id,
        projectId: pid,
        spaceScope: 'project',
        area: row.area as SandboxArea,
        path: relPath,
        ...(row.original_relative_path
          ? { originalRelativePath: String(row.original_relative_path) }
          : {}),
        filename,
        mimeType,
        bytes: Number(row.bytes ?? 0),
        sha256: String(row.sha256),
        ...(row.version ? { version: String(row.version) } : {}),
        uploadedBy: String(row.uploaded_by),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at ?? row.created_at),
        downloadUrl: `/api/container/v1/projects/${encodeURIComponent(pid)}/files/${encodeURIComponent(id)}/download`,
      })
    }
  }

  const roots: WorkspaceTreeRootNode[] = []
  let totalFiles = 0
  let totalBytes = 0

  for (const proj of eligibleProjects) {
    const projFiles = filesByProject.get(proj.id) ?? []
    const projBytes = projFiles.reduce((sum, f) => sum + f.bytes, 0)
    totalFiles += projFiles.length
    totalBytes += projBytes
    roots.push({
      id: proj.id,
      kind: 'project',
      name: proj.title,
      projectId: proj.id,
      status: proj.status,
      archivedAt: proj.archivedAt ?? null,
      fileCount: projFiles.length,
      totalBytes: projBytes,
      updatedAt: proj.updatedAt,
      files: projFiles,
    })
  }

  const sharedItems: WorkspaceTreeFileItem[] = []
  const customerShared = Array.isArray(input.sharedSpaces?.customerFiles)
    ? input.sharedSpaces.customerFiles
    : []
  const studioShared = Array.isArray(input.sharedSpaces?.studioFiles)
    ? input.sharedSpaces.studioFiles
    : []

  for (const sf of customerShared) {
    if (isHiddenInternalSpaceFile(sf.filename, sf.path, sf.mimeType)) continue
    sharedItems.push({
      id: sf.id,
      projectId: null,
      spaceScope: 'shared_customer',
      area: 'shared_customer',
      path: sf.path,
      filename: sf.filename,
      mimeType: sf.mimeType,
      bytes: Number(sf.sizeBytes ?? 0),
      sha256: sf.sha256,
      uploadedBy: sf.uploadedBy,
      createdAt: sf.createdAt,
      updatedAt: sf.updatedAt,
      downloadUrl: `/api/container/v1/spaces/shared/files/${encodeURIComponent(sf.id)}/content`,
    })
  }
  for (const sf of studioShared) {
    if (isHiddenInternalSpaceFile(sf.filename, sf.path, sf.mimeType)) continue
    sharedItems.push({
      id: sf.id,
      projectId: null,
      spaceScope: 'shared_studio',
      area: 'shared_studio',
      path: sf.path,
      filename: sf.filename,
      mimeType: sf.mimeType,
      bytes: Number(sf.sizeBytes ?? 0),
      sha256: sf.sha256,
      uploadedBy: sf.uploadedBy,
      createdAt: sf.createdAt,
      updatedAt: sf.updatedAt,
      downloadUrl: `/api/container/v1/spaces/shared/files/${encodeURIComponent(sf.id)}/content`,
    })
  }

  if (sharedItems.length > 0) {
    const sharedBytes = sharedItems.reduce((sum, f) => sum + f.bytes, 0)
    totalFiles += sharedItems.length
    totalBytes += sharedBytes
    const latestSharedUpdated =
      sharedItems
        .map((f) => f.updatedAt ?? f.createdAt)
        .sort()
        .pop() ?? new Date().toISOString()

    roots.push({
      id: '__shared_common__',
      kind: 'shared',
      name: '通用资料与模板',
      slug: '_通用资料',
      projectId: null,
      fileCount: sharedItems.length,
      totalBytes: sharedBytes,
      updatedAt: latestSharedUpdated,
      files: sharedItems,
    })
  }

  return {
    rootName: ctx.container.branding?.title || '文件空间',
    totalProjects: eligibleProjects.length,
    totalFiles,
    totalBytes,
    roots,
  }
}
