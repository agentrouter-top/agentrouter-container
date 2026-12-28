// Active Official Latest-Version Deliverables ZIP Bundle Selector & Pack Assembler.
// Strictly includes ONLY active official latest-version deliverables for customer submission:
// - Strict tenant authorization via `store.getProjectOrThrow(projectId, expectedAccess)`
// - Strictly excludes `inputs/`, `working/`, hidden `.ar-*`, audio, `README.md`, internal
//   `00-facts/` / working directories, `archived/` / `superseded` files/folders, archived/companion
//   artifacts, and older version duplicates (`_V1.4` when `_V1.5` exists).
import path from 'node:path'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import {
  resolveEffectivePackMaxBytes,
  sanitizeZipEntryName,
  sanitizeZipFolderName,
  type ZipPackPolicyLimits,
  type ZipPackSourceEntry,
} from '../artifacts/zip-pack.ts'
import { toIso } from '../shared/mappers.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import {
  INTERNAL_PROCESS_DIR_LABELS,
  isHiddenProjectFile,
  isPinnedReadmeFile,
  normalizePathWithoutAreaPrefix,
  resolveEffectiveBucket,
} from '../spaces/tree-taxonomy.ts'

const DEFAULT_LATEST_BUNDLE_MAX_FILES = 100
const DEFAULT_LATEST_BUNDLE_MAX_BYTES = 209_715_200 // 200 MiB

const INTERNAL_EXCLUDED_SEGMENTS = new Set<string>([
  ...Object.keys(INTERNAL_PROCESS_DIR_LABELS),
  'working',
  'design',
  'inputs',
])

const ARCHIVED_DIR_SEGMENTS = new Set<string>([
  'archived',
  'archive',
  'archives',
  'superseded',
  'deprecated',
  'obsolete',
  'old',
  'history',
  'backup',
  'backups',
  'bak',
  '归档',
  '历史归档',
  '历史版本',
  '已归档',
  '已废止',
  '已替代',
  '旧版',
  '过时版本',
  '作废',
])

const ARCHIVED_DIR_PREFIX_RE =
  /^(?:archived?|superseded|deprecated|obsolete|history|old|bak|归档|历史|旧版|已归档|已废止)(?:[-_.\s]|$)/i

const ARCHIVED_FILENAME_TOKEN_RE =
  /(?:^|[_\-\s.·（(【\[])(?:archived|superseded|deprecated|obsolete|已归档|已废止|已替代|作废|旧版|历史版)(?:$|[_\-\s.·）)】\]])/i

const SYNTHETIC_BUNDLE_WRAPPER_SEGMENTS = new Set<string>([
  'deliverables',
  '正式交付',
  '交付成稿',
  '输出材料',
  '最终材料',
  '终稿',
  '最终版',
  '签审版',
  'final',
  'final-delivery',
])

const TRAILING_STATUS_SUFFIX_RE =
  /(?:[_\-\s.·（(]+(?:终稿|终版|定稿|签审版|盖章版|正式版|送审版|初稿|修订稿|草稿|final|draft)[）)]*)+$/i

const TRAILING_VERSION_RE =
  /(?:[_\-\s.·（(]+)(?:v|ver|version|rev|r)[._\-\s]*(\d+(?:\.\d+)*)(?:[）)]*)$|(?:[_\-\s.·（(]+)第?(\d+(?:\.\d+)*)版(?:[）)]*)$/i

export interface LatestDeliverableCandidate {
  id: string
  area: string
  path: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  storageRelPath: string
  version: string | null
  versionNum: number
  lifecycleBucket: string | null
  createdAt: string
  updatedAt: string
  activeArtifactCount: number
  archivedArtifactCount: number
  excludedByArtifactPolicy: boolean
}

export interface DeliverableVersionFamily {
  familyKey: string
  ext: string
  versionTuple: number[] | null
  hasExplicitVersion: boolean
}

export function isInternalWorkingDeliverablePath(rawPath: string): boolean {
  const clean = normalizePathWithoutAreaPrefix(rawPath)
  if (!clean) return false
  const segments = clean.split('/').filter(Boolean)
  if (segments.length <= 1) return false
  const dirSegments = segments.slice(0, -1)
  return dirSegments.some((seg) => INTERNAL_EXCLUDED_SEGMENTS.has(seg.trim().toLowerCase()))
}

export function isArchivedOrSupersededDeliverablePath(rawPath: string, filename = ''): boolean {
  const clean = normalizePathWithoutAreaPrefix(rawPath)
  const segments = clean ? clean.split('/').filter(Boolean) : []
  const dirSegments = segments.length > 1 ? segments.slice(0, -1) : []
  for (const seg of dirSegments) {
    const trimmed = seg.trim()
    const lower = trimmed.toLowerCase()
    if (ARCHIVED_DIR_SEGMENTS.has(lower) || ARCHIVED_DIR_SEGMENTS.has(trimmed)) {
      return true
    }
    if (ARCHIVED_DIR_PREFIX_RE.test(trimmed)) {
      return true
    }
  }
  const leaf = String(filename || segments[segments.length - 1] || '').trim()
  if (!leaf) return false
  const ext = path.posix.extname(leaf)
  const stem = ext && leaf.length > ext.length ? leaf.slice(0, -ext.length) : leaf
  return ARCHIVED_FILENAME_TOKEN_RE.test(stem)
}

export function parseDeliverableVersionFamily(filename: string): DeliverableVersionFamily {
  const clean = String(filename || '').normalize('NFC').trim()
  const ext = path.posix.extname(clean).toLowerCase()
  const rawStem = ext && clean.length > ext.length ? clean.slice(0, -ext.length) : clean

  // Peel optional trailing status tag (e.g. `_终稿`) ONLY when checking for a preceding version token
  let workingStem = rawStem.trim()
  let versionTuple: number[] | null = null

  const directMatch = workingStem.match(TRAILING_VERSION_RE)
  if (directMatch) {
    const verStr = directMatch[1] || directMatch[2] || ''
    versionTuple = verStr
      .split('.')
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n))
    workingStem = workingStem.slice(0, directMatch.index).trim()
  } else {
    const withoutStatus = workingStem.replace(TRAILING_STATUS_SUFFIX_RE, '').trim()
    if (withoutStatus && withoutStatus !== workingStem) {
      const statusVerMatch = withoutStatus.match(TRAILING_VERSION_RE)
      if (statusVerMatch) {
        const verStr = statusVerMatch[1] || statusVerMatch[2] || ''
        versionTuple = verStr
          .split('.')
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n))
        workingStem = withoutStatus.slice(0, statusVerMatch.index).trim()
      }
    }
  }

  workingStem = workingStem.replace(/[_\-\s.·（(]+$/, '').trim()
  const familyKey = (workingStem || rawStem || clean).toLowerCase()
  return {
    familyKey,
    ext,
    versionTuple: versionTuple && versionTuple.length > 0 ? versionTuple : null,
    hasExplicitVersion: Boolean(versionTuple && versionTuple.length > 0),
  }
}

export function compareVersionTuples(a: number[] | null, b: number[] | null): number {
  if (!a || !b) return 0
  const maxLen = Math.max(a.length, b.length)
  for (let i = 0; i < maxLen; i += 1) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av - bv
  }
  return 0
}

function toTimestampMs(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function compareFamilyCandidatesDesc(
  a: { item: LatestDeliverableCandidate; family: DeliverableVersionFamily; isFinal: boolean },
  b: { item: LatestDeliverableCandidate; family: DeliverableVersionFamily; isFinal: boolean },
): number {
  // 1. If both carry explicit filename version numbers (e.g. _V1.5 vs _V1.4), semantic version wins!
  if (a.family.versionTuple && b.family.versionTuple) {
    const cmp = compareVersionTuples(b.family.versionTuple, a.family.versionTuple)
    if (cmp !== 0) return cmp
  }
  // 2. Final bucket beats output bucket
  if (a.isFinal !== b.isFinal) return a.isFinal ? -1 : 1
  // 3. Higher DB in-place versionNum beats lower
  const verDiff = Number(b.item.versionNum || 1) - Number(a.item.versionNum || 1)
  if (verDiff !== 0) return verDiff
  // 4. Fresher updatedAt, then createdAt
  const updDiff = toTimestampMs(b.item.updatedAt) - toTimestampMs(a.item.updatedAt)
  if (updDiff !== 0) return updDiff
  const creDiff = toTimestampMs(b.item.createdAt) - toTimestampMs(a.item.createdAt)
  if (creDiff !== 0) return creDiff
  // 5. Explicit versioned filename wins ties over unversioned same-timestamp file
  if (a.family.hasExplicitVersion !== b.family.hasExplicitVersion) {
    return a.family.hasExplicitVersion ? -1 : 1
  }
  return a.item.id.localeCompare(b.item.id)
}

export function selectLatestOfficialDeliverables(
  candidates: ReadonlyArray<LatestDeliverableCandidate>,
): {
  selected: LatestDeliverableCandidate[]
  supersededIds: string[]
  excludedCount: number
} {
  const eligible: Array<{
    item: LatestDeliverableCandidate
    family: DeliverableVersionFamily
    isFinal: boolean
  }> = []
  let excludedCount = 0

  for (const item of candidates) {
    if (!item || item.area !== 'deliverables') {
      excludedCount += 1
      continue
    }
    if (
      isHiddenProjectFile({ filename: item.filename, path: item.path, mimeType: item.mimeType }) ||
      isPinnedReadmeFile({ filename: item.filename, path: item.path })
    ) {
      excludedCount += 1
      continue
    }
    const effBucket = resolveEffectiveBucket({
      area: item.area,
      path: item.path,
      filename: item.filename,
      mimeType: item.mimeType,
      lifecycleBucket: item.lifecycleBucket,
    })
    if (effBucket !== 'output' && effBucket !== 'final') {
      excludedCount += 1
      continue
    }
    if (
      isInternalWorkingDeliverablePath(item.path) ||
      isArchivedOrSupersededDeliverablePath(item.path, item.filename)
    ) {
      excludedCount += 1
      continue
    }
    if (
      (item.archivedArtifactCount > 0 && item.activeArtifactCount === 0) ||
      item.excludedByArtifactPolicy
    ) {
      excludedCount += 1
      continue
    }
    const family = parseDeliverableVersionFamily(item.filename)
    eligible.push({
      item,
      family,
      isFinal: effBucket === 'final',
    })
  }

  const byFamily = new Map<string, typeof eligible>()
  for (const entry of eligible) {
    const key = `${entry.family.familyKey}::${entry.family.ext}`
    const list = byFamily.get(key)
    if (list) list.push(entry)
    else byFamily.set(key, [entry])
  }

  const winners: typeof eligible = []
  const supersededIds: string[] = []
  for (const group of byFamily.values()) {
    group.sort(compareFamilyCandidatesDesc)
    winners.push(group[0]!)
    for (let i = 1; i < group.length; i += 1) {
      supersededIds.push(group[i]!.item.id)
      excludedCount += 1
    }
  }

  winners.sort((a, b) => {
    if (a.isFinal !== b.isFinal) return a.isFinal ? -1 : 1
    const updDiff = toTimestampMs(b.item.updatedAt) - toTimestampMs(a.item.updatedAt)
    if (updDiff !== 0) return updDiff
    return a.item.filename.localeCompare(b.item.filename, 'zh-CN', { numeric: true })
  })

  return {
    selected: winners.map((w) => w.item),
    supersededIds,
    excludedCount,
  }
}

export function buildLatestBundleDownloadFilename(projectTitle: string): string {
  const safeTitle =
    sanitizeZipEntryName(String(projectTitle || '').trim() || '项目成果', 80)
      .replace(/\.+$/, '')
      .trim() || '项目成果'
  return sanitizeZipEntryName(`${safeTitle}-最新正式送审包.zip`, 160)
}

function resolveZipSubfolder(rawPath: string): string | undefined {
  const clean = normalizePathWithoutAreaPrefix(rawPath)
  const parts = clean ? clean.split('/').filter(Boolean) : []
  if (parts.length <= 1) return undefined
  const dirParts = parts.slice(0, -1)
  while (dirParts.length > 0 && SYNTHETIC_BUNDLE_WRAPPER_SEGMENTS.has(dirParts[0]!.toLowerCase())) {
    dirParts.shift()
  }
  if (dirParts.length === 0) return undefined
  const safe = sanitizeZipFolderName(dirParts.join('/'))
  return safe || undefined
}

export async function resolveLatestDeliverablesBundleForCustomer(
  store: ContainerStore,
  projectId: string,
  expectedAccess: ProjectAccessContext,
): Promise<{
  downloadFilename: string
  entries: ZipPackSourceEntry[]
  limits: ZipPackPolicyLimits
  excludedCount: number
}> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)

  const { rows } = await store.pool.query(
    `SELECT
       sf.id,
       sf.area,
       sf.path,
       sf.filename,
       sf.mime_type,
       sf.bytes,
       sf.sha256,
       sf.storage_rel_path,
       sf.version,
       sf.version_num,
       sf.lifecycle_bucket,
       sf.created_at,
       sf.updated_at,
       COALESCE(SUM(CASE WHEN pa.status = 'active' THEN 1 ELSE 0 END), 0)::int AS active_artifact_count,
       COALESCE(SUM(CASE WHEN pa.status IN ('archived', 'superseded') THEN 1 ELSE 0 END), 0)::int AS archived_artifact_count,
       BOOL_OR(
         pa.status = 'active' AND (
           pa.include_in_pack = FALSE OR pa.kind IN ('companion', 'design_draft')
         )
       ) AS excluded_by_artifact_policy
     FROM sandbox_files sf
     LEFT JOIN project_artifacts pa
       ON pa.project_id = sf.project_id AND pa.file_id = sf.id
     WHERE sf.project_id = $1
       AND sf.area = 'deliverables'
       AND sf.deleted_at IS NULL
       AND sf.purged_at IS NULL
     GROUP BY sf.id
     ORDER BY COALESCE(sf.updated_at, sf.created_at) DESC, sf.created_at DESC, sf.id ASC`,
    [project.id],
  )

  const candidates: LatestDeliverableCandidate[] = rows.map((r) => ({
    id: String(r.id),
    area: String(r.area),
    path: String(r.path),
    filename: String(r.filename),
    mimeType: String(r.mime_type),
    bytes: Math.max(0, Number(r.bytes ?? 0)),
    sha256: String(r.sha256),
    storageRelPath: String(r.storage_rel_path),
    version: r.version ? String(r.version) : null,
    versionNum: Math.max(1, Number(r.version_num ?? 1)),
    lifecycleBucket: r.lifecycle_bucket ? String(r.lifecycle_bucket) : null,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at ?? r.created_at),
    activeArtifactCount: Math.max(0, Number(r.active_artifact_count ?? 0)),
    archivedArtifactCount: Math.max(0, Number(r.archived_artifact_count ?? 0)),
    excludedByArtifactPolicy: Boolean(r.excluded_by_artifact_policy),
  }))

  const { selected, excludedCount } = selectLatestOfficialDeliverables(candidates)
  if (selected.length === 0) {
    throw new HttpError(
      404,
      'empty_latest_deliverables_bundle',
      '当前暂无可打包的最新正式交付文件',
    )
  }

  const artifactCfg = store.artifacts.getConfig()
  const limits: ZipPackPolicyLimits = {
    maxFiles: Math.max(1, artifactCfg.packPolicy.maxFiles || DEFAULT_LATEST_BUNDLE_MAX_FILES),
    maxTotalBytes: resolveEffectivePackMaxBytes(
      artifactCfg.packPolicy.maxTotalBytes || DEFAULT_LATEST_BUNDLE_MAX_BYTES,
    ),
  }

  const entries: ZipPackSourceEntry[] = selected.map((item) => ({
    filename: sanitizeZipEntryName(item.filename),
    folder: resolveZipSubfolder(item.path),
    declaredBytes: item.bytes,
    modifiedAt: item.updatedAt,
    readBytes: () => store.storage.readStoredFile(item.storageRelPath, item.sha256),
  }))

  return {
    downloadFilename: buildLatestBundleDownloadFilename(project.title),
    entries,
    limits,
    excludedCount,
  }
}
