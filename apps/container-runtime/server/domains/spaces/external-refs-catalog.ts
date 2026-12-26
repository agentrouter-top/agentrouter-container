// Mountable External-Ref Catalog Query (same-tenant Personal Space & Sibling Projects, CONTRACT.md §1.5.I).
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { splitParentAndName, type LifecycleBucket } from './tree-crud-schemas.ts'
import {
  isHiddenProjectFile,
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from './tree-taxonomy.ts'

export interface ExternalRefCatalogResponse {
  personalSpace: {
    folders: Array<{ path: string; fileCount: number; totalBytes: number }>
    files: Array<{ id: string; filename: string; path: string; mimeType: string; bytes: number }>
  }
  projects: Array<{
    projectId: string
    title: string
    updatedAt: string
    folders: Array<{ bucket: LifecycleBucket; path: string; fileCount: number }>
    files: Array<{
      id: string
      filename: string
      path: string
      bucket: LifecycleBucket
      mimeType: string
      bytes: number
    }>
  }>
}

export async function queryExternalRefCatalog(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<ExternalRefCatalogResponse> {
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)

  const mountedRes = await ctx.pool.query(
    `SELECT source_kind, COALESCE(source_project_id, '') AS spid, target_type, source_file_id, source_folder_path
     FROM project_external_refs
     WHERE project_id = $1 AND owner_subject = $2`,
    [project.id, project.subject],
  )
  const mountedFileKeys = new Set<string>()
  const mountedFolderKeys = new Set<string>()
  for (const m of mountedRes.rows) {
    if (m.target_type === 'file' && m.source_file_id) {
      mountedFileKeys.add(`${String(m.source_kind)}::${String(m.spid)}::${String(m.source_file_id)}`)
    } else if (m.target_type === 'folder' && m.source_folder_path) {
      mountedFolderKeys.add(
        `${String(m.source_kind)}::${String(m.spid)}::${String(m.source_folder_path).toLowerCase()}`,
      )
    }
  }

  // 1. Personal Space (same owner_subject)
  const psRes = await ctx.pool.query(
    `SELECT id, filename, path, mime_type, size_bytes
     FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1
     ORDER BY path ASC, created_at ASC`,
    [project.subject],
  )
  const psFolderAgg = new Map<string, { path: string; fileCount: number; totalBytes: number }>()
  const psFiles: ExternalRefCatalogResponse['personalSpace']['files'] = []

  for (const r of psRes.rows) {
    const id = String(r.id)
    const p = String(r.path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const bytes = Number(r.size_bytes ?? 0)
    if (!mountedFileKeys.has(`personal_space::::${id}`)) {
      psFiles.push({
        id,
        filename: String(r.filename),
        path: p,
        mimeType: String(r.mime_type),
        bytes,
      })
    }
    const { parentDir } = splitParentAndName(p)
    if (parentDir) {
      const segs = parentDir.split('/').filter(Boolean)
      let accum = ''
      for (const seg of segs) {
        accum = accum ? `${accum}/${seg}` : seg
        const key = accum.toLowerCase()
        const cur = psFolderAgg.get(key) ?? { path: accum, fileCount: 0, totalBytes: 0 }
        cur.fileCount += 1
        cur.totalBytes += bytes
        psFolderAgg.set(key, cur)
      }
    }
  }
  const psFolders = [...psFolderAgg.values()].filter(
    (f) => !mountedFolderKeys.has(`personal_space::::${f.path.toLowerCase()}`),
  )

  // 2. Sibling projects owned by the SAME subject (excluding current projectId)
  const sibProjRes = await ctx.pool.query(
    `SELECT * FROM projects
     WHERE subject = $1 AND id <> $2 AND purged_at IS NULL AND archived_at IS NULL AND status <> 'cancelled'
     ORDER BY updated_at DESC
     LIMIT 50`,
    [project.subject, project.id],
  )
  const catalogProjects: ExternalRefCatalogResponse['projects'] = []

  for (const pRow of sibProjRes.rows) {
    const sib = ctx.mapProjectRow(pRow)
    const hideSibWorking = shouldHideWorkingArea(sib, expectedAccess)

    const sFilesRes = await ctx.pool.query(
      hideSibWorking
        ? `SELECT id, area, path, filename, mime_type, bytes, lifecycle_bucket
           FROM sandbox_files
           WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL AND area <> 'working'
           ORDER BY path ASC`
        : `SELECT id, area, path, filename, mime_type, bytes, lifecycle_bucket
           FROM sandbox_files
           WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
           ORDER BY path ASC`,
      [sib.id],
    )
    const sFoldersRes = await ctx.pool.query(
      hideSibWorking
        ? `SELECT lifecycle_bucket, path FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL AND area <> 'working'
           ORDER BY path ASC`
        : `SELECT lifecycle_bucket, path FROM project_folders
           WHERE project_id = $1 AND deleted_at IS NULL AND purged_at IS NULL
           ORDER BY path ASC`,
      [sib.id],
    )

    const folderAgg = new Map<string, { bucket: LifecycleBucket; path: string; fileCount: number }>()
    for (const fl of sFoldersRes.rows) {
      const b = String(fl.lifecycle_bucket) as LifecycleBucket
      const fp = String(fl.path)
      folderAgg.set(`${b}::${fp.toLowerCase()}`, { bucket: b, path: fp, fileCount: 0 })
    }

    const filesOut: ExternalRefCatalogResponse['projects'][number]['files'] = []
    for (const fRow of sFilesRes.rows) {
      if (
        isHiddenProjectFile({
          filename: String(fRow.filename),
          path: String(fRow.path),
          mimeType: String(fRow.mime_type),
        }) ||
        isPinnedReadmeFile({ filename: String(fRow.filename), path: String(fRow.path) })
      ) {
        continue
      }
      const bucket = resolveEffectiveBucket({
        area: String(fRow.area),
        path: String(fRow.path),
        filename: String(fRow.filename),
        mimeType: String(fRow.mime_type),
        lifecycleBucket: fRow.lifecycle_bucket ? String(fRow.lifecycle_bucket) : null,
      })
      if (!bucket) continue
      const normP = normalizePathWithoutAreaPrefix(String(fRow.path))
      const fid = String(fRow.id)
      if (!mountedFileKeys.has(`project::${sib.id}::${fid}`)) {
        filesOut.push({
          id: fid,
          filename: String(fRow.filename),
          path: normP,
          bucket,
          mimeType: String(fRow.mime_type),
          bytes: Number(fRow.bytes ?? 0),
        })
      }
      const { parentDir } = splitParentAndName(normP)
      if (parentDir) {
        const segs = parentDir.split('/').filter(Boolean)
        let accum = ''
        for (const seg of segs) {
          accum = accum ? `${accum}/${seg}` : seg
          const key = `${bucket}::${accum.toLowerCase()}`
          const cur = folderAgg.get(key) ?? { bucket, path: accum, fileCount: 0 }
          cur.fileCount += 1
          folderAgg.set(key, cur)
        }
      }
    }

    const foldersOut = [...folderAgg.values()].filter(
      (f) => !mountedFolderKeys.has(`project::${sib.id}::${f.path.toLowerCase()}`),
    )

    if (filesOut.length > 0 || foldersOut.length > 0) {
      catalogProjects.push({
        projectId: sib.id,
        title: sib.title,
        updatedAt: sib.updatedAt,
        folders: foldersOut,
        files: filesOut,
      })
    }
  }

  return {
    personalSpace: { folders: psFolders, files: psFiles },
    projects: catalogProjects,
  }
}
