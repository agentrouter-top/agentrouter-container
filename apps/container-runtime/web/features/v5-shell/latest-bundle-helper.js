// Active Official Latest-Version Deliverable Classifier & 1-Click ZIP Bundle Client.
// Mirrors `server/domains/projects/latest-deliverables-bundle.ts` 1:1 so the left directory tree,
// deliverable_bundle cards, and backend `/deliverables/latest-bundle.zip` always agree on what is
// active latest official vs archived/superseded history.
// Pure safe DOM & standard Fetch — zero raw HTML sinks, zero blocking dialogs, zero jargon.

import {
  INTERNAL_PROCESS_DIR_LABELS,
  classifyProjectFileBucket,
  getEffectiveUpdatedMs,
  isHiddenProjectFile,
  isPinnedReadmeFile,
  stripAreaPrefix,
} from './tree-taxonomy.js'

const INTERNAL_EXCLUDED_SEGMENTS = new Set([
  ...Object.keys(INTERNAL_PROCESS_DIR_LABELS),
  'working',
  'design',
  'inputs',
])

const ARCHIVED_DIR_SEGMENTS = new Set([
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

const TRAILING_STATUS_SUFFIX_RE =
  /(?:[_\-\s.·（(]+(?:终稿|终版|定稿|签审版|盖章版|正式版|送审版|初稿|修订稿|草稿|final|draft)[）)]*)+$/i

const TRAILING_VERSION_RE =
  /(?:[_\-\s.·（(]+)(?:v|ver|version|rev|r)[._\-\s]*(\d+(?:\.\d+)*)(?:[）)]*)$|(?:[_\-\s.·（(]+)第?(\d+(?:\.\d+)*)版(?:[）)]*)$/i

export function isInternalWorkingDeliverablePath(rawPath) {
  const clean = stripAreaPrefix(rawPath || '')
  if (!clean) return false
  const segments = clean.split('/').filter(Boolean)
  if (segments.length <= 1) return false
  return segments
    .slice(0, -1)
    .some((seg) => INTERNAL_EXCLUDED_SEGMENTS.has(seg.trim().toLowerCase()))
}

export function isArchivedHistoryFolderName(rawName, rawPath = '') {
  const candidates = []
  if (rawName) candidates.push(String(rawName).trim())
  const cleanPath = stripAreaPrefix(rawPath || '')
  if (cleanPath) {
    for (const seg of cleanPath.split('/').filter(Boolean)) {
      candidates.push(seg.trim())
    }
  }
  for (const seg of candidates) {
    if (!seg) continue
    const lower = seg.toLowerCase()
    if (ARCHIVED_DIR_SEGMENTS.has(lower) || ARCHIVED_DIR_SEGMENTS.has(seg)) return true
    if (ARCHIVED_DIR_PREFIX_RE.test(seg)) return true
  }
  return false
}

export function isArchivedOrSupersededDeliverablePath(rawPath, filename = '') {
  const clean = stripAreaPrefix(rawPath || '')
  const segments = clean ? clean.split('/').filter(Boolean) : []
  const dirSegments = segments.length > 1 ? segments.slice(0, -1) : []
  for (const seg of dirSegments) {
    if (isArchivedHistoryFolderName(seg)) return true
  }
  const leaf = String(filename || segments[segments.length - 1] || '').trim()
  if (!leaf) return false
  const dot = leaf.lastIndexOf('.')
  const stem = dot > 0 ? leaf.slice(0, dot) : leaf
  return ARCHIVED_FILENAME_TOKEN_RE.test(stem)
}

export function parseDeliverableVersionFamily(filename) {
  const clean = String(filename || '').normalize('NFC').trim()
  const dot = clean.lastIndexOf('.')
  const ext = dot > 0 ? clean.slice(dot).toLowerCase() : ''
  const rawStem = dot > 0 ? clean.slice(0, dot) : clean

  let workingStem = rawStem.trim()
  let versionTuple = null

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

function compareVersionTuples(a, b) {
  if (!a || !b) return 0
  const maxLen = Math.max(a.length, b.length)
  for (let i = 0; i < maxLen; i += 1) {
    const av = a[i] ?? 0
    const bv = b[i] ?? 0
    if (av !== bv) return av - bv
  }
  return 0
}

function compareFamilyCandidatesDesc(a, b) {
  if (a.family.versionTuple && b.family.versionTuple) {
    const cmp = compareVersionTuples(b.family.versionTuple, a.family.versionTuple)
    if (cmp !== 0) return cmp
  }
  if (a.isFinal !== b.isFinal) return a.isFinal ? -1 : 1
  const verDiff = (Number(b.file.versionNum || 1) || 1) - (Number(a.file.versionNum || 1) || 1)
  if (verDiff !== 0) return verDiff
  const updDiff = getEffectiveUpdatedMs(b.file) - getEffectiveUpdatedMs(a.file)
  if (updDiff !== 0) return updDiff
  const creDiff = (Date.parse(b.file.createdAt || '') || 0) - (Date.parse(a.file.createdAt || '') || 0)
  if (creDiff !== 0) return creDiff
  if (a.family.hasExplicitVersion !== b.family.hasExplicitVersion) {
    return a.family.hasExplicitVersion ? -1 : 1
  }
  return String(a.file.id || '').localeCompare(String(b.file.id || ''))
}

/**
 * Computes active official latest-version deliverables vs archived/superseded deliverables
 * from the active project's files and optional artifact registry list.
 */
export function computeLatestDeliverableState(files = [], artifacts = []) {
  const activeArtifactsByFile = new Map()
  const archivedOnlyFiles = new Set()
  const excludedByArtifactPolicyFiles = new Set()

  if (Array.isArray(artifacts)) {
    const hasActive = new Set()
    const hasArchived = new Set()
    for (const art of artifacts) {
      if (!art || !art.fileId) continue
      const fid = String(art.fileId)
      if (art.status === 'active') {
        hasActive.add(fid)
        activeArtifactsByFile.set(fid, art)
        if (art.includeInPack === false || art.kind === 'companion' || art.kind === 'design_draft') {
          excludedByArtifactPolicyFiles.add(fid)
        }
      } else if (art.status === 'archived' || art.status === 'superseded') {
        hasArchived.add(fid)
      }
    }
    for (const fid of hasArchived) {
      if (!hasActive.has(fid)) archivedOnlyFiles.add(fid)
    }
  }

  const eligible = []
  const supersededFileIds = new Set()
  let totalDeliverablesCount = 0

  for (const f of Array.isArray(files) ? files : []) {
    if (!f || !f.id || f.deletedAt || f.purgedAt) continue
    if (f.area !== 'deliverables') continue
    if (isHiddenProjectFile(f) || isPinnedReadmeFile(f)) continue

    totalDeliverablesCount += 1
    const bucket = classifyProjectFileBucket(f)
    if (bucket !== 'output' && bucket !== 'final') continue
    if (isInternalWorkingDeliverablePath(f.path)) continue

    const isArchivedOrExcluded =
      isArchivedOrSupersededDeliverablePath(f.path, f.filename) ||
      archivedOnlyFiles.has(f.id) ||
      excludedByArtifactPolicyFiles.has(f.id)

    if (isArchivedOrExcluded) {
      supersededFileIds.add(f.id)
      continue
    }

    const family = parseDeliverableVersionFamily(f.filename || String(f.path || '').split('/').pop() || '')
    eligible.push({
      file: f,
      family,
      isFinal: bucket === 'final',
    })
  }

  const byFamily = new Map()
  for (const entry of eligible) {
    const key = `${entry.family.familyKey}::${entry.family.ext}`
    const list = byFamily.get(key)
    if (list) list.push(entry)
    else byFamily.set(key, [entry])
  }

  const latestFiles = []
  const latestFileIds = new Set()

  for (const group of byFamily.values()) {
    group.sort(compareFamilyCandidatesDesc)
    const winner = group[0]
    latestFiles.push(winner.file)
    latestFileIds.add(winner.file.id)
    for (let i = 1; i < group.length; i += 1) {
      supersededFileIds.add(group[i].file.id)
    }
  }

  latestFiles.sort((a, b) => getEffectiveUpdatedMs(b) - getEffectiveUpdatedMs(a))

  return {
    latestFileIds,
    latestFiles,
    supersededFileIds,
    totalDeliverablesCount,
  }
}

/**
 * Checks whether a `deliverable_bundle` card event is the latest `deliverable_bundle` in the timeline.
 */
export function isLatestDeliverableBundleEvent(events = [], cardId = '', eventSeq = null) {
  const list = Array.isArray(events) ? events : []
  let latestCardId = ''
  let latestSeq = -Infinity

  for (let i = 0; i < list.length; i += 1) {
    const evt = list[i]
    const p = evt?.payload
    if (!p || p.kind !== 'card' || p.card?.type !== 'deliverable_bundle') continue
    const seq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : i
    if (seq >= latestSeq) {
      latestSeq = seq
      latestCardId = String(p.cardId || evt.id || '')
    }
  }

  if (!latestCardId && latestSeq === -Infinity) return true
  if (cardId && latestCardId) return String(cardId) === latestCardId
  if (eventSeq !== null && eventSeq !== undefined && Number.isFinite(Number(eventSeq))) {
    return Number(eventSeq) >= latestSeq
  }
  return true
}

export function buildLatestBundleZipUrl(projectId) {
  return `/api/container/v1/projects/${encodeURIComponent(String(projectId || ''))}/deliverables/latest-bundle.zip`
}

export function parseBundleZipFilename(headerValue, fallback = '最新正式送审包.zip') {
  const raw = String(headerValue || '').trim()
  if (!raw) return fallback
  const starMatch = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i)
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''))
      const clean = decoded.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
      if (clean) return clean
    } catch {
      // fall through
    }
  }
  const plainMatch = raw.match(/filename\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^;\r\n]+))/i)
  const candidate = (plainMatch?.[1] || plainMatch?.[2] || plainMatch?.[3] || '').trim()
  if (candidate) {
    const clean = candidate.replace(/[/\\:*?"<>|\r\n]+/g, '_').trim()
    if (clean) return clean
  }
  return fallback
}

export async function downloadLatestDeliverablesBundle(
  projectId,
  {
    fetchImpl = null,
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    onShowToast = null,
    fallbackFilename = '最新正式送审包.zip',
  } = {},
) {
  const pid = String(projectId || '').trim()
  if (!pid) {
    const err = new Error('当前暂无可打包的工程项目')
    onShowToast?.(err.message, 'warn')
    throw err
  }
  const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fn) {
    const err = new Error('当前环境暂不支持下载')
    onShowToast?.(err.message, 'warn')
    throw err
  }

  const url = buildLatestBundleZipUrl(pid)
  const res = await fn(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
  const ct = res.headers?.get?.('content-type') || ''
  if (!res.ok) {
    let msg = `打包下载失败 (${res.status})`
    if (ct.includes('application/json')) {
      const data = await res.json().catch(() => null)
      const m = data?.error?.message || data?.message
      if (typeof m === 'string' && m.trim()) msg = m.trim()
    }
    const err = new Error(msg)
    err.status = res.status
    onShowToast?.(msg, 'warn', 3600)
    throw err
  }

  const filename = parseBundleZipFilename(res.headers?.get?.('content-disposition'), fallbackFilename)
  const fileCount = Number(res.headers?.get?.('x-pack-file-count') || 0) || 0
  const blob =
    typeof res.blob === 'function'
      ? await res.blob()
      : new Blob([await res.arrayBuffer()], { type: 'application/zip' })

  const urlApi = win?.URL || (typeof URL !== 'undefined' ? URL : null)
  if (doc && urlApi && typeof urlApi.createObjectURL === 'function') {
    const objectUrl = urlApi.createObjectURL(blob)
    const link = doc.createElement('a')
    link.href = objectUrl
    link.download = filename
    link.rel = 'noopener noreferrer'
    link.style.display = 'none'
    doc.body?.appendChild?.(link)
    link.click?.()
    link.remove?.()
    setTimeout(() => {
      try {
        urlApi.revokeObjectURL?.(objectUrl)
      } catch {
        // ignore
      }
    }, 1500)
  }

  const countText = fileCount > 0 ? `${fileCount} 份最新定稿` : '最新正式送审包'
  onShowToast?.(`已打包下载 ${countText}（${filename}）`, 'ok', 3200)
  return { blob, filename, fileCount, url }
}

/**
 * Resolves latest-official / superseded-history status for a repo file tree leaf.
 */
export function resolveRepoLeafLatestFlags(fileId, latestState, insideArchived = false) {
  const isLatestOfficial = Boolean(!insideArchived && latestState?.latestFileIds?.has?.(fileId))
  const isSupersededHistory = Boolean(
    !isLatestOfficial && (insideArchived || latestState?.supersededFileIds?.has?.(fileId)),
  )
  return { isLatestOfficial, isSupersededHistory }
}

/**
 * Builds the solid-porcelain latest-deliverables bundle bar above repo deliverables in the left rail.
 */
export function createRailLatestBundleBar({
  doc,
  h,
  repoId,
  repoTitle,
  latestCount,
  isBusy = false,
  onSetBusy = null,
  fetchImpl = null,
  win = null,
  onShowToast = null,
}) {
  return h('div', { class: 'v5-rail-latest-bundle-bar', dataset: { testid: 'rail-latest-bundle-bar' } }, [
    h('div', { class: 'v5-rail-latest-bundle-meta' }, [
      h('span', { class: 'v5-tree-latest-pill', text: '最新定稿' }, [], doc),
      h('span', { class: 'v5-rail-latest-bundle-cnt', text: `${latestCount} 份送审就绪` }, [], doc),
    ], doc),
    h('button', {
      id: 'v5-rail-latest-bundle-btn',
      type: 'button',
      class: 'v5-rail-latest-bundle-btn',
      disabled: isBusy,
      dataset: { action: 'download-latest-bundle', projectId: repoId },
      text: isBusy ? '正在打包…' : '一键打包下载最新送审包',
      on: {
        click: (e) => {
          e.stopPropagation?.()
          if (isBusy) return
          onSetBusy?.(true)
          void downloadLatestDeliverablesBundle(repoId, {
            fetchImpl,
            doc,
            win,
            onShowToast,
            fallbackFilename: `${repoTitle || '项目'}-最新正式送审包.zip`,
          })
            .catch(() => {})
            .finally(() => onSetBusy?.(false))
        },
      },
    }, [], doc),
  ], doc)
}
