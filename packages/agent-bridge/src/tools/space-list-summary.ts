// Space catalog entry types, extension/folder helpers, and bounded <3 KB summary aggregation
// for `container_space_list(summaryOnly=true)`.
import path from 'node:path'
import {
  DIR_INDEX_LIMITS,
  buildCompactDirectoryIndexSummary,
  escapeUntrustedIndexLabel,
  type DirectoryIndex,
} from '@agentrouter-top/container-protocol'

const MAX_SUMMARY_EXTENSIONS = 10
const MAX_SUMMARY_FOLDERS = 10
const MAX_SUMMARY_LARGEST_FILES = 10

export type ProjectSpaceEntry = {
  fileId: string
  scope: 'project'
  area: string
  folder: string
  path: string
  originalRelativePath?: string | null
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  version: string | null
  uploadedBy: string
  updatedAt: string
}

type SharedSpaceEntryBase = {
  fileId: string
  folder: string
  path: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  description: string | null
  updatedAt: string
}

export type SharedCustomerSpaceEntry = SharedSpaceEntryBase & { scope: 'shared_customer' }
export type SharedStudioSpaceEntry = SharedSpaceEntryBase & { scope: 'shared_studio' }

export type ExternalRefSpaceEntry = {
  fileId: string
  refId: string
  scope: 'external_ref'
  readOnly: true
  sourceKind: 'personal_space' | 'project'
  sourceProjectId: string | null
  mountName: string
  mountRelPath: string
  folder: string
  path: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  downloadPath: string
}

export type AnySpaceEntry =
  | ProjectSpaceEntry
  | SharedCustomerSpaceEntry
  | SharedStudioSpaceEntry
  | ExternalRefSpaceEntry

export function bytesToMb(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2))
}

export function normalizeExtensionFilter(extensions?: readonly string[]): string[] {
  if (!extensions || extensions.length === 0) return []
  const normalized = new Set<string>()
  for (const raw of extensions) {
    const cleaned = raw.trim().replace(/^\.+/, '').toLowerCase()
    if (cleaned) {
      normalized.add(`.${cleaned}`)
    }
  }
  return [...normalized]
}

export function filenameMatchesExtensions(
  filename: string,
  normalizedExts: readonly string[],
): boolean {
  if (normalizedExts.length === 0) return true
  const lower = filename.toLowerCase()
  return normalizedExts.some((ext) => lower.length > ext.length && lower.endsWith(ext))
}

function extractExtensionBucket(filename: string): string {
  const ext = path.posix.extname(filename).toLowerCase()
  return ext || '(no-ext)'
}

function extractFolderPrefix(folder: string): string {
  const segments = folder.replace(/\\/g, '/').split('/').filter(Boolean)
  if (segments.length === 0) return '(root)'
  return segments.slice(0, 2).join('/')
}

export interface BuildSpaceListSummaryInput {
  projectId: string
  allMatched: readonly AnySpaceEntry[]
  hasExternalRefs: boolean
  isUnfilteredProjectSummary: boolean
  includeDirectoryIndexDetail: boolean
  rawDirectoryIndex: DirectoryIndex | null
}

export function buildSpaceListSummary(input: BuildSpaceListSummaryInput): Record<string, unknown> {
  const {
    projectId,
    allMatched,
    hasExternalRefs,
    isUnfilteredProjectSummary,
    includeDirectoryIndexDetail,
    rawDirectoryIndex,
  } = input

  let totalBytes = 0
  const areaAgg: Record<string, { count: number; bytes: number }> = {
    inputs: { count: 0, bytes: 0 },
    working: { count: 0, bytes: 0 },
    deliverables: { count: 0, bytes: 0 },
    shared_customer: { count: 0, bytes: 0 },
    shared_studio: { count: 0, bytes: 0 },
    ...(hasExternalRefs ? { external_ref: { count: 0, bytes: 0 } } : {}),
  }
  const extAgg = new Map<string, { count: number; bytes: number }>()
  const folderAgg = new Map<string, { count: number; bytes: number }>()

  for (const item of allMatched) {
    totalBytes += item.bytes
    const areaKey = item.scope === 'project' ? item.area : item.scope
    const areaBucket = areaAgg[areaKey] ?? (areaAgg[areaKey] = { count: 0, bytes: 0 })
    areaBucket.count += 1
    areaBucket.bytes += item.bytes

    const extKey = extractExtensionBucket(item.filename)
    const extBucket = extAgg.get(extKey) ?? { count: 0, bytes: 0 }
    extBucket.count += 1
    extBucket.bytes += item.bytes
    extAgg.set(extKey, extBucket)

    const folderKey = extractFolderPrefix(item.folder)
    const folderBucket = folderAgg.get(folderKey) ?? { count: 0, bytes: 0 }
    folderBucket.count += 1
    folderBucket.bytes += item.bytes
    folderAgg.set(folderKey, folderBucket)
  }

  const byArea: Record<string, { count: number; bytes: number; mb: number }> = {}
  for (const [k, v] of Object.entries(areaAgg)) {
    byArea[k] = { count: v.count, bytes: v.bytes, mb: bytesToMb(v.bytes) }
  }

  const byExtension = [...extAgg.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))
    .slice(0, MAX_SUMMARY_EXTENSIONS)
    .map(([extension, v]) => ({
      extension,
      count: v.count,
      mb: bytesToMb(v.bytes),
    }))

  const byFolder = [...folderAgg.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))
    .slice(0, MAX_SUMMARY_FOLDERS)
    .map(([folder, v]) => ({
      folder,
      count: v.count,
      mb: bytesToMb(v.bytes),
    }))

  const largestFiles = [...allMatched]
    .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
    .slice(0, MAX_SUMMARY_LARGEST_FILES)
    .map((item) => ({
      fileId: item.fileId,
      scope: item.scope,
      ...(item.scope === 'project' ? { area: item.area } : {}),
      ...(item.scope === 'external_ref' ? { readOnly: true as const, refId: item.refId } : {}),
      path: item.path,
      bytes: item.bytes,
      mb: bytesToMb(item.bytes),
    }))

  const baseSummary: Record<string, unknown> = {
    projectId,
    summaryOnly: true,
    totalFiles: allMatched.length,
    totalBytes,
    totalMb: bytesToMb(totalBytes),
    byArea,
    byExtension,
    byFolder,
    largestFiles,
  }

  if (isUnfilteredProjectSummary && rawDirectoryIndex) {
    if (includeDirectoryIndexDetail) {
      return {
        ...baseSummary,
        directoryIndex: rawDirectoryIndex,
      }
    }

    const MAX_SUMMARY_BYTES = DIR_INDEX_LIMITS.SUMMARY_ONLY_MAX_BYTES
    for (const topCap of [3, 1, 0]) {
      const candidate = {
        ...baseSummary,
        directoryIndex: buildCompactDirectoryIndexSummary(rawDirectoryIndex, topCap),
      }
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') < MAX_SUMMARY_BYTES) {
        return candidate
      }
    }

    // Extreme CJK long-path / dot-in-title stress fallback: trim verbose extension, folder & path
    // labels while preserving exact numeric counts + `directoryIndex` strictly < 3 KB UTF-8.
    const trimmedExtensions = byExtension.map((e) => ({
      ...e,
      extension: escapeUntrustedIndexLabel(e.extension, 16),
    }))
    const trimmedFolders = byFolder.map((f) => ({
      ...f,
      folder: escapeUntrustedIndexLabel(f.folder, 24),
    }))
    const trimmedLargest = largestFiles.map((item) => ({
      ...item,
      path: escapeUntrustedIndexLabel(item.path, 28),
    }))
    const compactDirIndex = buildCompactDirectoryIndexSummary(rawDirectoryIndex, 0)
    for (const [extCap, listCap] of [
      [10, 10],
      [10, 6],
      [6, 3],
      [3, 1],
      [3, 0],
      [0, 0],
    ] as const) {
      const compactCandidate = {
        ...baseSummary,
        byExtension: trimmedExtensions.slice(0, extCap),
        byFolder: trimmedFolders.slice(0, listCap),
        largestFiles: trimmedLargest.slice(0, listCap),
        directoryIndex: compactDirIndex,
      }
      if (Buffer.byteLength(JSON.stringify(compactCandidate), 'utf8') < MAX_SUMMARY_BYTES) {
        return compactCandidate
      }
    }
  }

  return baseSummary
}
