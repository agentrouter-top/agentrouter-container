// 0-Token Deterministic Project Directory Index Engine (`dir-index-builder.ts`)
// - Reuses PR #91 `classifyProjectFileBucket()` directly from `./tree-taxonomy.ts`
// - Visibility-scoped 256-entry LRU cache (`full` vs `hide_working`) prevents cross-scope leakage
// - Zero extra SQL queries, zero DB tables, zero LLM tokens (< 20 ms typical for 2,000 files)
// - Calm plain-business-Chinese `README.md` marker-scoped rendering with zero internal jargon
import { createHash } from 'node:crypto'
import {
  assembleDirectoryIndex,
  buildDirectoryIndexSignaturePayload,
  escapeUntrustedIndexLabel,
  formatIndexBytesHuman,
  type DirectoryIndex,
  type IndexableProjectFile,
  type LifecycleBucket,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import { classifyProjectFileBucket } from './tree-taxonomy.ts'

export const README_DIR_INDEX_START = '<!-- ar:dir-index:start -->'
export const README_DIR_INDEX_END = '<!-- ar:dir-index:end -->'

const MAX_CACHE_ENTRIES = 256

interface CachedDirectoryIndexEntry {
  filesSignature: string
  index: DirectoryIndex
}

const directoryIndexCache = new Map<string, CachedDirectoryIndexEntry>()

export interface BuildProjectDirectoryIndexInput {
  projectId: string
  files: readonly SandboxFile[]
  hideWorking: boolean
  sharedCounts?: {
    sharedCustomer: number
    sharedStudio: number
    externalRefs: number
  }
}

type PotentiallySoftDeletedFile = SandboxFile & {
  deletedAt?: string | null
  purgedAt?: string | null
}

function filterActiveVisibleFiles(
  files: readonly SandboxFile[],
  hideWorking: boolean,
): SandboxFile[] {
  const out: SandboxFile[] = []
  for (const f of files) {
    const raw = f as PotentiallySoftDeletedFile
    if (raw.deletedAt != null || raw.purgedAt != null) continue
    if (hideWorking && f.area === 'working') continue
    out.push(f)
  }
  return out
}

/** Order-independent 24-hex SHA-256 prefix over sorted active `sandbox_files` tuples. */
export function computeDirectoryFilesSignature(files: readonly IndexableProjectFile[]): string {
  const payload = buildDirectoryIndexSignaturePayload(files)
  return createHash('sha256').update(payload).digest('hex').slice(0, 24)
}

export function clearDirectoryIndexCache(): void {
  directoryIndexCache.clear()
}

export function getDirectoryIndexCacheSize(): number {
  return directoryIndexCache.size
}

/**
 * Build (or retrieve from visibility-scoped LRU cache) the objective `DirectoryIndex`
 * from already-loaded active `sandbox_files` rows.
 */
export function buildProjectDirectoryIndex(input: BuildProjectDirectoryIndexInput): DirectoryIndex {
  const { projectId, hideWorking, sharedCounts } = input
  const activeFiles = filterActiveVisibleFiles(input.files, hideWorking)
  const filesSignature = computeDirectoryFilesSignature(activeFiles)
  const cacheKey = `${projectId}\0${hideWorking ? 'hide_working' : 'full'}`

  const cached = directoryIndexCache.get(cacheKey)
  if (cached && cached.filesSignature === filesSignature) {
    // Refresh LRU recency
    directoryIndexCache.delete(cacheKey)
    directoryIndexCache.set(cacheKey, cached)
    return sharedCounts
      ? { ...cached.index, sharedCounts: { ...sharedCounts } }
      : { ...cached.index }
  }

  const built = assembleDirectoryIndex({
    files: activeFiles,
    filesSignature,
    classifyBucket: classifyProjectFileBucket,
  })

  if (directoryIndexCache.has(cacheKey)) {
    directoryIndexCache.delete(cacheKey)
  } else if (directoryIndexCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = directoryIndexCache.keys().next().value
    if (oldestKey !== undefined) {
      directoryIndexCache.delete(oldestKey)
    }
  }
  directoryIndexCache.set(cacheKey, { filesSignature, index: built })

  return sharedCounts
    ? { ...built, sharedCounts: { ...sharedCounts } }
    : { ...built }
}

// ---- Customer-Facing `README.md` Objective Index Rendering (Zero Internal Jargon) ------------------------

const BUCKET_DISPLAY_LABELS: ReadonlyArray<{ key: LifecycleBucket; label: string }> = [
  { key: 'input', label: '输入材料' },
  { key: 'process', label: '过程性材料' },
  { key: 'output', label: '输出材料' },
  { key: 'final', label: '最终材料' },
]

function formatCountCn(count: number): string {
  return count.toLocaleString('en-US')
}

function escapeReadmeInlineCode(raw: string, maxCodePoints = 36): string {
  // escapeUntrustedIndexLabel already strips `<`, `>`, `` ` ``, `|`, `\n`, control/BiDi chars
  return escapeUntrustedIndexLabel(raw, maxCodePoints)
}

/**
 * Renders the calm plain-business-Chinese objective statistics block wrapped in
 * `<!-- ar:dir-index:start --> ... <!-- ar:dir-index:end -->`.
 * Strictly zero internal jargon (`SHA-256`, `fil_`, `filesSignature`, `sandbox_files`, etc.).
 */
export function renderReadmeDirectoryIndexBlock(index: DirectoryIndex): string {
  if (index.totalFiles === 0) {
    return [
      README_DIR_INDEX_START,
      '## 资料目录索引（自动统计）',
      '',
      '当前仓库暂未收录项目资料文件，上传参考资料或生成工作文档后将在此自动汇总客观统计。',
      README_DIR_INDEX_END,
    ].join('\n')
  }

  const lines: string[] = [
    README_DIR_INDEX_START,
    '## 资料目录索引（自动统计）',
    '',
    '| 生命周期分区 | 文件数量 | 占用体积 |',
    '| --- | ---: | ---: |',
  ]

  for (const { key, label } of BUCKET_DISPLAY_LABELS) {
    const stats = index.byBucket[key]
    if (stats.fileCount <= 0) continue
    lines.push(
      `| ${label} | ${formatCountCn(stats.fileCount)} 份 | ${formatIndexBytesHuman(stats.totalBytes)} |`,
    )
  }

  lines.push('', '| 客观指标 | 当前统计 |', '| --- | --- |')
  lines.push(
    `| 有效文件总计 | ${formatCountCn(index.totalFiles)} 份（${formatIndexBytesHuman(index.totalBytes)}） |`,
  )

  if (index.byExtension.length > 0) {
    const extParts = index.byExtension
      .slice(0, 6)
      .map((e) => `\`${escapeReadmeInlineCode(e.extension, 16)}\` (${formatCountCn(e.fileCount)})`)
    const omittedExts = Math.max(0, index.byExtension.length - 6) + index.otherExtensionsCount
    const extSummary =
      omittedExts > 0 ? `${extParts.join('、')} 等共 ${index.byExtension.length + index.otherExtensionsCount} 类格式` : extParts.join('、')
    lines.push(`| 主要文件格式 | ${extSummary} |`)
  }

  if (index.topFolders.length > 0) {
    const folderParts = index.topFolders.slice(0, 5).map((f) => {
      const displayName = f.folder === '(root)' ? '根目录' : escapeReadmeInlineCode(f.folder, 32)
      return `\`${displayName}\` (${formatCountCn(f.fileCount)} 份 · ${formatIndexBytesHuman(f.totalBytes)})`
    })
    lines.push(`| 主要目录分布 | ${folderParts.join('、')} |`)
  }

  if (index.exactDuplicates.groupCount > 0) {
    lines.push(
      `| 内容完全一致的重复文件 | ${formatCountCn(index.exactDuplicates.groupCount)} 组（多出 ${formatCountCn(index.exactDuplicates.redundantFileCount)} 份副本，约 ${formatIndexBytesHuman(index.exactDuplicates.wastedBytes)}） |`,
    )
  }

  if (index.versionClusters.clusterCount > 0) {
    lines.push(
      `| 疑似多版本文件簇 | ${formatCountCn(index.versionClusters.clusterCount)} 组（共 ${formatCountCn(index.versionClusters.clusteredFileCount)} 份） |`,
    )
  }

  if (index.flaggedNonDocOrLarge.totalFlaggedCount > 0) {
    lines.push(
      `| 压缩包与大体积非文档文件 | ${formatCountCn(index.flaggedNonDocOrLarge.totalFlaggedCount)} 份（${formatIndexBytesHuman(index.flaggedNonDocOrLarge.totalFlaggedBytes)}） |`,
    )
  }

  lines.push(README_DIR_INDEX_END)
  return lines.join('\n')
}

/**
 * Non-destructive read-time refresh for persisted `README.md`:
 * - If BOTH start & end markers exist, splices the live objective block strictly between them,
 *   preserving all Agent/Customer prose outside the markers byte-for-byte.
 * - If markers are absent (custom or legacy README.md), returns `markdown` 100% verbatim untouched!
 */
export function refreshMarkedReadmeDirectoryIndex(
  markdown: string,
  index: DirectoryIndex,
): string {
  const startIdx = markdown.indexOf(README_DIR_INDEX_START)
  if (startIdx === -1) return markdown
  const endIdx = markdown.indexOf(README_DIR_INDEX_END, startIdx + README_DIR_INDEX_START.length)
  if (endIdx === -1) return markdown
  const before = markdown.slice(0, startIdx)
  const after = markdown.slice(endIdx + README_DIR_INDEX_END.length)
  return `${before}${renderReadmeDirectoryIndexBlock(index)}${after}`
}
