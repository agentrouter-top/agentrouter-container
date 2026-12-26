// Pure O(N) Deterministic Directory Index Assembler (Zero DB/IO/Node Dependencies).
// Strictly acyclic layer on top of `./directory-index.ts`, re-exported via `./bridge.ts`.
import type { LifecycleBucket, SandboxArea } from './domain.ts'
import {
  DIR_INDEX_LIMITS,
  DIR_INDEX_SCHEMA_VERSION,
  classifyFileCategory,
  evaluateSkipFlagReasons,
  normalizeVersionStem,
  type DirectoryFileCategory,
  type DirectoryIndex,
  type SkipFlagReason,
} from './directory-index.ts'

export interface IndexableProjectFile {
  id: string
  area: SandboxArea
  path: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  lifecycleBucket?: LifecycleBucket | null
  createdAt: string
  updatedAt?: string
}

export type BucketClassifierFn = (
  file: IndexableProjectFile,
) => LifecycleBucket | 'pinned_readme' | 'hidden'

const OS_JUNK_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const GENERIC_DUMP_FOLDER_RE =
  /^(?:未分类|未整理|临时|附件|新建文件夹|uploads?|inbox|misc|files?|temp|tmp|dump)$/i
const LEGACY_WRAPPER_SEGMENTS = new Set([
  '项目原件',
  '交付成稿',
  '输入材料',
  '过程性材料',
  '输出材料',
  '最终材料',
])

const README_AREA_RANK: Record<SandboxArea, number> = {
  deliverables: 0,
  working: 1,
  inputs: 2,
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizePosixNoArea(rawPath: string): string {
  const s = String(rawPath ?? '')
  if (!s) return ''
  let out = s.includes('\\') ? s.replace(/\\/g, '/') : s
  if (out.charCodeAt(0) === 47) out = out.replace(/^\/+/, '')
  const c0 = out.charCodeAt(0)
  // Fast check before regex: 'i'/'I' (105/73), 'w'/'W' (119/87), 'd'/'D' (100/68)
  if (c0 === 105 || c0 === 73 || c0 === 119 || c0 === 87 || c0 === 100 || c0 === 68) {
    out = out.replace(/^(?:inputs|working|deliverables)\//i, '')
  }
  if (out.length > 0 && out.charCodeAt(out.length - 1) === 47) {
    out = out.replace(/\/+$/, '')
  }
  return out
}

function isHex64Lower(s: string): boolean {
  if (s.length !== 64) return false
  for (let i = 0; i < 64; i += 1) {
    const c = s.charCodeAt(i)
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false
  }
  return true
}

function isOsJunkFile(cleanPath: string, filename: string): boolean {
  const fn = String(filename ?? '')
  const c0 = fn.charCodeAt(0)
  // Fast check: .DS_Store (46), ~$ (126), Thumbs.db (84/116), desktop.ini (100/68), or leading whitespace
  if (c0 === 46 || c0 === 126 || c0 === 84 || c0 === 116 || c0 === 100 || c0 === 68 || c0 <= 32) {
    const lowerBase = fn.trim().toLowerCase()
    if (OS_JUNK_BASENAMES.has(lowerBase) || lowerBase.startsWith('~$')) return true
  }
  if (cleanPath.includes('__')) {
    const lowerPath = cleanPath.toLowerCase()
    if (lowerPath.startsWith('__macosx/') || lowerPath.includes('/__macosx/')) return true
  }
  return false
}

function isInternalOrVoiceFile(file: IndexableProjectFile, cleanPath: string): boolean {
  const name = String(file.filename ?? '')
  if (name.startsWith('.ar-') || name.startsWith('.AR-') || (name.charCodeAt(0) <= 32 && name.trim().toLowerCase().startsWith('.ar-'))) {
    return true
  }
  const rawPath = String(file.path ?? '')
  if (rawPath.includes('.ar-') && rawPath.replace(/\\/g, '/').split('/').some((seg) => seg.startsWith('.ar-'))) {
    return true
  }
  if (file.area === 'working') {
    const lowerPath = cleanPath.toLowerCase()
    if (
      lowerPath.startsWith('specialists/') ||
      lowerPath.includes('/specialists/') ||
      lowerPath.startsWith('voice/') ||
      lowerPath.includes('/voice/')
    ) {
      return true
    }
  }
  const mime = file.mimeType
  if (mime) {
    const m0 = mime.charCodeAt(0)
    if ((m0 === 97 || m0 === 65 || m0 <= 32) && mime.trim().toLowerCase().startsWith('audio/')) {
      const lowerPath = cleanPath.toLowerCase()
      if (lowerPath.startsWith('voice/') || lowerPath.includes('/voice/')) return true
    }
  }
  return false
}

function extractFolderPrefixFromClean(clean: string): string {
  const s1 = clean.indexOf('/')
  if (s1 === -1) return '(root)'
  const seg0 = clean.slice(0, s1)
  let start = 0
  if (seg0.charCodeAt(0) >= 0x4e00 && LEGACY_WRAPPER_SEGMENTS.has(seg0)) {
    start = s1 + 1
    while (start < clean.length && clean.charCodeAt(start) === 47) start += 1
  }
  const next1 = clean.indexOf('/', start)
  if (next1 === -1) return '(root)'
  const d1 = clean.slice(start, next1)
  let p2 = next1 + 1
  while (p2 < clean.length && clean.charCodeAt(p2) === 47) p2 += 1
  const next2 = clean.indexOf('/', p2)
  if (next2 === -1) return d1 || '(root)'
  const d2 = clean.slice(p2, next2)
  return d2 ? `${d1}/${d2}` : d1 || '(root)'
}

export function extractNormalizedFolderPrefix(rawPath: string): string {
  return extractFolderPrefixFromClean(normalizePosixNoArea(rawPath))
}

/** Produces the canonical ASCII-sorted tuple payload used to compute `filesSignature`. */
export function buildDirectoryIndexSignaturePayload(
  files: readonly IndexableProjectFile[],
): string {
  const n = files.length
  const tuples = new Array<string>(n)
  let isSorted = true
  let prevId = ''
  for (let i = 0; i < n; i += 1) {
    const f = files[i]!
    if (i > 0 && f.id < prevId) isSorted = false
    prevId = f.id
    tuples[i] = `${f.id}\x1f${f.area}\x1f${f.lifecycleBucket ?? ''}\x1f${f.path}\x1f${f.bytes}\x1f${f.sha256}\x1f${f.updatedAt ?? f.createdAt}`
  }
  if (!isSorted) tuples.sort()
  return `dir-index:v${DIR_INDEX_SCHEMA_VERSION}\0${tuples.join('\n')}`
}

interface IndexedEntry {
  file: IndexableProjectFile
  bucket: LifecycleBucket
  folder: string
  extension: string
  category: DirectoryFileCategory
  bytes: number
  sha256Lower: string
  updatedAt: string
  strippedTags: string[]
}

/**
 * Pure O(N) deterministic `DirectoryIndex` assembler.
 * Callers supply `filesSignature` (24-hex SHA-256 prefix) and PR #91 `classifyBucket`.
 */
export function assembleDirectoryIndex(input: {
  files: readonly IndexableProjectFile[]
  filesSignature: string
  classifyBucket: BucketClassifierFn
  sharedCounts?: DirectoryIndex['sharedCounts']
}): DirectoryIndex {
  const { files, filesSignature, classifyBucket, sharedCounts } = input
  // Bind cross-module imports into local constants before the O(N) loop (eliminates ESM/Vitest live-binding indirection)
  const normStem = normalizeVersionStem
  const classCat = classifyFileCategory
  const evalSkip = evaluateSkipFlagReasons
  const limits = DIR_INDEX_LIMITS
  const excludedCounts = { readme: 0, internalOrVoice: 0, osJunk: 0 }
  let pinnedReadme: DirectoryIndex['pinnedReadme'] = null
  let pinnedReadmeRank = 99

  const byBucket: DirectoryIndex['byBucket'] = {
    input: { fileCount: 0, totalBytes: 0 },
    process: { fileCount: 0, totalBytes: 0 },
    output: { fileCount: 0, totalBytes: 0 },
    final: { fileCount: 0, totalBytes: 0 },
  }
  const byCategory: DirectoryIndex['byCategory'] = {
    document: { fileCount: 0, totalBytes: 0 },
    spreadsheet: { fileCount: 0, totalBytes: 0 },
    presentation: { fileCount: 0, totalBytes: 0 },
    archive: { fileCount: 0, totalBytes: 0 },
    installer_binary: { fileCount: 0, totalBytes: 0 },
    media: { fileCount: 0, totalBytes: 0 },
    structured_data_code: { fileCount: 0, totalBytes: 0 },
    other: { fileCount: 0, totalBytes: 0 },
  }

  const folderMap = new Map<
    string,
    {
      bucket: LifecycleBucket
      folder: string
      fileCount: number
      totalBytes: number
      extCounts: Map<string, number>
    }
  >()
  const extMap = new Map<
    string,
    { extension: string; category: DirectoryFileCategory; fileCount: number; totalBytes: number }
  >()
  const dupMap = new Map<string, IndexedEntry | IndexedEntry[]>()
  const multiDupLists: Array<{ sha: string; members: IndexedEntry[] }> = []
  const versionMap = new Map<
    string,
    IndexedEntry | { stem: string; extension: string; members: IndexedEntry[] }
  >()
  const multiVersionGroups: Array<{ stem: string; extension: string; members: IndexedEntry[] }> = []
  const flaggedCandidates: Array<{ entry: IndexedEntry; reasons: SkipFlagReason[] }> = []
  const topLargest: IndexedEntry[] = []
  const maxLargest = limits.MAX_LARGEST_FILES
  const compareLargest = (a: IndexedEntry, b: IndexedEntry): number =>
    b.bytes - a.bytes || compareAscii(a.file.path, b.file.path) || compareAscii(a.file.id, b.file.id)

  const countsByReason: DirectoryIndex['flaggedNonDocOrLarge']['countsByReason'] = {
    archive: 0,
    installer_or_executable: 0,
    oversized_binary: 0,
    large_media: 0,
  }

  let totalFiles = 0
  let totalBytes = 0
  let rootFlatInputCount = 0
  let totalFlaggedCount = 0
  let totalFlaggedBytes = 0
  let earliestCreatedAt: string | null = null
  let latestUpdatedAt: string | null = null

  for (const file of files) {
    const cleanPath = normalizePosixNoArea(file.path)
    if (isOsJunkFile(cleanPath, file.filename)) {
      excludedCounts.osJunk += 1
      continue
    }
    if (isInternalOrVoiceFile(file, cleanPath)) {
      excludedCounts.internalOrVoice += 1
      continue
    }

    const classified = classifyBucket(file)
    if (classified === 'hidden') {
      excludedCounts.internalOrVoice += 1
      continue
    }
    if (classified === 'pinned_readme') {
      excludedCounts.readme += 1
      const rank = README_AREA_RANK[file.area] ?? 9
      const updatedAt = file.updatedAt ?? file.createdAt
      if (
        !pinnedReadme ||
        rank < pinnedReadmeRank ||
        (rank === pinnedReadmeRank &&
          (updatedAt > pinnedReadme.updatedAt ||
            (updatedAt === pinnedReadme.updatedAt && compareAscii(file.id, pinnedReadme.fileId) < 0)))
      ) {
        pinnedReadmeRank = rank
        pinnedReadme = {
          fileId: file.id,
          area: file.area,
          path: file.path,
          bytes: Math.max(0, Number(file.bytes || 0)),
          updatedAt,
        }
      }
      continue
    }

    const bucket: LifecycleBucket = classified
    const bytes = Math.max(0, Number(file.bytes || 0))
    const updatedAt = file.updatedAt ?? file.createdAt
    const folder = extractFolderPrefixFromClean(cleanPath)
    const stemInfo = normStem(file.filename)
    const extension = stemInfo.extension
    const category = classCat(extension)
    const rawSha = String(file.sha256 ?? '')
    const isValidSha = isHex64Lower(rawSha)
    const sha256Lower = isValidSha ? rawSha : rawSha.toLowerCase()
    const validShaLower = isValidSha || isHex64Lower(sha256Lower)

    totalFiles += 1
    totalBytes += bytes
    byBucket[bucket].fileCount += 1
    byBucket[bucket].totalBytes += bytes
    byCategory[category].fileCount += 1
    byCategory[category].totalBytes += bytes

    if (earliestCreatedAt === null || file.createdAt < earliestCreatedAt) {
      earliestCreatedAt = file.createdAt
    }
    if (latestUpdatedAt === null || updatedAt > latestUpdatedAt) {
      latestUpdatedAt = updatedAt
    }

    if (bucket === 'input') {
      const firstSeg = folder === '(root)' ? '' : folder.split('/')[0] ?? ''
      if (folder === '(root)' || GENERIC_DUMP_FOLDER_RE.test(firstSeg)) {
        rootFlatInputCount += 1
      }
    }

    const folderKey = `${bucket}\0${folder}`
    let fAgg = folderMap.get(folderKey)
    if (!fAgg) {
      fAgg = { bucket, folder, fileCount: 0, totalBytes: 0, extCounts: new Map() }
      folderMap.set(folderKey, fAgg)
    }
    fAgg.fileCount += 1
    fAgg.totalBytes += bytes
    fAgg.extCounts.set(extension, (fAgg.extCounts.get(extension) ?? 0) + 1)

    let eAgg = extMap.get(extension)
    if (!eAgg) {
      eAgg = { extension, category, fileCount: 0, totalBytes: 0 }
      extMap.set(extension, eAgg)
    }
    eAgg.fileCount += 1
    eAgg.totalBytes += bytes

    const entry: IndexedEntry = {
      file,
      bucket,
      folder,
      extension,
      category,
      bytes,
      sha256Lower,
      updatedAt,
      strippedTags: stemInfo.strippedTags,
    }
    if (topLargest.length < maxLargest) {
      topLargest.push(entry)
      if (topLargest.length === maxLargest) topLargest.sort(compareLargest)
    } else if (compareLargest(entry, topLargest[maxLargest - 1]!) < 0) {
      topLargest[maxLargest - 1] = entry
      topLargest.sort(compareLargest)
    }

    if (bytes > 0 && validShaLower) {
      const existing = dupMap.get(sha256Lower)
      if (existing === undefined) {
        dupMap.set(sha256Lower, entry)
      } else if (Array.isArray(existing)) {
        existing.push(entry)
      } else {
        const list = [existing, entry]
        dupMap.set(sha256Lower, list)
        multiDupLists.push({ sha: sha256Lower, members: list })
      }
    }

    if (stemInfo.stem) {
      const vKey = `${stemInfo.stem}\0${extension}`
      const existing = versionMap.get(vKey)
      if (existing === undefined) {
        versionMap.set(vKey, entry)
      } else if ('members' in existing) {
        existing.members.push(entry)
      } else {
        const group = { stem: stemInfo.stem, extension, members: [existing, entry] }
        versionMap.set(vKey, group)
        multiVersionGroups.push(group)
      }
    }

    if (
      bytes >= 5 * 1024 * 1024 ||
      category === 'archive' ||
      category === 'installer_binary' ||
      category === 'media'
    ) {
      const skipReasons = evalSkip(extension, category, bytes)
      if (skipReasons.length > 0) {
        totalFlaggedCount += 1
        totalFlaggedBytes += bytes
        for (const r of skipReasons) countsByReason[r] += 1
        flaggedCandidates.push({ entry, reasons: skipReasons })
      }
    }
  }

  const topFolders = [...folderMap.values()]
    .sort(
      (a, b) =>
        b.fileCount - a.fileCount ||
        b.totalBytes - a.totalBytes ||
        compareAscii(a.folder, b.folder) ||
        compareAscii(a.bucket, b.bucket),
    )
    .slice(0, DIR_INDEX_LIMITS.MAX_TOP_FOLDERS)
    .map((f) => ({
      bucket: f.bucket,
      folder: f.folder,
      fileCount: f.fileCount,
      totalBytes: f.totalBytes,
      topExtensions: [...f.extCounts.entries()]
        .sort((a, b) => b[1] - a[1] || compareAscii(a[0], b[0]))
        .slice(0, 3)
        .map(([ext]) => ext),
    }))

  const allExtensions = [...extMap.values()].sort(
    (a, b) =>
      b.fileCount - a.fileCount ||
      b.totalBytes - a.totalBytes ||
      compareAscii(a.extension, b.extension),
  )
  const byExtension = allExtensions.slice(0, DIR_INDEX_LIMITS.MAX_EXTENSIONS)
  const otherExtensionsCount = Math.max(0, allExtensions.length - byExtension.length)

  let dupGroupCount = 0
  let redundantFileCount = 0
  let dupWastedBytes = 0
  const dupGroupsAll: DirectoryIndex['exactDuplicates']['groups'] = []
  for (const { sha, members } of multiDupLists) {
    const bytes = members[0]!.bytes
    const wasted = (members.length - 1) * bytes
    dupGroupCount += 1
    redundantFileCount += members.length - 1
    dupWastedBytes += wasted
    const sorted = [...members].sort(
      (a, b) =>
        compareAscii(b.file.createdAt, a.file.createdAt) ||
        compareAscii(a.file.path, b.file.path) ||
        compareAscii(a.file.id, b.file.id),
    )
    dupGroupsAll.push({
      sha256Prefix: sha.slice(0, 12),
      bytes,
      count: members.length,
      wastedBytes: wasted,
      files: sorted.slice(0, DIR_INDEX_LIMITS.MAX_FILES_PER_DUPLICATE_GROUP).map((m) => ({
        fileId: m.file.id,
        bucket: m.bucket,
        path: m.file.path,
        createdAt: m.file.createdAt,
      })),
      truncatedFilesCount: Math.max(
        0,
        members.length - DIR_INDEX_LIMITS.MAX_FILES_PER_DUPLICATE_GROUP,
      ),
    })
  }
  dupGroupsAll.sort(
    (a, b) =>
      b.wastedBytes - a.wastedBytes ||
      b.count - a.count ||
      compareAscii(a.sha256Prefix, b.sha256Prefix),
  )

  let clusterCount = 0
  let clusteredFileCount = 0
  const clustersAll: DirectoryIndex['versionClusters']['clusters'] = []
  for (const group of multiVersionGroups) {
    const distinctHashes = new Set<string>()
    let hasStrippedTag = false
    for (const m of group.members) {
      distinctHashes.add(m.sha256Lower || `id:${m.file.id}`)
      if (m.strippedTags.length > 0) hasStrippedTag = true
    }
    if (distinctHashes.size < 2) continue

    let hasDivergentSameFilename = false
    if (!hasStrippedTag) {
      const locsByName = new Map<string, Set<string>>()
      for (const m of group.members) {
        const lowerName = m.file.filename.toLowerCase()
        const locs = locsByName.get(lowerName) ?? new Set<string>()
        locs.add(`${m.bucket}\0${m.folder.toLowerCase()}`)
        locsByName.set(lowerName, locs)
        if (locs.size >= 2) {
          hasDivergentSameFilename = true
          break
        }
      }
    }
    if (!hasStrippedTag && !hasDivergentSameFilename) continue

    clusterCount += 1
    clusteredFileCount += group.members.length
    const sorted = [...group.members].sort(
      (a, b) =>
        compareAscii(b.updatedAt, a.updatedAt) ||
        b.bytes - a.bytes ||
        compareAscii(a.file.path, b.file.path) ||
        compareAscii(a.file.id, b.file.id),
    )
    clustersAll.push({
      stem: group.stem,
      extension: group.extension,
      fileCount: group.members.length,
      distinctSha256Count: distinctHashes.size,
      latestUpdatedAt: sorted[0]!.updatedAt,
      files: sorted.slice(0, DIR_INDEX_LIMITS.MAX_FILES_PER_VERSION_CLUSTER).map((m) => ({
        fileId: m.file.id,
        bucket: m.bucket,
        path: m.file.path,
        filename: m.file.filename,
        bytes: m.bytes,
        sha256Prefix: m.sha256Lower.slice(0, 8) || '00000000',
        strippedTags: m.strippedTags,
        updatedAt: m.updatedAt,
      })),
      truncatedFilesCount: Math.max(
        0,
        group.members.length - DIR_INDEX_LIMITS.MAX_FILES_PER_VERSION_CLUSTER,
      ),
    })
  }
  clustersAll.sort(
    (a, b) =>
      b.fileCount - a.fileCount ||
      compareAscii(b.latestUpdatedAt, a.latestUpdatedAt) ||
      compareAscii(a.stem, b.stem) ||
      compareAscii(a.extension, b.extension),
  )

  flaggedCandidates.sort(
    (a, b) =>
      b.entry.bytes - a.entry.bytes ||
      compareAscii(a.entry.file.path, b.entry.file.path) ||
      compareAscii(a.entry.file.id, b.entry.file.id),
  )
  const topFlaggedItems = flaggedCandidates
    .slice(0, DIR_INDEX_LIMITS.MAX_FLAGGED_ITEMS)
    .map(({ entry, reasons }) => ({
      fileId: entry.file.id,
      bucket: entry.bucket,
      path: entry.file.path,
      extension: entry.extension,
      bytes: entry.bytes,
      reasons,
    }))

  if (topLargest.length < maxLargest && topLargest.length > 1) {
    topLargest.sort(compareLargest)
  }
  const largestFiles = topLargest.map((e) => ({
    fileId: e.file.id,
    bucket: e.bucket,
    area: e.file.area,
    path: e.file.path,
    extension: e.extension,
    bytes: e.bytes,
  }))

  return {
    indexVersion: DIR_INDEX_SCHEMA_VERSION,
    filesSignature,
    generatedFromCount: files.length,
    totalFiles,
    totalBytes,
    excludedCounts,
    pinnedReadme,
    ...(sharedCounts ? { sharedCounts: { ...sharedCounts } } : {}),
    timeRange: { earliestCreatedAt, latestUpdatedAt },
    byBucket,
    totalFolderCount: folderMap.size,
    rootFlatInputCount,
    topFolders,
    byCategory,
    byExtension,
    otherExtensionsCount,
    exactDuplicates: {
      groupCount: dupGroupCount,
      redundantFileCount,
      wastedBytes: dupWastedBytes,
      groups: dupGroupsAll.slice(0, DIR_INDEX_LIMITS.MAX_DUPLICATE_GROUPS),
    },
    versionClusters: {
      clusterCount,
      clusteredFileCount,
      clusters: clustersAll.slice(0, DIR_INDEX_LIMITS.MAX_VERSION_CLUSTERS),
    },
    flaggedNonDocOrLarge: {
      totalFlaggedCount,
      totalFlaggedBytes,
      countsByReason,
      topItems: topFlaggedItems,
    },
    largestFiles,
  }
}
