// Pure domain helpers for Dual-Space filtering & multi-level repository directory trees (`v5-shell`).

import { state } from '../../modules/state.js'
import {
  buildFourBucketRepoTree,
  compareFilesLatestFirst,
  compareFoldersLatestFirst,
  filterFourBucketRepoTree,
  getEffectiveUpdatedIso,
  getEffectiveUpdatedMs,
  parseTimestampMs,
} from './tree-taxonomy.js'

export function normalizeSearchQuery(q) {
  return String(q || '').trim().toLowerCase()
}

export function getActiveEngineeringRepos(projects = state.projects) {
  return (Array.isArray(projects) ? projects : []).filter(
    (p) => p && p.id && !p.purgedAt && !p.archivedAt,
  )
}

function finalizeTreeFolder(node, isTopLevel = false) {
  let total = node.files.length
  let latestMs = Number(node.latestUpdatedAtMs || 0)
  let latestIso = String(node.latestUpdatedAt || '')

  for (const child of node.folders) {
    finalizeTreeFolder(child, false)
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

  node.folders.sort((a, b) => {
    if (isTopLevel && a.isDeliverable !== b.isDeliverable) return a.isDeliverable ? -1 : 1
    return compareFoldersLatestFirst(a, b)
  })
  node.files.sort(compareFilesLatestFirst)
  node.totalFileCount = total
  node.latestUpdatedAtMs = latestMs
  node.latestUpdatedAt = latestIso
  return node
}

let cachedTreeFilesRef = null
let cachedTreeFoldersRef = null
let cachedTreeFilesSig = ''
let cachedTreeResult = null

function fnvMixStr(hash, str) {
  const s = String(str ?? '')
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  hash ^= 124
  return Math.imul(hash, 16777619)
}

export function computeFilesFastSignature(files = [], folders = null, externalRefs = null, trashCount = null) {
  const fileList = Array.isArray(files) ? files : []
  let fileHash = 2166136261
  for (let i = 0; i < fileList.length; i += 1) {
    const f = fileList[i]
    if (!f) continue
    fileHash = fnvMixStr(fileHash, f.id)
    fileHash = fnvMixStr(fileHash, f.path || f.filename)
    fileHash = fnvMixStr(fileHash, f.filename)
    fileHash = fnvMixStr(fileHash, f.area)
    fileHash = fnvMixStr(fileHash, f.lifecycleBucket)
    fileHash = fnvMixStr(fileHash, f.versionNum ?? f.version)
    fileHash = fnvMixStr(fileHash, f.sha256)
    fileHash = fnvMixStr(fileHash, f.updatedAt)
    fileHash = fnvMixStr(fileHash, f.createdAt)
  }
  const fileSig = `${fileList.length}:${fileHash >>> 0}`
  if (folders === null && externalRefs === null && trashCount === null) {
    return fileSig
  }
  const fldList = Array.isArray(folders) ? folders : []
  let fldHash = 2166136261
  for (let i = 0; i < fldList.length; i += 1) {
    const fl = fldList[i]
    if (!fl) continue
    fldHash = fnvMixStr(fldHash, fl.id)
    fldHash = fnvMixStr(fldHash, fl.lifecycleBucket)
    fldHash = fnvMixStr(fldHash, fl.path)
    fldHash = fnvMixStr(fldHash, fl.updatedAt)
  }
  const refList = Array.isArray(externalRefs) ? externalRefs : []
  let refHash = 2166136261
  for (let i = 0; i < refList.length; i += 1) {
    const r = refList[i]
    if (!r) continue
    refHash = fnvMixStr(refHash, r.id)
    refHash = fnvMixStr(refHash, r.displayName)
    refHash = fnvMixStr(refHash, r.fileCount)
    refHash = fnvMixStr(refHash, r.stale ? 1 : 0)
  }
  const trSig = trashCount === null || trashCount === undefined ? '' : `|t:${Number(trashCount) || 0}`
  return `${fileSig}|f:${fldList.length}:${fldHash >>> 0}|r:${refList.length}:${refHash >>> 0}${trSig}`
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
      latestUpdatedAtMs: parseTimestampMs(grp.latestAt),
      latestUpdatedAt: grp.latestAt ? String(grp.latestAt) : '',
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
  roots.sort(compareFoldersLatestFirst)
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
  const billing = state.billing || null
  const activeAcc = billing?.activeAccount || null
  const cpy = Number(billing?.creditsPerYuan || state.credits?.account?.creditsPerYuan || 100) || 100
  const sub = activeAcc?.activeSubscription || null
  const balanceCredits = activeAcc?.balanceCredits ?? state.credits?.account?.balanceCredits
  const snap = state.v5QuotaStatus || null
  const pools = Array.isArray(billing?.billingSnapshot?.pools) ? billing.billingSnapshot.pools : []
  const primaryPool = pools.find((p) => Number(p?.totalAmount || 0) > 0) || pools[0] || null
  const passOnly = Boolean(
    billing?.monthlyPassOnly === true ||
    billing?.allowWalletDraw === false ||
    billing?.laneQuota?.monthlyPassOnly === true ||
    billing?.laneQuota?.allowWalletDraw === false ||
    billing?.billingSnapshot?.wallet?.allowWalletDraw === false ||
    snap?.monthlyPassOnly === true ||
    snap?.allowWalletDraw === false,
  )

  let remainPct = null
  if (primaryPool && Number(primaryPool.totalAmount || 0) > 0) {
    const total = Number(primaryPool.totalAmount)
    const remaining = primaryPool.remainingAmount !== undefined
      ? Math.max(0, Number(primaryPool.remainingAmount))
      : Math.max(0, total - Math.max(0, Number(primaryPool.usedAmount || 0)))
    remainPct = Math.max(0, Math.min(100, Math.round((remaining / total) * 100)))
  } else if (sub && Number(sub.monthlyTokensTotal || 0) > 0) {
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

  const isTrialPool = primaryPool?.planKind === 'trial_welcome' || primaryPool?.planKind === 'referral_trial'
  const balanceCny = passOnly
    ? null
    : balanceCredits !== undefined && balanceCredits !== null
      ? `¥${(Math.max(0, Number(balanceCredits)) / cpy).toFixed(2)}`
      : snap?.sharedBalanceCny !== undefined && snap?.sharedBalanceCny !== null
        ? `¥${Math.max(0, Number(snap.sharedBalanceCny) || 0).toFixed(2)}`
        : null

  const isZero =
    snap?.state === 'exhausted' ||
    remainPct === 0 ||
    (remainPct === null && (passOnly || (balanceCredits !== undefined && Number(balanceCredits) <= 0)))
  const isLow = !isZero && (snap?.state === 'low' || (remainPct !== null && remainPct <= 10))
  const fillPct = remainPct !== null ? remainPct : (!passOnly && Number(balanceCredits || 0) > 0) ? 100 : 0
  const label = isTrialPool ? '免费体验额度' : passOnly ? '月卡额度' : '剩余额度'
  const valText = passOnly
    ? (isZero ? '开通月卡' : remainPct !== null ? `剩 ${remainPct}%` : '查看月卡')
    : balanceCny && remainPct !== null
      ? `${balanceCny} · ${remainPct}%`
      : balanceCny
        ? balanceCny
        : remainPct !== null
          ? `${remainPct}%`
          : '查看明细'
  const tone = isZero ? 'zero' : isLow ? 'low' : 'ok'
  return { label, valText, fillPct, remainPct, tone, monthlyPassOnly: passOnly }
}
