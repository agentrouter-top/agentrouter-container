// 0-Token Project Space Hygiene Service (Exact Duplicates & Superseded Version Clusters).
// Reuses `buildProjectDirectoryIndex()` (<20ms LRU cached) to produce calm, canonical-protected
// cleanup candidates backed by reversible tree-crud Trash & Archive actions.
import type { LifecycleBucket, SandboxFile } from '@agentrouter-top/container-protocol'
import type { ContainerStore } from '../../store.ts'
import { shouldHideWorkingArea, type ProjectAccessContext } from '../shared/types.ts'
import { buildProjectDirectoryIndex } from './dir-index-builder.ts'
import { isPinnedReadmeFile, normalizePathWithoutAreaPrefix } from './tree-taxonomy.ts'

export interface SpaceHygieneMember {
  fileId: string
  filename: string
  path: string
  bucket: LifecycleBucket
  bytes: number
  createdAt: string
  updatedAt: string
  inArchived: boolean
  isCanonical: boolean
  protectReason: string | null
  suggestedAction: 'keep' | 'trash' | 'archive'
  strippedTags?: string[]
}

export interface SpaceHygieneDuplicateGroup {
  id: string
  sha256Prefix: string
  bytes: number
  count: number
  redundantCount: number
  reclaimableBytes: number
  truncatedFilesCount: number
  canonicalFileId: string
  members: SpaceHygieneMember[]
}

export interface SpaceHygieneVersionCluster {
  id: string
  stem: string
  extension: string
  fileCount: number
  supersededCount: number
  reclaimableBytes: number
  truncatedFilesCount: number
  canonicalFileId: string
  members: SpaceHygieneMember[]
}

export interface SpaceHygieneFlaggedItem {
  fileId: string
  filename: string
  path: string
  bucket: LifecycleBucket
  extension: string
  bytes: number
  reasons: string[]
}

export interface SpaceHygieneResponse {
  projectId: string
  filesSignature: string
  summary: {
    totalFiles: number
    totalBytes: number
    duplicateGroupCount: number
    duplicateRedundantCount: number
    duplicateReclaimableBytes: number
    versionClusterCount: number
    supersededFileCount: number
    supersededReclaimableBytes: number
    actionableCount: number
    reclaimableBytes: number
    flaggedCount: number
    flaggedBytes: number
  }
  duplicateGroups: SpaceHygieneDuplicateGroup[]
  versionClusters: SpaceHygieneVersionCluster[]
  flaggedItems: SpaceHygieneFlaggedItem[]
}

const BUCKET_PRIORITY: Record<LifecycleBucket, number> = {
  final: 4,
  output: 3,
  input: 2,
  process: 1,
}

const COPY_NAME_RE = /(?:\(\d+\)|（\d+）|副本|\bcopy\b)/i

function isArchivedPath(relPath: string): boolean {
  const norm = normalizePathWithoutAreaPrefix(relPath).toLowerCase()
  return norm.startsWith('archived/') || norm.includes('/archived/')
}

function parseVersionScore(filename: string, tags: readonly string[] = []): number {
  const hay = [...tags, filename].join(' ')
  const m = hay.match(/v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i)
  if (!m) return 0
  const major = Number(m[1] ?? 0)
  const minor = Number(m[2] ?? 0)
  const patch = Number(m[3] ?? 0)
  return major * 1_000_000 + minor * 1_000 + patch
}

function compareDuplicateCanonical(a: SpaceHygieneMember, b: SpaceHygieneMember): number {
  if (a.inArchived !== b.inArchived) return a.inArchived ? 1 : -1
  const bDiff = (BUCKET_PRIORITY[b.bucket] ?? 0) - (BUCKET_PRIORITY[a.bucket] ?? 0)
  if (bDiff !== 0) return bDiff
  const aCopy = COPY_NAME_RE.test(a.filename) ? 1 : 0
  const bCopy = COPY_NAME_RE.test(b.filename) ? 1 : 0
  if (aCopy !== bCopy) return aCopy - bCopy
  const depthDiff = a.path.split('/').length - b.path.split('/').length
  if (depthDiff !== 0) return depthDiff
  return b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path)
}

function compareVersionCanonical(a: SpaceHygieneMember, b: SpaceHygieneMember): number {
  if (a.inArchived !== b.inArchived) return a.inArchived ? 1 : -1
  const tDiff = b.updatedAt.localeCompare(a.updatedAt)
  if (tDiff !== 0) return tDiff
  const vDiff = parseVersionScore(b.filename, b.strippedTags) - parseVersionScore(a.filename, a.strippedTags)
  if (vDiff !== 0) return vDiff
  const bDiff = (BUCKET_PRIORITY[b.bucket] ?? 0) - (BUCKET_PRIORITY[a.bucket] ?? 0)
  if (bDiff !== 0) return bDiff
  return a.path.localeCompare(b.path)
}

function toBaseMember(
  file: SandboxFile | undefined,
  fallback: {
    fileId: string
    bucket: LifecycleBucket
    path: string
    filename?: string
    bytes: number
    createdAt?: string
    updatedAt?: string
    strippedTags?: string[]
  },
): SpaceHygieneMember {
  const relPath = file?.path || fallback.path
  const filename = file?.filename || fallback.filename || relPath.split('/').pop() || fallback.fileId
  const createdAt = file?.createdAt || fallback.createdAt || fallback.updatedAt || ''
  const updatedAt = file?.updatedAt || fallback.updatedAt || createdAt
  return {
    fileId: fallback.fileId,
    filename,
    path: relPath,
    bucket: fallback.bucket,
    bytes: Number(file?.bytes ?? fallback.bytes ?? 0),
    createdAt,
    updatedAt,
    inArchived: isArchivedPath(relPath),
    isCanonical: false,
    protectReason: null,
    suggestedAction: 'keep',
    ...(fallback.strippedTags?.length ? { strippedTags: [...fallback.strippedTags] } : {}),
  }
}

export async function getProjectSpaceHygiene(
  store: ContainerStore,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<SpaceHygieneResponse> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)
  const visibleFiles = await store.listProjectFiles(project.id, expectedAccess)
  const fileById = new Map(visibleFiles.map((f) => [f.id, f]))

  const index = buildProjectDirectoryIndex({
    projectId: project.id,
    files: visibleFiles,
    hideWorking,
  })

  const actionableIds = new Set<string>()
  const duplicateRedundantIds = new Set<string>()
  const protectedCanonicalIds = new Set<string>()
  let actionableReclaimableBytes = 0

  const duplicateGroups: SpaceHygieneDuplicateGroup[] = []
  let duplicateRedundantCount = 0
  let duplicateReclaimableBytes = 0

  for (const grp of index.exactDuplicates.groups) {
    const members = grp.files
      .map((f) => toBaseMember(fileById.get(f.fileId), {
        fileId: f.fileId,
        bucket: f.bucket,
        path: f.path,
        bytes: grp.bytes,
        createdAt: f.createdAt,
      }))
      .filter((m) => !isPinnedReadmeFile({ filename: m.filename, path: m.path }))
    if (members.length < 2) continue

    members.sort(compareDuplicateCanonical)
    const canonical = members[0]!
    canonical.isCanonical = true
    canonical.protectReason = '保留正本（已自动保护）'
    canonical.suggestedAction = 'keep'
    protectedCanonicalIds.add(canonical.fileId)

    let grpReclaim = 0
    for (let i = 1; i < members.length; i += 1) {
      const m = members[i]!
      m.isCanonical = false
      m.suggestedAction = 'trash'
      duplicateRedundantIds.add(m.fileId)
      grpReclaim += m.bytes
      if (!actionableIds.has(m.fileId)) {
        actionableIds.add(m.fileId)
        actionableReclaimableBytes += m.bytes
      }
    }

    const redundantCount = members.length - 1
    duplicateRedundantCount += redundantCount
    duplicateReclaimableBytes += grpReclaim

    duplicateGroups.push({
      id: `dup_${grp.sha256Prefix}`,
      sha256Prefix: grp.sha256Prefix,
      bytes: grp.bytes,
      count: grp.count,
      redundantCount,
      reclaimableBytes: grpReclaim,
      truncatedFilesCount: grp.truncatedFilesCount,
      canonicalFileId: canonical.fileId,
      members,
    })
  }

  const versionClusters: SpaceHygieneVersionCluster[] = []
  let supersededFileCount = 0
  let supersededReclaimableBytes = 0

  for (let idx = 0; idx < index.versionClusters.clusters.length; idx += 1) {
    const cl = index.versionClusters.clusters[idx]!
    // Exclude exact-duplicate redundant copies so they are cleaned once in duplicateGroups
    // and can never outrank the canonical copy across buckets in versionClusters.
    const members = cl.files
      .map((f) => toBaseMember(fileById.get(f.fileId), {
        fileId: f.fileId,
        bucket: f.bucket,
        path: f.path,
        filename: f.filename,
        bytes: f.bytes,
        updatedAt: f.updatedAt,
        strippedTags: f.strippedTags,
      }))
      .filter((m) => !isPinnedReadmeFile({ filename: m.filename, path: m.path }) && !duplicateRedundantIds.has(m.fileId))
    if (members.length < 2) continue

    members.sort(compareVersionCanonical)
    const canonical = members[0]!
    canonical.isCanonical = true
    canonical.protectReason = '最新版本（已自动保护）'
    canonical.suggestedAction = 'keep'
    protectedCanonicalIds.add(canonical.fileId)

    let clReclaim = 0
    let supersededCount = 0
    for (let i = 1; i < members.length; i += 1) {
      const m = members[i]!
      if (protectedCanonicalIds.has(m.fileId)) {
        m.isCanonical = true
        m.protectReason = '保留正本（已自动保护）'
        m.suggestedAction = 'keep'
        continue
      }
      m.isCanonical = false
      m.suggestedAction = m.inArchived ? 'trash' : 'archive'
      supersededCount += 1
      clReclaim += m.bytes
      if (!actionableIds.has(m.fileId)) {
        actionableIds.add(m.fileId)
        actionableReclaimableBytes += m.bytes
      }
    }
    if (supersededCount === 0) continue

    supersededFileCount += supersededCount
    supersededReclaimableBytes += clReclaim

    versionClusters.push({
      id: `ver_${idx + 1}_${cl.stem.slice(0, 16)}`,
      stem: cl.stem,
      extension: cl.extension,
      fileCount: members.length,
      supersededCount,
      reclaimableBytes: clReclaim,
      truncatedFilesCount: cl.truncatedFilesCount,
      canonicalFileId: canonical.fileId,
      members,
    })
  }

  const flaggedItems: SpaceHygieneFlaggedItem[] = index.flaggedNonDocOrLarge.topItems.map((item) => {
    const full = fileById.get(item.fileId)
    return {
      fileId: item.fileId,
      filename: full?.filename || item.path.split('/').pop() || item.fileId,
      path: item.path,
      bucket: item.bucket,
      extension: item.extension,
      bytes: item.bytes,
      reasons: [...item.reasons],
    }
  })

  return {
    projectId: project.id,
    filesSignature: index.filesSignature,
    summary: {
      totalFiles: index.totalFiles,
      totalBytes: index.totalBytes,
      duplicateGroupCount: duplicateGroups.length,
      duplicateRedundantCount,
      duplicateReclaimableBytes,
      versionClusterCount: versionClusters.length,
      supersededFileCount,
      supersededReclaimableBytes,
      actionableCount: actionableIds.size,
      reclaimableBytes: actionableReclaimableBytes,
      flaggedCount: index.flaggedNonDocOrLarge.totalFlaggedCount,
      flaggedBytes: index.flaggedNonDocOrLarge.totalFlaggedBytes,
    },
    duplicateGroups,
    versionClusters,
    flaggedItems,
  }
}
