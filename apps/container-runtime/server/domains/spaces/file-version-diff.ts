// Per-Deliverable In-Place File Version Diff Service.
// Enforces project/tenant auth and hidden-working-area checks, resolves requested revisions
// (`current`, `previous`, or explicit `sandbox_file_versions.id`), reads stored blobs with
// SHA-256 verification, and delegates diffing to `file-version-diff-engine.ts`.
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { toIso } from '../shared/mappers.ts'
import { shouldHideWorkingArea, type ProjectAccessContext } from '../shared/types.ts'
import { isSha256Equal } from './deliverable-versioning.ts'
import {
  computeDeliverableLineDiff,
  detectDiffFormat,
  extractTextFromDocxBuffer,
  type FileDiffNumericChange,
  type FileDiffSectionSummary,
  type FileVersionDiffLine,
} from './file-version-diff-engine.ts'

export {
  computeDeliverableLineDiff,
  detectDiffFormat,
  extractNumericChangesFromDiff,
  extractNumericTokens,
  extractTextFromDocxBuffer,
  type FileDiffNumericChange,
  type FileDiffSectionSummary,
  type FileVersionDiffLine,
} from './file-version-diff-engine.ts'

const MAX_DIFF_BLOB_BYTES = 2 * 1024 * 1024

export interface FileVersionSummary {
  id: string
  versionNum: number
  versionLabel: string
  filename: string
  bytes: number
  sha256: string
  note: string | null
  createdBy: string
  createdAt: string
  isCurrent: boolean
}

export interface FileVersionDiffResponse {
  status: 'ready' | 'first_version' | 'unchanged' | 'binary_unsupported' | 'too_large'
  message?: string
  projectId: string
  fileId: string
  filename: string
  path: string
  mimeType: string
  format: 'text' | 'docx' | 'binary'
  fromVersion: FileVersionSummary | null
  toVersion: FileVersionSummary
  versions: FileVersionSummary[]
  stats: {
    added: number
    removed: number
    changedSections: number
    numericChanges: number
  }
  sections: FileDiffSectionSummary[]
  numericChanges: FileDiffNumericChange[]
  lines: FileVersionDiffLine[]
}

interface InternalVersionRecord {
  summary: FileVersionSummary
  storageRelPath: string
}

function emptyStats() {
  return { added: 0, removed: 0, changedSections: 0, numericChanges: 0 }
}

export async function diffProjectFileVersions(
  store: ContainerStore,
  projectId: string,
  fileId: string,
  expectedAccess: string | ProjectAccessContext,
  options: { from?: string; to?: string } = {},
): Promise<FileVersionDiffResponse> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  const hideWorking = shouldHideWorkingArea(project, expectedAccess)

  const fileRes = await store.pool.query(
    `SELECT * FROM sandbox_files
     WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [fileId, project.id],
  )
  const row = fileRes.rows[0]
  if (!row || (hideWorking && String(row.area) === 'working')) {
    throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
  }

  const histRes = await store.pool.query(
    `SELECT * FROM sandbox_file_versions
     WHERE file_id = $1 AND project_id = $2
     ORDER BY version_num DESC`,
    [fileId, project.id],
  )

  const curVerNum = Number(row.version_num ?? 1)
  const currentRec: InternalVersionRecord = {
    summary: {
      id: 'current',
      versionNum: curVerNum,
      versionLabel: row.version ? String(row.version) : `v${curVerNum}`,
      filename: String(row.filename),
      bytes: Number(row.bytes ?? 0),
      sha256: String(row.sha256),
      note: null,
      createdBy: String(row.uploaded_by ?? 'customer'),
      createdAt: toIso(row.updated_at ?? row.created_at),
      isCurrent: true,
    },
    storageRelPath: String(row.storage_rel_path),
  }

  const allRecords: InternalVersionRecord[] = [
    currentRec,
    ...histRes.rows.map((v) => ({
      summary: {
        id: String(v.id),
        versionNum: Number(v.version_num ?? 1),
        versionLabel: v.version_label ? String(v.version_label) : `v${Number(v.version_num ?? 1)}`,
        filename: String(v.filename),
        bytes: Number(v.bytes ?? 0),
        sha256: String(v.sha256),
        note: v.note ? String(v.note) : null,
        createdBy: String(v.created_by ?? 'customer'),
        createdAt: toIso(v.created_at),
        isCurrent: false,
      },
      storageRelPath: String(v.storage_rel_path),
    })),
  ]

  const versions = allRecords.map((r) => r.summary)
  const filename = String(row.filename)
  const filePath = String(row.path)
  const mimeType = String(row.mime_type)
  const format = detectDiffFormat(filename, mimeType)
  const basePayload = { projectId: project.id, fileId, filename, path: filePath, mimeType, format, versions }

  const toKey = options.to?.trim() || 'current'
  const toRec = allRecords.find((r) => r.summary.id === toKey)
  if (!toRec) {
    throw new HttpError(404, 'version_not_found', `Target version not found: ${toKey}`)
  }

  const fromKey = options.from?.trim() || 'previous'
  let fromRec: InternalVersionRecord | undefined
  if (fromKey === 'previous') {
    fromRec =
      allRecords.find((r) => r.summary.id !== toRec.summary.id && r.summary.versionNum < toRec.summary.versionNum) ||
      allRecords.find((r) => r.summary.id !== toRec.summary.id)
  } else {
    fromRec = allRecords.find((r) => r.summary.id === fromKey)
    if (!fromRec) {
      throw new HttpError(404, 'version_not_found', `Baseline version not found: ${fromKey}`)
    }
  }

  if (!fromRec) {
    return {
      ...basePayload,
      status: 'first_version',
      message: '当前为首发版本，保存或生成下一版本后即可一键查看文字与数值改动对比。',
      fromVersion: null,
      toVersion: toRec.summary,
      stats: emptyStats(),
      sections: [],
      numericChanges: [],
      lines: [],
    }
  }

  if (fromRec.summary.id === toRec.summary.id || isSha256Equal(fromRec.summary.sha256, toRec.summary.sha256)) {
    return {
      ...basePayload,
      status: 'unchanged',
      message: '两个版本内容完全一致，未检测到文字或数值变动。',
      fromVersion: fromRec.summary,
      toVersion: toRec.summary,
      stats: emptyStats(),
      sections: [],
      numericChanges: [],
      lines: [],
    }
  }

  if (format === 'binary') {
    return {
      ...basePayload,
      status: 'binary_unsupported',
      message: '当前文件为二进制格式，暂不支持在线文本与数值差异对比，可下载原件核对。',
      fromVersion: fromRec.summary,
      toVersion: toRec.summary,
      stats: emptyStats(),
      sections: [],
      numericChanges: [],
      lines: [],
    }
  }

  if (fromRec.summary.bytes > MAX_DIFF_BLOB_BYTES || toRec.summary.bytes > MAX_DIFF_BLOB_BYTES) {
    return {
      ...basePayload,
      status: 'too_large',
      message: '单个版本体积超过 2 MB，暂不支持在线逐行对比，建议下载后离线比对。',
      fromVersion: fromRec.summary,
      toVersion: toRec.summary,
      stats: emptyStats(),
      sections: [],
      numericChanges: [],
      lines: [],
    }
  }

  const [fromBuf, toBuf] = await Promise.all([
    store.storage.readStoredFile(fromRec.storageRelPath, fromRec.summary.sha256),
    store.storage.readStoredFile(toRec.storageRelPath, toRec.summary.sha256),
  ])

  let fromText: string | null = null
  let toText: string | null = null
  if (format === 'docx') {
    fromText = extractTextFromDocxBuffer(fromBuf)
    toText = extractTextFromDocxBuffer(toBuf)
    if (fromText === null || toText === null) {
      return {
        ...basePayload,
        status: 'binary_unsupported',
        message: '未能从该 Word 文档解析正文文本，建议下载原件查看。',
        fromVersion: fromRec.summary,
        toVersion: toRec.summary,
        stats: emptyStats(),
        sections: [],
        numericChanges: [],
        lines: [],
      }
    }
  } else {
    fromText = Buffer.from(fromBuf).toString('utf8')
    toText = Buffer.from(toBuf).toString('utf8')
  }

  const diff = computeDeliverableLineDiff(fromText, toText)
  if (diff.stats.added === 0 && diff.stats.removed === 0) {
    return {
      ...basePayload,
      status: 'unchanged',
      message: '两个版本的正文文字与数值完全一致（仅版式元数据有轻微变化）。',
      fromVersion: fromRec.summary,
      toVersion: toRec.summary,
      stats: emptyStats(),
      sections: [],
      numericChanges: [],
      lines: [],
    }
  }

  return {
    ...basePayload,
    status: 'ready',
    fromVersion: fromRec.summary,
    toVersion: toRec.summary,
    stats: diff.stats,
    sections: diff.sections,
    numericChanges: diff.numericChanges,
    lines: diff.lines,
  }
}
