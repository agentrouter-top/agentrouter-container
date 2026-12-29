// REST API helpers for Calm 1-Click Space Hygiene Drawer (Zero-Token Duplicate & Superseded Cleanup).
import { apiFetch } from '../../modules/api/http-core.js'
import { moveProjectNodes, softDeleteProjectNodes } from '../../modules/api-tree-crud.js'

const enc = (v) => encodeURIComponent(String(v ?? ''))

export async function getProjectSpaceHygiene(projectId, opts = {}) {
  return apiFetch(
    `/api/container/v1/projects/${enc(projectId)}/space/hygiene`,
    opts?.signal ? { signal: opts.signal } : {},
  )
}

export async function trashHygieneFiles(projectId, fileIds = []) {
  const items = Array.from(new Set(fileIds.filter(Boolean))).map((fileId) => ({
    kind: 'file',
    fileId: String(fileId),
  }))
  if (items.length === 0) return { trashedCount: 0 }
  return softDeleteProjectNodes(projectId, items)
}

/**
 * Moves selected non-canonical files into `archived/` within their respective lifecycle partition
 * using existing reversible `moveProjectNodes` (`collisionStrategy: 'copy'`).
 */
export async function archiveHygieneFiles(projectId, files = []) {
  const byBucket = new Map()
  for (const f of files) {
    if (!f?.fileId || f.inArchived) continue
    const bucket = String(f.bucket || 'input')
    const arr = byBucket.get(bucket) || []
    arr.push({ kind: 'file', fileId: String(f.fileId) })
    byBucket.set(bucket, arr)
  }
  let movedFiles = 0
  const undoSnapshots = []
  for (const [targetBucket, items] of byBucket.entries()) {
    const res = await moveProjectNodes(projectId, {
      items,
      targetBucket,
      targetFolderPath: 'archived',
      collisionStrategy: 'copy',
    })
    movedFiles += Number(res?.movedFiles ?? items.length)
    if (Array.isArray(res?.undoSnapshot)) undoSnapshots.push(...res.undoSnapshot)
  }
  return { movedFiles, undoSnapshots }
}
