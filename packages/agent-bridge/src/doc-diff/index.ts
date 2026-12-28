// Structured Cross-Version Document Diff & 《修订对照表》 Entry Point (`doc-diff/index.ts`).
// Deterministic 0-token diff engine supporting `.md`/`.txt`, `.docx`, and `.xlsx`
// strictly inside the project sandbox directory.
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import { renderChangelogMarkdown } from './changelog-render.ts'
import {
  diffMarkdownStrings,
  type MarkdownLineHunk,
  type MarkdownSectionDiff,
  type MarkdownTableCellDiff,
} from './markdown-diff.ts'
import type { NumericDelta, NumericDeltaKind } from './numeric-deltas.ts'
import { diffDocxBuffers, diffXlsxBuffers, type XlsxCellDiff } from './ooxml-diff.ts'

export type {
  MarkdownLineHunk,
  MarkdownSectionDiff,
  MarkdownTableCellDiff,
  NumericDelta,
  NumericDeltaKind,
  XlsxCellDiff,
}
export { extractDocxBlocks, extractXlsxSheets } from './ooxml-diff.ts'
export { extractNumericTokens, normalizeMetricValue } from './numeric-deltas.ts'

export type DocDiffFormat = 'markdown' | 'docx' | 'xlsx'

export interface DocDiffOptions {
  sandboxDir: string
  beforePath: string
  afterPath: string
  format?: DocDiffFormat
  maxHunks?: number
  maxCellDiffs?: number
  outputReportPath?: string
}

export interface DocDiffResult {
  ok: true
  format: DocDiffFormat
  beforePath: string
  afterPath: string
  outputReportPath: string | null
  hasChanges: boolean
  summary: {
    sectionsAdded: number
    sectionsRemoved: number
    sectionsModified: number
    totalTableCellDiffs: number
    sheetsAdded: number
    sheetsRemoved: number
    totalCellDiffs: number
    numericDeltas: number
  }
  sectionsAdded: MarkdownSectionDiff[]
  sectionsRemoved: MarkdownSectionDiff[]
  sectionsModified: MarkdownSectionDiff[]
  tableCellDiffs: MarkdownTableCellDiff[]
  totalTableCellDiffs: number
  sheetsAdded: string[]
  sheetsRemoved: string[]
  cellDiffs: XlsxCellDiff[]
  totalCellDiffs: number
  numericDeltas: NumericDelta[]
  changelogMarkdown: string
}

function inferFormat(beforePath: string, afterPath: string): DocDiffFormat {
  const extA = path.extname(afterPath).toLowerCase()
  const extB = path.extname(beforePath).toLowerCase()
  const ext = extA || extB
  if (ext === '.docx') return 'docx'
  if (ext === '.xlsx') return 'xlsx'
  if (ext === '.md' || ext === '.markdown' || ext === '.txt' || ext === '.text') return 'markdown'
  throw new Error(
    `Unsupported document diff format "${ext || '(none)'}". Supported extensions: .md, .txt, .docx, .xlsx`,
  )
}

async function readSafeSandboxBuffer(sandboxRoot: string, relPath: string): Promise<{
  cleanRel: string
  buf: Buffer
}> {
  const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, relPath)
  const st = await lstat(absPath)
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
    throw new Error(`Refusing unsafe symlink or escaped file: ${cleanRel}`)
  }
  if (!st.isFile()) {
    throw new Error(`Document diff target must be a regular file: ${cleanRel}`)
  }
  return { cleanRel, buf: await readFile(absPath) }
}

async function writeAtomicUtf8(absPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, absPath)
}

export async function runSandboxDocDiff(options: DocDiffOptions): Promise<DocDiffResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  const [beforeFile, afterFile] = await Promise.all([
    readSafeSandboxBuffer(sandboxRoot, options.beforePath),
    readSafeSandboxBuffer(sandboxRoot, options.afterPath),
  ])

  const format = options.format ?? inferFormat(beforeFile.cleanRel, afterFile.cleanRel)
  const maxHunks = options.maxHunks ?? 20
  const maxCellDiffs = options.maxCellDiffs ?? 200

  let sectionsAdded: MarkdownSectionDiff[] = []
  let sectionsRemoved: MarkdownSectionDiff[] = []
  let sectionsModified: MarkdownSectionDiff[] = []
  let tableCellDiffs: MarkdownTableCellDiff[] = []
  let totalTableCellDiffs = 0
  let sheetsAdded: string[] = []
  let sheetsRemoved: string[] = []
  let cellDiffs: XlsxCellDiff[] = []
  let totalCellDiffs = 0
  let numericDeltas: NumericDelta[] = []

  if (format === 'markdown') {
    const res = diffMarkdownStrings(
      beforeFile.buf.toString('utf8'),
      afterFile.buf.toString('utf8'),
      { maxHunks, maxCellDiffs },
    )
    sectionsAdded = res.sectionsAdded
    sectionsRemoved = res.sectionsRemoved
    sectionsModified = res.sectionsModified
    tableCellDiffs = res.tableCellDiffs
    totalTableCellDiffs = res.totalTableCellDiffs
    numericDeltas = res.numericDeltas
  } else if (format === 'docx') {
    const res = diffDocxBuffers(beforeFile.buf, afterFile.buf, { maxHunks, maxCellDiffs })
    sectionsAdded = res.sectionsAdded
    sectionsRemoved = res.sectionsRemoved
    sectionsModified = res.sectionsModified
    tableCellDiffs = res.tableCellDiffs
    totalTableCellDiffs = res.totalTableCellDiffs
    numericDeltas = res.numericDeltas
  } else {
    const res = diffXlsxBuffers(beforeFile.buf, afterFile.buf, { maxCellDiffs })
    sheetsAdded = res.sheetsAdded
    sheetsRemoved = res.sheetsRemoved
    cellDiffs = res.cellDiffs
    totalCellDiffs = res.totalCellDiffs
    numericDeltas = res.numericDeltas
  }

  const generatedAt = new Date().toISOString()
  const changelogMarkdown = renderChangelogMarkdown({
    format,
    beforePath: beforeFile.cleanRel,
    afterPath: afterFile.cleanRel,
    generatedAt,
    sectionsAdded,
    sectionsRemoved,
    sectionsModified,
    tableCellDiffs,
    totalTableCellDiffs,
    sheetsAdded,
    sheetsRemoved,
    cellDiffs,
    totalCellDiffs,
    numericDeltas,
  })

  let writtenReportRel: string | null = null
  if (options.outputReportPath) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, options.outputReportPath)
    await writeAtomicUtf8(absPath, changelogMarkdown)
    writtenReportRel = cleanRel
  }

  const hasChanges =
    sectionsAdded.length > 0 ||
    sectionsRemoved.length > 0 ||
    sectionsModified.length > 0 ||
    totalTableCellDiffs > 0 ||
    sheetsAdded.length > 0 ||
    sheetsRemoved.length > 0 ||
    totalCellDiffs > 0

  return {
    ok: true,
    format,
    beforePath: beforeFile.cleanRel,
    afterPath: afterFile.cleanRel,
    outputReportPath: writtenReportRel,
    hasChanges,
    summary: {
      sectionsAdded: sectionsAdded.length,
      sectionsRemoved: sectionsRemoved.length,
      sectionsModified: sectionsModified.length,
      totalTableCellDiffs,
      sheetsAdded: sheetsAdded.length,
      sheetsRemoved: sheetsRemoved.length,
      totalCellDiffs,
      numericDeltas: numericDeltas.length,
    },
    sectionsAdded,
    sectionsRemoved,
    sectionsModified,
    tableCellDiffs,
    totalTableCellDiffs,
    sheetsAdded,
    sheetsRemoved,
    cellDiffs,
    totalCellDiffs,
    numericDeltas,
    changelogMarkdown,
  }
}
