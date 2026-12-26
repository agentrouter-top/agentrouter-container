// Pure domain helpers for Dual-Space filtering & multi-level repository directory trees (`v5-shell`).

import { state } from '../../modules/state.js'
import { buildFourBucketRepoTree, filterFourBucketRepoTree } from './tree-taxonomy.js'

const NATURAL_COLLATOR =
  typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
    : { compare: (a, b) => String(a || '').localeCompare(String(b || '')) }

export function normalizeSearchQuery(q) {
  return String(q || '').trim().toLowerCase()
}

export function getActiveEngineeringRepos(projects = state.projects) {
  return (Array.isArray(projects) ? projects : []).filter(
    (p) => p && p.id && !p.purgedAt && !p.archivedAt,
  )
}

function finalizeTreeFolder(node, isTopLevel = false) {
  node.folders.sort((a, b) => {
    if (isTopLevel && a.isDeliverable !== b.isDeliverable) return a.isDeliverable ? -1 : 1
    return NATURAL_COLLATOR.compare(a.name, b.name)
  })
  node.files.sort((a, b) =>
    NATURAL_COLLATOR.compare(a.filename || a.path || '', b.filename || b.path || ''),
  )

  let total = node.files.length
  for (const child of node.folders) {
    finalizeTreeFolder(child, false)
    total += child.totalFileCount
  }
  node.totalFileCount = total
  return node
}

let cachedTreeFilesRef = null
let cachedTreeFoldersRef = null
let cachedTreeFilesSig = ''
let cachedTreeResult = null

export function computeFilesFastSignature(files = [], folders = null, externalRefs = null, trashCount = null) {
  const fileList = Array.isArray(files) ? files : []
  let fileSig = '0'
  if (fileList.length > 0) {
    const len = fileList.length
    const first = fileList[0]
    const mid = fileList[len >> 1]
    const last = fileList[len - 1]
    fileSig = `${len}:${first?.id || ''}:${first?.path || first?.filename || ''}:${first?.lifecycleBucket || ''}:${first?.versionNum || first?.version || ''}:${mid?.id || ''}:${mid?.path || mid?.filename || ''}:${mid?.lifecycleBucket || ''}:${last?.id || ''}:${last?.path || last?.filename || ''}:${last?.lifecycleBucket || ''}:${last?.versionNum || last?.version || ''}`
  }
  if (folders === null && externalRefs === null && trashCount === null) {
    return fileSig
  }
  const fldList = Array.isArray(folders) ? folders : []
  const fldSig =
    fldList.length === 0
      ? '0'
      : `${fldList.length}:${fldList[0]?.id || fldList[0]?.path || ''}:${fldList[fldList.length - 1]?.id || fldList[fldList.length - 1]?.path || ''}`
  const refList = Array.isArray(externalRefs) ? externalRefs : []
  const refSig =
    refList.length === 0
      ? '0'
      : `${refList.length}:${refList[0]?.id || ''}:${refList[refList.length - 1]?.id || ''}:${refList[refList.length - 1]?.stale ? 1 : 0}`
  const trSig = trashCount === null || trashCount === undefined ? '' : `|t:${Number(trashCount) || 0}`
  return `${fileSig}|f:${fldSig}|r:${refSig}${trSig}`
}

export function groupRepoFilesForTreeCached(files = [], folders = state.previewFolders) {
  const list = Array.isArray(files) ? files : []
  const fldList = Array.isArray(folders) ? folders : []
  const sig = computeFilesFastSignature(list, fldList)
  if (
    list === cachedTreeFilesRef &&
    fldList === cachedTreeFoldersRef &&
    sig === cachedTreeFilesSig &&
    cachedTreeResult
  ) {
    return cachedTreeResult
  }
  const tree = groupRepoFilesForTree(list, fldList)
  cachedTreeFilesRef = list
  cachedTreeFoldersRef = fldList
  cachedTreeFilesSig = sig
  cachedTreeResult = tree
  return tree
}

export function groupRepoFilesForTree(files = [], folders = []) {
  return buildFourBucketRepoTree(files, folders)
}

export function filterRepoTreeNodes(nodes = [], rawQuery = '') {
  return filterFourBucketRepoTree(nodes, rawQuery)
}

export function buildPersonalFolderTreeNodes(groups = []) {
  const roots = []
  for (const grp of Array.isArray(groups) ? groups : []) {
    if (!grp || !grp.folder) continue
    const rootFolderName = String(grp.folder).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const rootNode = {
      name: rootFolderName,
      path: rootFolderName,
      folderKey: grp.folder,
      folders: [],
      files: [],
      totalFileCount: 0,
    }
    const subMap = new Map()
    const files = Array.isArray(grp.files) ? grp.files : []

    for (const file of files) {
      if (!file) continue
      const rawPath = String(file.path || file.filename || '').replace(/\\/g, '/').replace(/^\/+/, '')
      const prefix = `${rootFolderName}/`
      const rel = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath
      const parts = rel.split('/').filter(Boolean)
      const subDirs = parts.length > 1 ? parts.slice(0, -1) : []

      let parent = rootNode
      let accPath = rootFolderName
      for (const seg of subDirs) {
        accPath = `${accPath}/${seg}`
        let sub = subMap.get(accPath)
        if (!sub) {
          sub = {
            name: seg,
            path: accPath,
            folderKey: grp.folder,
            folders: [],
            files: [],
            totalFileCount: 0,
          }
          subMap.set(accPath, sub)
          parent.folders.push(sub)
        }
        parent = sub
      }
      parent.files.push(file)
    }

    finalizeTreeFolder(rootNode, false)
    if (files.length === 0 && Number(grp.fileCount) > 0) {
      rootNode.totalFileCount = Number(grp.fileCount)
    }
    roots.push(rootNode)
  }
  return roots
}

export function filterPersonalSpaceData(query, s = state) {
  const q = normalizeSearchQuery(query)
  const groups = Array.isArray(s.personalSpaceGroups) ? s.personalSpaceGroups : []
  const looseFiles = Array.isArray(s.personalSpaceLooseFiles) ? s.personalSpaceLooseFiles : []
  const flatFiles = Array.isArray(s.personalSpaceFiles) ? s.personalSpaceFiles : []

  if (!q) {
    return {
      groups,
      looseFiles,
      matchedCount: flatFiles.length,
      totalCount: flatFiles.length,
    }
  }

  const matchedGroups = []
  let matchedCount = 0
  for (const grp of groups) {
    const folderMatches = String(grp?.folder || '').toLowerCase().includes(q)
    const files = Array.isArray(grp?.files) ? grp.files : []
    const matchedFiles = folderMatches
      ? files
      : files.filter((f) =>
          `${f?.filename || ''} ${f?.path || ''} ${f?.description || ''}`.toLowerCase().includes(q),
        )
    if (matchedFiles.length > 0 || (folderMatches && files.length === 0)) {
      matchedGroups.push({
        ...grp,
        fileCount: matchedFiles.length,
        files: matchedFiles,
      })
      matchedCount += matchedFiles.length
    }
  }

  const matchedLoose = looseFiles.filter((f) =>
    `${f?.filename || ''} ${f?.path || ''} ${f?.description || ''}`.toLowerCase().includes(q),
  )
  matchedCount += matchedLoose.length

  return {
    groups: matchedGroups,
    looseFiles: matchedLoose,
    matchedCount,
    totalCount: flatFiles.length,
  }
}

export function resolveRailQuotaU1Snapshot() {
  const activeAcc = state.billing?.activeAccount || null
  const cpy = Number(state.billing?.creditsPerYuan || state.credits?.account?.creditsPerYuan || 100) || 100
  const sub = activeAcc?.activeSubscription || null
  const balanceCredits = activeAcc?.balanceCredits ?? state.credits?.account?.balanceCredits
  const snap = state.v5QuotaStatus || null

  let remainPct = null
  if (sub && Number(sub.monthlyTokensTotal || 0) > 0) {
    const total = Number(sub.monthlyTokensTotal)
    const used = Math.max(0, Number(sub.monthlyTokensUsed || 0))
    remainPct = Math.max(0, Math.min(100, Math.round(((total - used) / total) * 100)))
  } else if (sub && Number(sub.monthlyTokensIncluded || 0) > 0) {
    const total = Number(sub.monthlyTokensIncluded)
    const remaining = Math.max(0, Number(sub.monthlyTokensRemaining ?? total))
    remainPct = Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
  } else if (snap && Number.isFinite(Number(snap.remainingPct))) {
    remainPct = Math.max(0, Math.min(100, Math.round(Number(snap.remainingPct))))
  } else {
    const usage = state.usageSummary || state.activeProject?.usageSummary || null
    const total = Number(usage?.monthlyPassTokensTotal || usage?.hardCapTokens || usage?.effectiveIncludedTokens || 0)
    if (total > 0) {
      const used = Math.max(0, Number(usage?.monthlyPassTokensUsed ?? usage?.billableTokens ?? 0))
      remainPct = Math.max(0, Math.min(100, Math.round(((total - used) / total) * 100)))
    }
  }

  const balanceCny =
    balanceCredits !== undefined && balanceCredits !== null
      ? `¥${(Math.max(0, Number(balanceCredits)) / cpy).toFixed(2)}`
      : snap?.sharedBalanceCny !== undefined && snap?.sharedBalanceCny !== null
        ? `¥${Math.max(0, Number(snap.sharedBalanceCny) || 0).toFixed(2)}`
        : null

  const isZero =
    snap?.state === 'exhausted' ||
    remainPct === 0 ||
    (remainPct === null && balanceCredits !== undefined && Number(balanceCredits) <= 0)
  const isLow = !isZero && (snap?.state === 'low' || (remainPct !== null && remainPct <= 10))
  const fillPct = remainPct !== null ? remainPct : Number(balanceCredits || 0) > 0 ? 100 : 0
  const valText =
    balanceCny && remainPct !== null
      ? `${balanceCny} · ${remainPct}%`
      : balanceCny
        ? balanceCny
        : remainPct !== null
          ? `${remainPct}%`
          : '查看明细'
  const tone = isZero ? 'zero' : isLow ? 'low' : 'ok'
  return { label: '剩余额度', valText, fillPct, remainPct, tone }
}
