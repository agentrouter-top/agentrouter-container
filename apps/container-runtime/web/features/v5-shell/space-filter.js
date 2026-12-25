// Pure domain helpers for Dual-Space filtering & repository file grouping (`v5-shell`).

import { state } from '../../modules/state.js'

export function normalizeSearchQuery(q) {
  return String(q || '').trim().toLowerCase()
}

export function getActiveEngineeringRepos(projects = state.projects) {
  return (Array.isArray(projects) ? projects : []).filter(
    (p) => p && p.id && !p.purgedAt && !p.archivedAt,
  )
}

export function groupRepoFilesForTree(files = []) {
  const groups = new Map()
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || !file.id) continue
    const rawPath = String(file.path || file.filename || '').replace(/\\/g, '/')
    const fname = String(file.filename || rawPath.split('/').pop() || '').trim()
    if (!fname || fname.toLowerCase() === 'readme.md') continue
    const cleanRel = rawPath.replace(/^(?:inputs|deliverables|working)\//i, '')
    const parts = cleanRel.split('/').filter(Boolean)
    let folderName
    if (parts.length > 1) {
      folderName = parts[0]
    } else if (file.area === 'deliverables') {
      folderName = '交付成稿'
    } else if (file.area === 'working') {
      folderName = '工作草稿'
    } else {
      folderName = '项目原件'
    }
    if (!groups.has(folderName)) {
      groups.set(folderName, {
        name: folderName,
        isDeliverable: file.area === 'deliverables',
        files: [],
      })
    }
    const g = groups.get(folderName)
    if (file.area === 'deliverables') g.isDeliverable = true
    g.files.push(file)
  }
  return Array.from(groups.values()).sort((a, b) => {
    if (a.isDeliverable !== b.isDeliverable) return a.isDeliverable ? 1 : -1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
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
