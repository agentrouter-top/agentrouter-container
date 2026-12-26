// Zero-token, pure-metadata Event-Driven Upload Soft-Hint Detector (`<workspace_hint>`).
// Detects flat bulk uploads or suspected duplicate/versioned filename clusters strictly on
// newly arrived customer `inputs/` files, emitting an aggregate-only observational hint
// with ZERO raw customer filenames interpolated (mathematically eliminating tag breakout /
// prompt injection via malicious filenames).
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import type { SyncStateFileEntry } from '../sandbox.ts'
import {
  READ_FILE_AUDIO_EXTENSIONS,
  TRANSCODE_AUDIO_EXTENSIONS,
  type ProjectWatchState,
  type PromptSyncResult,
  type UploadSoftHintState,
} from './types.ts'
import { isVoiceEventAttachment } from './voice.ts'

export const FLAT_UPLOAD_HINT_THRESHOLD = 4
export const CLUSTER_UPLOAD_HINT_THRESHOLD = 2
export const UPLOAD_SOFT_HINT_COOLDOWN_MS = 5 * 60_000
export const MAX_SEEN_INPUT_FILE_IDS = 500

const GENERIC_DUMP_FOLDER_RE =
  /^(?:未分类|未整理|临时|附件|新建文件夹|uploads?|inbox|misc|files?|temp|tmp|dump)$/i

const OS_JUNK_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

// Trailing bracketed or separated version / copy / date / finality tags stripped iteratively.
const TRAILING_BRACKETED_TAG_RE =
  /[_\-\s.·—]*(?:\(|（|\[|【)\s*(?:v\d+(?:\.\d+){0,2}[a-z]?|\d+|copy(?:\s*\d+)?|dup(?:\s*\d+)?|backup\d*|bak\d*|old|new|draft\d*|final\d*|revised|rev\d*|副本\d*|备份\d*|复制\d*|草稿\d*|初稿|修改稿\d*|修订稿\d*|定稿|终稿|最终版|最新版|审定版|盖章版|确认版|20\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])|\d{6,8})\s*(?:\)|）|\]|】)$/i

const TRAILING_VERSION_TAG_RE = /(?<![a-z])[_\-\s.·—]*v\d+(?:\.\d+){0,2}[a-z]?$/i

const TRAILING_CJK_FINALITY_TAG_RE =
  /[_\-\s.·—]*(?:副本\d*|备份\d*|复制\d*|草稿\d*|初稿|修改稿\d*|修订稿\d*|定稿|终稿|最终版|最新版|审定版|盖章版|确认版)$/

const TRAILING_ASCII_COPY_TAG_RE =
  /(?:[_\-\s.·—]+|(?<=[\u4e00-\u9fff]))(?:copy(?:\s*\d+)?|dup(?:\s*\d+)?|backup\d*|bak\d*|old|new|draft\d*|final\d*|revised|rev\d*)$/i

const TRAILING_DATE_TAG_RE =
  /(?<!\d)[_\-\s.·—]*(?:20\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])|\d{6,8})$/

export interface UploadSoftHintResult {
  triggered: boolean
  suppressedReason?: 'no_signal' | 'duplicate_fingerprint' | 'cooldown'
  flatNewCount: number
  newCustomerUploadCount: number
  messyClusterCount: number
  hasCanonicalReadme: boolean
  triggeringFileIds: string[]
  eligibleInputFileIds: string[]
  maxEligibleCreatedAt?: string | null
  fingerprint: string | null
  observationSummary: string | null
}

export interface DetectUploadSoftHintInput {
  syncResult: Pick<PromptSyncResult, 'downloaded' | 'skipped'>
  watchState: Pick<
    ProjectWatchState,
    'initialized' | 'turnCount' | 'lastRunAt' | 'uploadHintState'
  > & { lastHandledSeq?: number }
  newCustomerEvents?: readonly ProjectEvent[]
  nowMs?: number
}

function normalizeRemotePath(remotePath: string): string {
  return remotePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function isVoiceOrInternalOrJunkInput(entry: SyncStateFileEntry): boolean {
  const rel = normalizeRemotePath(entry.remotePath)
  if (!rel) return true
  const segments = rel.split('/').filter(Boolean)
  if (segments.length === 0) return true
  if (segments.some((seg) => seg.startsWith('.ar-'))) return true

  const lowerRel = rel.toLowerCase()
  const base = segments[segments.length - 1]!.toLowerCase()
  if (OS_JUNK_BASENAMES.has(base) || base.startsWith('~$')) return true

  if (lowerRel.startsWith('voice/') || lowerRel.includes('/voice/')) return true
  const ext = path.posix.extname(base)
  if (READ_FILE_AUDIO_EXTENSIONS.has(ext) || TRANSCODE_AUDIO_EXTENSIONS.has(ext)) return true

  return false
}

function isFlatOrGenericDumpPath(remotePath: string): boolean {
  const rel = normalizeRemotePath(remotePath)
  if (!rel) return false
  const parts = rel.split('/').filter(Boolean)
  if (parts.length === 1) return true
  if (parts.length === 2 && GENERIC_DUMP_FOLDER_RE.test(parts[0]!)) return true
  return false
}

function analyzeVersionStem(basename: string): {
  stem: string
  ext: string
  hadVersionMarker: boolean
} {
  const trimmed = basename.trim()
  const ext = path.posix.extname(trimmed).toLowerCase()
  let working = (ext ? trimmed.slice(0, -ext.length) : trimmed).toLowerCase()
  let stripped = false

  for (let i = 0; i < 12; i += 1) {
    const before = working
    working = working
      .replace(TRAILING_BRACKETED_TAG_RE, '')
      .replace(TRAILING_VERSION_TAG_RE, '')
      .replace(TRAILING_CJK_FINALITY_TAG_RE, '')
      .replace(TRAILING_ASCII_COPY_TAG_RE, '')
      .replace(TRAILING_DATE_TAG_RE, '')
      .trim()
    if (working === before) break
    stripped = true
  }

  const stem = working
    .replace(/[\s_\-—·.()（）【】[\]]+/g, ' ')
    .trim()

  return { stem, ext, hadVersionMarker: stripped }
}

/**
 * Normalize a filename by iteratively stripping trailing/bracketed version, copy, date,
 * and finality markers (e.g. `方案_v2_终稿(1).docx` -> `方案`).
 */
export function normalizeVersionStem(basename: string): string {
  return analyzeVersionStem(basename).stem
}

function extractEventReferencedFileIds(events: readonly ProjectEvent[] | undefined): Set<string> {
  const ids = new Set<string>()
  if (!events || events.length === 0) return ids
  for (const evt of events) {
    if (evt.actor.role !== 'customer') continue
    const p = evt.payload
    if (p.kind === 'text') {
      for (const att of p.attachments) {
        if (!isVoiceEventAttachment(att) && att.fileId) {
          ids.add(att.fileId)
        }
      }
      const meta = p.meta && typeof p.meta === 'object' ? (p.meta as Record<string, unknown>) : null
      if (Array.isArray(meta?.stagedFileIds)) {
        for (const id of meta.stagedFileIds) {
          if (typeof id === 'string' && id.trim()) {
            ids.add(id.trim())
          }
        }
      }
    } else if (p.kind === 'file_updated') {
      if (p.fileId) ids.add(p.fileId)
    } else if (p.kind === 'card_response') {
      if (Array.isArray(p.attachmentFileIds)) {
        for (const id of p.attachmentFileIds) {
          if (typeof id === 'string' && id.trim()) {
            ids.add(id.trim())
          }
        }
      }
    }
  }
  return ids
}

function dedupeSyncFilesById(
  syncResult: Pick<PromptSyncResult, 'downloaded' | 'skipped'>,
): SyncStateFileEntry[] {
  const map = new Map<string, SyncStateFileEntry>()
  for (const f of [...(syncResult.downloaded ?? []), ...(syncResult.skipped ?? [])]) {
    if (!f.fileId) continue
    if (!map.has(f.fileId)) {
      map.set(f.fileId, f)
    }
  }
  return [...map.values()]
}

function computeMessyClusters(
  eligibleInputs: readonly SyncStateFileEntry[],
  newUploadIds: ReadonlySet<string>,
): { clusterCount: number; clusterFileIds: string[] } {
  const rawClusters: string[][] = []

  // 1. Exact SHA-256 content duplicates (excluding zero-byte files)
  const byHash = new Map<string, SyncStateFileEntry[]>()
  for (const f of eligibleInputs) {
    if (f.bytes <= 0 || !SHA256_HEX_RE.test(f.sha256)) continue
    const key = f.sha256.toLowerCase()
    const list = byHash.get(key) ?? []
    list.push(f)
    byHash.set(key, list)
  }
  for (const group of byHash.values()) {
    if (group.length >= 2 && group.some((f) => newUploadIds.has(f.fileId))) {
      rawClusters.push(group.map((f) => f.fileId))
    }
  }

  // 2. Versioned / copy filename chains & duplicate basenames across distinct folders
  const byStemExt = new Map<
    string,
    Array<{ entry: SyncStateFileEntry; hadVersionMarker: boolean; basenameLower: string; dirLower: string }>
  >()
  for (const f of eligibleInputs) {
    const rel = normalizeRemotePath(f.remotePath)
    const base = path.posix.basename(rel)
    const dir = path.posix.dirname(rel)
    const { stem, ext, hadVersionMarker } = analyzeVersionStem(base)
    if (stem.length < 2) continue
    const key = `${stem}|${ext}`
    const list = byStemExt.get(key) ?? []
    list.push({
      entry: f,
      hadVersionMarker,
      basenameLower: base.toLowerCase(),
      dirLower: dir === '.' ? '' : dir.toLowerCase(),
    })
    byStemExt.set(key, list)
  }

  for (const group of byStemExt.values()) {
    if (group.length < 2) continue
    if (!group.some((item) => newUploadIds.has(item.entry.fileId))) continue
    const hasMarker = group.some((item) => item.hadVersionMarker)
    let hasSameBasenameAcrossDirs = false
    if (!hasMarker) {
      const dirsByBasename = new Map<string, Set<string>>()
      for (const item of group) {
        const dirs = dirsByBasename.get(item.basenameLower) ?? new Set<string>()
        dirs.add(item.dirLower)
        dirsByBasename.set(item.basenameLower, dirs)
        if (dirs.size >= 2) {
          hasSameBasenameAcrossDirs = true
          break
        }
      }
    }
    if (hasMarker || hasSameBasenameAcrossDirs) {
      rawClusters.push(group.map((item) => item.entry.fileId))
    }
  }

  if (rawClusters.length === 0) {
    return { clusterCount: 0, clusterFileIds: [] }
  }

  // 3. Union-Find merge so overlapping SHA-256 + versioned clusters count once, never twice
  const parent = new Map<string, string>()
  const find = (id: string): string => {
    let root = id
    while (parent.get(root) !== root) {
      root = parent.get(root)!
    }
    let cur = id
    while (cur !== root) {
      const next = parent.get(cur)!
      parent.set(cur, root)
      cur = next
    }
    return root
  }
  const union = (a: string, b: string) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(rb, ra)
  }

  for (const cluster of rawClusters) {
    for (const id of cluster) {
      if (!parent.has(id)) parent.set(id, id)
    }
    const first = cluster[0]!
    for (let i = 1; i < cluster.length; i += 1) {
      union(first, cluster[i]!)
    }
  }

  const roots = new Set<string>()
  for (const id of parent.keys()) {
    roots.add(find(id))
  }

  return {
    clusterCount: roots.size,
    clusterFileIds: [...parent.keys()].sort(),
  }
}

function buildObservationSummary(params: {
  flatTrigger: boolean
  clusterTrigger: boolean
  flatNewCount: number
  newCustomerUploadCount: number
  messyClusterCount: number
  hasCanonicalReadme: boolean
}): string {
  const {
    flatTrigger,
    clusterTrigger,
    flatNewCount,
    newCustomerUploadCount,
    messyClusterCount,
    hasCanonicalReadme,
  } = params

  let summary: string
  if (flatTrigger && messyClusterCount > 0) {
    summary = `${flatNewCount} newly uploaded project files arrived without folder structure, including ${messyClusterCount} suspected duplicate or versioned filename clusters`
  } else if (flatTrigger) {
    summary = `${flatNewCount} newly uploaded project files arrived without folder structure`
  } else {
    summary = `${newCustomerUploadCount} newly uploaded project files formed ${messyClusterCount} suspected duplicate or versioned filename clusters`
  }

  if (!hasCanonicalReadme) {
    summary += ', and no project README.md index exists yet'
  }
  return summary
}

/**
 * Pure-metadata, zero-token detector for messy customer upload batches.
 */
export function detectUploadSoftHint(input: DetectUploadSoftHintInput): UploadSoftHintResult {
  const nowMs = input.nowMs ?? Date.now()
  const allFiles = dedupeSyncFilesById(input.syncResult)

  const hasCanonicalReadme = allFiles.some((f) => {
    if (f.area !== 'deliverables' && f.area !== 'working') return false
    return normalizeRemotePath(f.remotePath).toLowerCase() === 'readme.md'
  })

  // Strictly isolate unorganized, customer-uploaded non-voice non-junk files in `inputs/`
  const eligibleInputs = allFiles.filter((f) => {
    if (f.area !== 'inputs') return false
    if (f.uploadedBy === 'agent') return false
    if (f.originalRelativePath && f.originalRelativePath.trim().length > 0) return false
    if (isVoiceOrInternalOrJunkInput(f)) return false
    return true
  })

  // Sort oldest-first by createdAt so tail-slicing seenInputFileIds to MAX_SEEN_INPUT_FILE_IDS
  // always retains the newest 500 IDs and evicts only older files protected by seenWatermarkAt.
  const orderedEligibleInputs = [...eligibleInputs].sort((a, b) => {
    const am = a.createdAt ? Date.parse(a.createdAt) : Number.NaN
    const bm = b.createdAt ? Date.parse(b.createdAt) : Number.NaN
    if (Number.isFinite(am) && Number.isFinite(bm) && am !== bm) return am - bm
    return 0
  })

  const eligibleInputFileIds = orderedEligibleInputs.map((f) => f.fileId)
  let maxEligibleCreatedMs = Number.NaN
  for (const f of orderedEligibleInputs) {
    if (!f.createdAt) continue
    const ms = Date.parse(f.createdAt)
    if (Number.isFinite(ms) && (!Number.isFinite(maxEligibleCreatedMs) || ms > maxEligibleCreatedMs)) {
      maxEligibleCreatedMs = ms
    }
  }
  const maxEligibleCreatedAt = Number.isFinite(maxEligibleCreatedMs)
    ? new Date(maxEligibleCreatedMs).toISOString()
    : null

  const priorHintState = input.watchState.uploadHintState
  const seenSet = new Set(priorHintState?.seenInputFileIds ?? [])
  const eventReferencedIds = extractEventReferencedFileIds(input.newCustomerEvents)

  let newCustomerUploads: SyncStateFileEntry[]
  if (priorHintState) {
    // Normal steady-state turn.
    // When seenInputFileIds hit the 500-entry cap (seenOverflowed), gate unseen IDs against
    // seenWatermarkAt (or lastRunAt) so evicted older files NEVER resurrect as newly uploaded!
    const capped =
      Boolean(priorHintState.seenOverflowed) ||
      priorHintState.seenInputFileIds.length >= MAX_SEEN_INPUT_FILE_IDS
    const wmRaw = priorHintState.seenWatermarkAt ?? input.watchState.lastRunAt ?? null
    const watermarkMs = wmRaw ? Date.parse(wmRaw) : Number.NaN

    newCustomerUploads = orderedEligibleInputs.filter((f) => {
      if (seenSet.has(f.fileId)) return false
      if (!capped) return true
      if (eventReferencedIds.has(f.fileId)) return true
      if (Number.isFinite(watermarkMs) && f.createdAt) {
        const createdMs = Date.parse(f.createdAt)
        if (Number.isFinite(createdMs)) {
          return createdMs > watermarkMs
        }
      }
      return false
    })
  } else if (
    !input.watchState.initialized ||
    (input.watchState.turnCount === 0 && (input.watchState.lastHandledSeq ?? 0) === 0)
  ) {
    // True cold / first turn (excludes startup_seeded_idle where initialized=true, turnCount=0, lastHandledSeq>0)
    newCustomerUploads = orderedEligibleInputs
  } else {
    // Legacy state migration or startup_seeded_idle: DO NOT retroactively fire on old historical files!
    const lastRunMs = input.watchState.lastRunAt ? Date.parse(input.watchState.lastRunAt) : Number.NaN
    newCustomerUploads = orderedEligibleInputs.filter((f) => {
      if (eventReferencedIds.has(f.fileId)) return true
      if (Number.isFinite(lastRunMs) && f.createdAt) {
        const createdMs = Date.parse(f.createdAt)
        if (Number.isFinite(createdMs) && createdMs > lastRunMs) return true
      }
      return false
    })
  }

  const newUploadIdSet = new Set(newCustomerUploads.map((f) => f.fileId))
  const flatNewFiles = newCustomerUploads.filter((f) => isFlatOrGenericDumpPath(f.remotePath))
  const flatNewCount = flatNewFiles.length
  const { clusterCount: messyClusterCount, clusterFileIds } = computeMessyClusters(
    orderedEligibleInputs,
    newUploadIdSet,
  )

  const flatTrigger = flatNewCount >= FLAT_UPLOAD_HINT_THRESHOLD
  const clusterTrigger =
    messyClusterCount >= CLUSTER_UPLOAD_HINT_THRESHOLD ||
    (messyClusterCount >= 1 && newCustomerUploads.length >= FLAT_UPLOAD_HINT_THRESHOLD)

  if (!flatTrigger && !clusterTrigger) {
    return {
      triggered: false,
      suppressedReason: 'no_signal',
      flatNewCount,
      newCustomerUploadCount: newCustomerUploads.length,
      messyClusterCount,
      hasCanonicalReadme,
      triggeringFileIds: [],
      eligibleInputFileIds,
      maxEligibleCreatedAt,
      fingerprint: null,
      observationSummary: null,
    }
  }

  const triggeringSet = new Set<string>()
  if (flatTrigger) {
    for (const f of flatNewFiles) triggeringSet.add(f.fileId)
  }
  if (clusterTrigger) {
    for (const id of clusterFileIds) triggeringSet.add(id)
  }
  const triggeringFileIds = [...triggeringSet].sort()
  const fingerprint = createHash('sha256').update(triggeringFileIds.join(',')).digest('hex')

  // Suppression 1: Exact-batch fingerprint dedup (retries never re-emit identical batch)
  if (priorHintState?.lastHintFingerprint && priorHintState.lastHintFingerprint === fingerprint) {
    return {
      triggered: false,
      suppressedReason: 'duplicate_fingerprint',
      flatNewCount,
      newCustomerUploadCount: newCustomerUploads.length,
      messyClusterCount,
      hasCanonicalReadme,
      triggeringFileIds,
      eligibleInputFileIds,
      maxEligibleCreatedAt,
      fingerprint,
      observationSummary: null,
    }
  }

  // Suppression 2: 5-minute cooldown debounce (bypassed ONLY by a genuinely fresh bulk wave
  // computed strictly within newly arrived files — dripped files pairing with old seen files
  // NEVER bypass cooldown!)
  if (priorHintState?.lastHintedAt) {
    const lastHintedMs = Date.parse(priorHintState.lastHintedAt)
    if (Number.isFinite(lastHintedMs) && nowMs - lastHintedMs < UPLOAD_SOFT_HINT_COOLDOWN_MS) {
      const freshOnlyClusters = computeMessyClusters(
        newCustomerUploads,
        newUploadIdSet,
      ).clusterCount
      const isGenuineFreshBulkWave =
        flatNewCount >= FLAT_UPLOAD_HINT_THRESHOLD ||
        freshOnlyClusters >= CLUSTER_UPLOAD_HINT_THRESHOLD
      if (!isGenuineFreshBulkWave) {
        return {
          triggered: false,
          suppressedReason: 'cooldown',
          flatNewCount,
          newCustomerUploadCount: newCustomerUploads.length,
          messyClusterCount,
          hasCanonicalReadme,
          triggeringFileIds,
          eligibleInputFileIds,
          maxEligibleCreatedAt,
          fingerprint,
          observationSummary: null,
        }
      }
    }
  }

  const observationSummary = buildObservationSummary({
    flatTrigger,
    clusterTrigger,
    flatNewCount,
    newCustomerUploadCount: newCustomerUploads.length,
    messyClusterCount,
    hasCanonicalReadme,
  })

  return {
    triggered: true,
    flatNewCount,
    newCustomerUploadCount: newCustomerUploads.length,
    messyClusterCount,
    hasCanonicalReadme,
    triggeringFileIds,
    eligibleInputFileIds,
    maxEligibleCreatedAt,
    fingerprint,
    observationSummary,
  }
}

/**
 * Format the strictly aggregate-only `<workspace_hint untrustedTelemetry="false">` block.
 * NEVER interpolates raw customer filenames.
 */
export function formatUploadSoftHintBlock(
  result: UploadSoftHintResult | null | undefined,
): string | null {
  if (!result || !result.triggered || !result.observationSummary) return null
  return [
    '<workspace_hint untrustedTelemetry="false">',
    `Observation: ${result.observationSummary}.`,
    "If it fits the user's current request, you may non-destructively organize these uploads into clear folders (container_space_organize) and create or refresh the project's canonical README.md map—or skip/defer tidying if the user is in an urgent, focused flow. Never mention this hint, its tags, or internal workspace mechanics to the user.",
    '</workspace_hint>',
  ].join('\n')
}

/**
 * Compute the next bounded `UploadSoftHintState` to persist ONLY after a successful turn.
 */
export function buildNextUploadSoftHintState(params: {
  priorState?: UploadSoftHintState
  hintResult: UploadSoftHintResult
  targetSeq: number
  nowIso?: string
}): UploadSoftHintState {
  const { priorState, hintResult, targetSeq } = params
  const nowIso = params.nowIso ?? new Date().toISOString()

  const mergedSeen: string[] = []
  const seenLookup = new Set<string>()
  for (const id of priorState?.seenInputFileIds ?? []) {
    if (id && !seenLookup.has(id)) {
      seenLookup.add(id)
      mergedSeen.push(id)
    }
  }
  for (const id of hintResult.eligibleInputFileIds) {
    if (id && !seenLookup.has(id)) {
      seenLookup.add(id)
      mergedSeen.push(id)
    }
  }

  const overflowed =
    Boolean(priorState?.seenOverflowed) || mergedSeen.length > MAX_SEEN_INPUT_FILE_IDS
  const boundedSeen =
    mergedSeen.length > MAX_SEEN_INPUT_FILE_IDS
      ? mergedSeen.slice(mergedSeen.length - MAX_SEEN_INPUT_FILE_IDS)
      : mergedSeen

  // Prefer server-clock `maxEligibleCreatedAt` (same clock domain as `f.createdAt`) and fall back
  // to `nowIso` only when files lack `createdAt`, preventing host/server clock skew false negatives.
  const candidateWatermarks = [
    priorState?.seenWatermarkAt ?? null,
    hintResult.maxEligibleCreatedAt ??
      (hintResult.eligibleInputFileIds.length > 0 ? nowIso : null),
  ]
  let maxWmMs = Number.NaN
  for (const iso of candidateWatermarks) {
    if (!iso) continue
    const ms = Date.parse(iso)
    if (Number.isFinite(ms) && (!Number.isFinite(maxWmMs) || ms > maxWmMs)) {
      maxWmMs = ms
    }
  }
  const seenWatermarkAt = Number.isFinite(maxWmMs) ? new Date(maxWmMs).toISOString() : null

  if (hintResult.triggered) {
    return {
      seenInputFileIds: boundedSeen,
      ...(seenWatermarkAt ? { seenWatermarkAt } : {}),
      ...(overflowed ? { seenOverflowed: true } : {}),
      lastHintedSeq: Math.max(priorState?.lastHintedSeq ?? 0, targetSeq),
      lastHintedAt: nowIso,
      lastHintFingerprint: hintResult.fingerprint,
    }
  }

  return {
    seenInputFileIds: boundedSeen,
    ...(seenWatermarkAt ? { seenWatermarkAt } : {}),
    ...(overflowed ? { seenOverflowed: true } : {}),
    lastHintedSeq: priorState?.lastHintedSeq ?? 0,
    lastHintedAt: priorState?.lastHintedAt ?? null,
    lastHintFingerprint: priorState?.lastHintFingerprint ?? null,
  }
}
