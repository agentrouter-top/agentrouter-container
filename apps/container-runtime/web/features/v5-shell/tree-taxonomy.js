// Deterministic 4-Bucket Lifecycle File-Tree Taxonomy & Localization Engine (CONTRACT.md §2).
// Mirrors server `tree-taxonomy.ts` field-for-field so zero raw English internal working directories
// ever leak to repo root, README.md remains pinned, and raw canonical paths remain intact for APIs.

export const LIFECYCLE_BUCKETS = Object.freeze(['input', 'process', 'output', 'final'])

export const LIFECYCLE_BUCKET_META = Object.freeze({
  input: Object.freeze({
    key: 'input',
    label: '输入材料',
    defaultExpanded: true,
    area: 'inputs',
  }),
  process: Object.freeze({
    key: 'process',
    label: '过程性材料',
    defaultExpanded: false,
    area: 'working',
  }),
  output: Object.freeze({
    key: 'output',
    label: '输出材料',
    defaultExpanded: true,
    area: 'deliverables',
  }),
  final: Object.freeze({
    key: 'final',
    label: '最终材料',
    defaultExpanded: true,
    area: 'deliverables',
  }),
})

export const INTERNAL_PROCESS_DIR_LABELS = Object.freeze({
  '00-facts': '共享事实基线',
  '01-governance': '治理与合规基线',
  '01-specs': '规范与评分约束',
  '02-domain': '领域知识底稿',
  '02-modules': '章节模块源码',
  '03-reviews': '审校与质检记录',
  '04-build': '文档构建中间产物',
  'doc-engineering': '文档工程配置',
  specialists: '协同专家过程稿',
  'working-drafts': '工作草稿',
  triage: '需求分诊记录',
  scratch: '临时过程记录',
  tmp: '临时过程记录',
  logs: '临时过程记录',
})

const CHINESE_BUCKET_PREFIX_MAP = Object.freeze({
  输入材料: 'input',
  过程性材料: 'process',
  输出材料: 'output',
  最终材料: 'final',
})

const FINAL_DIR_SEGMENTS = new Set(['正式交付', '终稿', '最终版', '签审版', 'final', 'final-delivery'])
const FINAL_FILENAME_RE = /(?:终稿|终版|定稿|签审版|盖章版|正式版|FINAL)/i
const SYNTHETIC_LEGACY_WRAPPER_SEGMENTS = new Set([
  'inputs',
  'working',
  'deliverables',
  '项目原件',
  '交付成稿',
  '输入材料',
  '过程性材料',
  '输出材料',
  '最终材料',
])

const NATURAL_COLLATOR =
  typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
    : { compare: (a, b) => String(a || '').localeCompare(String(b || '')) }

export function parseTimestampMs(raw) {
  if (!raw) return 0
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0
  const ms = Date.parse(String(raw))
  return Number.isFinite(ms) ? ms : 0
}

export function getEffectiveUpdatedMs(item) {
  if (!item || typeof item !== 'object') return 0
  return parseTimestampMs(item.updatedAt) || parseTimestampMs(item.createdAt) || 0
}

export function getEffectiveUpdatedIso(item) {
  if (!item || typeof item !== 'object') return ''
  if (parseTimestampMs(item.updatedAt) > 0) return String(item.updatedAt)
  if (parseTimestampMs(item.createdAt) > 0) return String(item.createdAt)
  return ''
}

export function compareFilesLatestFirst(a, b) {
  const diff = getEffectiveUpdatedMs(b) - getEffectiveUpdatedMs(a)
  if (diff !== 0) return diff
  const createdDiff = parseTimestampMs(b?.createdAt) - parseTimestampMs(a?.createdAt)
  if (createdDiff !== 0) return createdDiff
  return NATURAL_COLLATOR.compare(a?.filename || a?.path || '', b?.filename || b?.path || '')
}

export function compareFoldersLatestFirst(a, b) {
  const diff = (Number(b?.latestUpdatedAtMs) || 0) - (Number(a?.latestUpdatedAtMs) || 0)
  if (diff !== 0) return diff
  return NATURAL_COLLATOR.compare(a?.name || '', b?.name || '')
}

export function normalizePosixPath(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/')
    .trim()
}

export function stripAreaPrefix(rawPath) {
  return normalizePosixPath(rawPath).replace(/^(?:inputs|working|deliverables)\//i, '')
}

export function isValidLifecycleBucket(value) {
  return typeof value === 'string' && LIFECYCLE_BUCKETS.includes(value)
}

export function isHiddenProjectFile(file) {
  if (!file || typeof file !== 'object') return true
  const mime = String(file.mimeType || '').trim().toLowerCase()
  if (mime.startsWith('audio/')) return true
  const rawPath = normalizePosixPath(file.path || file.filename || '')
  const fname = String(file.filename || rawPath.split('/').pop() || '').trim()
  if (!fname) return true
  const clean = stripAreaPrefix(rawPath)
  if (/^voice\//i.test(clean)) return true
  const segments = clean.split('/').filter(Boolean)
  if (segments.some((seg) => seg.startsWith('.ar-'))) return true
  if (fname.startsWith('.ar-')) return true
  return false
}

export function isPinnedReadmeFile(file) {
  if (!file || typeof file !== 'object') return false
  const rawPath = stripAreaPrefix(file.path || file.filename || '')
  const fname = String(file.filename || rawPath.split('/').pop() || '').trim()
  if (fname.toLowerCase() !== 'readme.md') return false
  const parts = rawPath.split('/').filter(Boolean)
  return parts.length <= 1
}

/**
 * Deterministic 6-step classifier (CONTRACT.md §2.3):
 * Returns 'input' | 'process' | 'output' | 'final' | 'readme' | null (hidden).
 */
export function classifyProjectFileBucket(file) {
  if (isHiddenProjectFile(file)) return null
  if (isPinnedReadmeFile(file)) return 'readme'

  if (isValidLifecycleBucket(file.lifecycleBucket)) {
    return file.lifecycleBucket
  }

  const rawPath = normalizePosixPath(file.path || file.filename || '')
  const cleanPath = stripAreaPrefix(rawPath)
  const segments = cleanPath.split('/').filter(Boolean)
  const seg0 = segments[0] || ''
  const seg0Lower = seg0.toLowerCase()
  const fname = String(file.filename || segments[segments.length - 1] || '').trim()

  if (seg0 && CHINESE_BUCKET_PREFIX_MAP[seg0]) {
    return CHINESE_BUCKET_PREFIX_MAP[seg0]
  }

  if (seg0 && segments.length > 1 && Object.prototype.hasOwnProperty.call(INTERNAL_PROCESS_DIR_LABELS, seg0Lower)) {
    return 'process'
  }

  if (file.area === 'deliverables') {
    if (
      (seg0 && (FINAL_DIR_SEGMENTS.has(seg0) || FINAL_DIR_SEGMENTS.has(seg0Lower))) ||
      FINAL_FILENAME_RE.test(fname) ||
      file.isAcceptedFinal === true
    ) {
      return 'final'
    }
    return 'output'
  }

  if (file.area === 'working') return 'process'
  return 'input'
}

export function localizeFolderSegment(segment, bucket, depth = 0) {
  const clean = String(segment || '').trim()
  if (!clean) return clean
  if (bucket === 'process' && depth === 0) {
    const mapped = INTERNAL_PROCESS_DIR_LABELS[clean.toLowerCase()]
    if (mapped) return mapped
  }
  return clean
}

export function makeBucketNodeKey(bucket) {
  return `bucket:${bucket}`
}

export function makeFolderNodeKey(bucket, rawPath) {
  const norm = normalizePosixPath(rawPath)
  return norm ? `folder:${bucket}:${norm}` : makeBucketNodeKey(bucket)
}

export function makeFileNodeKey(fileId) {
  return `file:${String(fileId || '')}`
}

export function parseTreeNodeKey(nodeKey) {
  const key = String(nodeKey || '')
  if (key.startsWith('bucket:')) {
    const bucket = key.slice('bucket:'.length)
    return { kind: 'bucket', bucket, folderPath: '' }
  }
  if (key.startsWith('file:')) {
    return { kind: 'file', fileId: key.slice('file:'.length) }
  }
  if (key.startsWith('folder:')) {
    const rest = key.slice('folder:'.length)
    const idx = rest.indexOf(':')
    if (idx > 0) {
      return { kind: 'folder', bucket: rest.slice(0, idx), folderPath: rest.slice(idx + 1) }
    }
  }
  return null
}

function stripLeadingSyntheticSegments(dirSegments) {
  const out = [...dirSegments]
  while (out.length > 0 && SYNTHETIC_LEGACY_WRAPPER_SEGMENTS.has(out[0])) {
    out.shift()
  }
  return out
}

export function resolveFileDirSegmentsInBucket(file) {
  const cleanPath = stripAreaPrefix(file?.path || file?.filename || '')
  const parts = cleanPath.split('/').filter(Boolean)
  if (parts.length <= 1) return []
  return stripLeadingSyntheticSegments(parts.slice(0, -1))
}

function finalizeNode(node) {
  let total = node.files.length
  let latestMs = Number(node.latestUpdatedAtMs || 0)
  let latestIso = String(node.latestUpdatedAt || '')

  for (const child of node.folders) {
    finalizeNode(child)
    total += child.totalFileCount
    if (child.latestUpdatedAtMs > latestMs) {
      latestMs = child.latestUpdatedAtMs
      latestIso = child.latestUpdatedAt || ''
    }
  }
  for (const f of node.files) {
    const fMs = getEffectiveUpdatedMs(f)
    if (fMs > latestMs) {
      latestMs = fMs
      latestIso = getEffectiveUpdatedIso(f)
    }
  }

  node.folders.sort(compareFoldersLatestFirst)
  node.files.sort(compareFilesLatestFirst)
  node.totalFileCount = total
  node.latestUpdatedAtMs = latestMs
  node.latestUpdatedAt = latestIso
  return node
}

/**
 * Builds the 4-bucket lifecycle tree merging active `files` and explicit `project_folders`
 * (including empty folders so they can be renamed, moved, dropped into, or deleted).
 */
export function buildFourBucketRepoTree(files = [], explicitFolders = []) {
  const buckets = LIFECYCLE_BUCKETS.map((key) => {
    const meta = LIFECYCLE_BUCKET_META[key]
    return {
      isBucket: true,
      isFolder: true,
      bucket: key,
      nodeKey: makeBucketNodeKey(key),
      name: meta.label,
      rawName: meta.label,
      rawPath: '',
      path: meta.label,
      defaultExpanded: meta.defaultExpanded,
      isDeliverable: key === 'output' || key === 'final',
      folderId: null,
      folders: [],
      files: [],
      totalFileCount: 0,
      latestUpdatedAtMs: 0,
      latestUpdatedAt: '',
    }
  })

  const bucketByKey = new Map(buckets.map((b) => [b.bucket, b]))
  const folderMap = new Map() // `${bucket}::${rawPath}` -> folderNode

  function ensureFolderChain(bucket, dirSegments, explicitFolderObj = null) {
    let parent = bucketByKey.get(bucket) || buckets[0]
    let accRawPath = ''
    for (let i = 0; i < dirSegments.length; i += 1) {
      const rawSeg = dirSegments[i]
      accRawPath = accRawPath ? `${accRawPath}/${rawSeg}` : rawSeg
      const mapKey = `${bucket}::${accRawPath}`
      let node = folderMap.get(mapKey)
      if (!node) {
        const displayName = localizeFolderSegment(rawSeg, bucket, i)
        node = {
          isBucket: false,
          isFolder: true,
          bucket,
          nodeKey: makeFolderNodeKey(bucket, accRawPath),
          name: displayName,
          rawName: rawSeg,
          rawPath: accRawPath,
          path: accRawPath,
          defaultExpanded: false,
          isDeliverable: bucket === 'output' || bucket === 'final',
          folderId: null,
          folders: [],
          files: [],
          totalFileCount: 0,
          latestUpdatedAtMs: 0,
          latestUpdatedAt: '',
        }
        folderMap.set(mapKey, node)
        parent.folders.push(node)
      }
      if (explicitFolderObj && i === dirSegments.length - 1) {
        if (explicitFolderObj.id) node.folderId = explicitFolderObj.id
        const fldMs = getEffectiveUpdatedMs(explicitFolderObj)
        if (fldMs > node.latestUpdatedAtMs) {
          node.latestUpdatedAtMs = fldMs
          node.latestUpdatedAt = getEffectiveUpdatedIso(explicitFolderObj)
        }
      }
      parent = node
    }
    return parent
  }

  for (const folder of Array.isArray(explicitFolders) ? explicitFolders : []) {
    if (!folder || folder.deletedAt || folder.purgedAt) continue
    const bucket = isValidLifecycleBucket(folder.lifecycleBucket || folder.bucket)
      ? (folder.lifecycleBucket || folder.bucket)
      : 'input'
    const clean = stripAreaPrefix(folder.path || '')
    const segs = stripLeadingSyntheticSegments(clean.split('/').filter(Boolean))
    if (segs.length === 0) continue
    ensureFolderChain(bucket, segs, folder)
  }

  for (const file of Array.isArray(files) ? files : []) {
    if (!file || !file.id || file.deletedAt || file.purgedAt) continue
    const bucket = classifyProjectFileBucket(file)
    if (!bucket || bucket === 'readme') continue
    const dirSegments = resolveFileDirSegmentsInBucket(file)
    const parent = dirSegments.length > 0 ? ensureFolderChain(bucket, dirSegments, null) : bucketByKey.get(bucket)
    parent.files.push({
      ...file,
      _resolvedBucket: bucket,
      _parentRawPath: parent.rawPath || '',
      _nodeKey: makeFileNodeKey(file.id),
    })
  }

  for (const bucketNode of buckets) {
    finalizeNode(bucketNode)
  }
  return buckets
}

export function filterFourBucketRepoTree(buckets = [], rawQuery = '') {
  const q = String(rawQuery || '').trim().toLowerCase()
  if (!q) return Array.isArray(buckets) ? buckets : []

  function prune(node, ancestorMatched) {
    const selfMatched =
      ancestorMatched ||
      (!node.isBucket &&
        (String(node.name || '').toLowerCase().includes(q) ||
          String(node.rawPath || '').toLowerCase().includes(q)))

    const matchedFiles = selfMatched
      ? [...(node.files || [])]
      : (node.files || []).filter((f) =>
          `${f?.filename || ''} ${f?.path || ''}`.toLowerCase().includes(q),
        )

    const matchedFolders = []
    for (const child of node.folders || []) {
      const next = prune(child, selfMatched)
      if (next) matchedFolders.push(next)
    }

    if (!selfMatched && matchedFiles.length === 0 && matchedFolders.length === 0) {
      return null
    }

    const totalFileCount =
      matchedFiles.length + matchedFolders.reduce((sum, sub) => sum + sub.totalFileCount, 0)

    return {
      ...node,
      folders: matchedFolders,
      files: matchedFiles,
      totalFileCount,
    }
  }

  const out = []
  for (const bucketNode of Array.isArray(buckets) ? buckets : []) {
    const pruned = prune(bucketNode, false)
    if (pruned) out.push(pruned)
  }
  return out
}

/**
 * Flattens all currently visible selectable node keys (subfolders & files, excluding buckets & README)
 * in exact visual top-to-bottom order for D1 Shift+Click contiguous range selection.
 */
export function flattenVisibleSelectableNodeKeys(buckets = [], isExpandedFn = () => true) {
  const keys = []
  function walk(node) {
    if (!node) return
    if (!node.isBucket && node.nodeKey) {
      keys.push(node.nodeKey)
    }
    if (!isExpandedFn(node)) return
    for (const child of node.folders || []) {
      walk(child)
    }
    for (const f of node.files || []) {
      if (f?.id) keys.push(makeFileNodeKey(f.id))
    }
  }
  for (const b of Array.isArray(buckets) ? buckets : []) {
    walk(b)
  }
  return keys
}

export function buildTreeNodeIndex(buckets = []) {
  const byKey = new Map()
  const parentByKey = new Map()

  function walk(node, parentKey) {
    if (!node || !node.nodeKey) return
    byKey.set(node.nodeKey, node)
    if (parentKey) parentByKey.set(node.nodeKey, parentKey)
    for (const sub of node.folders || []) {
      walk(sub, node.nodeKey)
    }
    for (const f of node.files || []) {
      if (!f?.id) continue
      const fKey = makeFileNodeKey(f.id)
      byKey.set(fKey, {
        isBucket: false,
        isFolder: false,
        bucket: node.bucket,
        nodeKey: fKey,
        file: f,
        fileId: f.id,
        name: f.filename || String(f.path || '').split('/').pop() || f.id,
        parentRawPath: node.rawPath || '',
      })
      parentByKey.set(fKey, node.nodeKey)
    }
  }

  for (const b of Array.isArray(buckets) ? buckets : []) {
    walk(b, null)
  }
  return { byKey, parentByKey }
}

export function countSubtreeItems(folderNode) {
  if (!folderNode) return { totalCount: 0, fileNames: [] }
  let totalCount = 0
  const fileNames = []
  function walk(n) {
    for (const sub of n.folders || []) {
      totalCount += 1
      walk(sub)
    }
    for (const f of n.files || []) {
      totalCount += 1
      fileNames.push(f.filename || String(f.path || '').split('/').pop() || f.id)
    }
  }
  walk(folderNode)
  return { totalCount, fileNames }
}

export function findAncestorFolderKeysForFile(nodes, targetFileId, trail = []) {
  for (const node of nodes || []) {
    const nextTrail = [...trail, node.nodeKey]
    if ((node.files || []).some((f) => f && f.id === targetFileId)) return nextTrail
    const hit = findAncestorFolderKeysForFile(node.folders, targetFileId, nextTrail)
    if (hit) return hit
  }
  return null
}

export function highlightLocatedTreeLeaf(railMountEl, targetFileId, doc, createEl, durationMs = 1800) {
  const leaves = Array.from(railMountEl?.querySelectorAll?.('[data-file-id]') || [])
  const targetEl = leaves.find((node) => node?.dataset?.fileId === targetFileId) || null
  if (!targetEl) return null
  for (const stale of railMountEl?.querySelectorAll?.('.v5-tree-leaf-btn.is-located') || []) {
    stale.classList?.remove?.('is-located')
    stale.querySelector?.('.v5-tree-loc-pill')?.remove?.()
  }
  targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  targetEl.classList?.add?.('is-located')
  const tail = targetEl.querySelector?.('.v5-tree-tail') || targetEl
  const pill = createEl('span', { class: 'v5-tree-loc-pill', text: '已定位' }, [], doc)
  if (tail && pill) tail.insertBefore(pill, tail.firstChild || null)
  const timer = setTimeout(() => { targetEl.classList?.remove?.('is-located'); pill?.remove?.() }, durationMs)
  return () => { clearTimeout(timer); targetEl.classList?.remove?.('is-located'); pill?.remove?.() }
}
