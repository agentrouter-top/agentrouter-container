// File catalog grouping, version lineage pairing, space tree section building,
// and lightweight file-list signature computation.

import {
  compareVersionEntries,
  extractVersionFromFilename,
  getFileExtension,
  isInternalAgentFile,
  isSharedSpaceScope,
  normalizeCanvasFile,
  resolveFileSpaceScope,
  stripVersionFromBasename,
} from './canvas-registry-core.js'

export function buildBundleMetadataMap(events) {
  const map = new Map()
  for (const evt of events || []) {
    if (evt?.payload?.kind === 'card' && evt.payload.card?.type === 'deliverable_bundle') {
      const card = evt.payload.card
      const bundleVersion = card.version || null
      for (const f of card.files || []) {
        if (!f?.fileId) continue
        map.set(f.fileId, {
          cardVersion: bundleVersion,
          role: f.role || null,
          description: f.description || null,
          bundleSeq: evt.seq || 0,
        })
      }
    }
  }
  return map
}

export function buildFileCatalog(files, events, sharedSpaces) {
  const bundleMap = buildBundleMetadataMap(events)
  const areaRank = {
    deliverables: 0,
    inputs: 1,
    working: 2,
    shared_customer: 3,
    shared_studio: 4,
  }

  // Exclude voice recordings & internal agent files (`.ar-*`, `working/specialists/*`)
  const projectVisible = (files || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f))
    .map((f) => normalizeCanvasFile(f, 'project'))

  const sharedCustomerVisible = (sharedSpaces?.customerFiles || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f))
    .map((f) => normalizeCanvasFile(f, 'shared_customer'))

  const sharedStudioVisible = (sharedSpaces?.studioFiles || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f))
    .map((f) => normalizeCanvasFile(f, 'shared_studio'))

  const visibleFiles = [...projectVisible, ...sharedCustomerVisible, ...sharedStudioVisible]

  // Index non-working project files so `working-drafts/<stem>` or `draft:<sourceId>` stays paired
  // with its deliverables / inputs lineage in the version switcher (`v0.1 -> 草稿`).
  const projectById = new Map()
  const parentByStemExt = new Map()
  for (const f of projectVisible) {
    projectById.set(f.id, f)
    if (f.area !== 'working') {
      const key = `${stripVersionFromBasename(f.filename).toLowerCase()}:${getFileExtension(f.filename)}`
      const prev = parentByStemExt.get(key)
      if (!prev || (prev.area !== 'deliverables' && f.area === 'deliverables')) {
        parentByStemExt.set(key, f)
      }
    }
  }

  const enriched = visibleFiles.map((file) => {
    const scope = resolveFileSpaceScope(file)
    const isShared = isSharedSpaceScope(scope)
    const bundleInfo = !isShared ? bundleMap.get(file.id) || null : null
    const ext = getFileExtension(file.filename)
    const stem = stripVersionFromBasename(file.filename)
    const relPath = String(file.path || '')
    const rawVerStr = typeof file.version === 'string' ? file.version : ''
    const isWorkingDraft =
      !isShared &&
      file.area === 'working' &&
      (relPath.startsWith('working-drafts/') || rawVerStr.startsWith('draft:'))

    let pairedParent = null
    let draftSourceId = null
    if (isWorkingDraft) {
      if (rawVerStr.startsWith('draft:')) {
        draftSourceId = rawVerStr.slice('draft:'.length)
        pairedParent = projectById.get(draftSourceId) || null
      }
      if (!pairedParent) {
        pairedParent = parentByStemExt.get(`${stem.toLowerCase()}:${ext}`) || null
      }
    }

    const parentStem = pairedParent ? stripVersionFromBasename(pairedParent.filename) : stem
    const parentExt = pairedParent ? getFileExtension(pairedParent.filename) : ext
    const effectiveArea = pairedParent ? pairedParent.area : file.area || 'files'

    const rawVersion = isShared
      ? null
      : isWorkingDraft
        ? '草稿'
        : file.version || bundleInfo?.cardVersion || extractVersionFromFilename(file.filename) || null
    const groupKey = isShared
      ? `${scope}:${file.id}`
      : `project:${effectiveArea}:${parentStem.toLowerCase()}:${parentExt}`

    return {
      file,
      spaceScope: scope,
      ext: parentExt,
      stem: parentStem,
      groupKey,
      versionLabel: rawVersion,
      isWorkingDraft,
      sourceFileId: pairedParent?.id || draftSourceId || null,
      role: bundleInfo?.role || null,
      bundleSeq: bundleInfo?.bundleSeq || 0,
      areaRank: areaRank[isShared ? scope : effectiveArea] ?? 5,
    }
  })

  const groupsMap = new Map()
  for (const entry of enriched) {
    if (!groupsMap.has(entry.groupKey)) {
      groupsMap.set(entry.groupKey, [])
    }
    groupsMap.get(entry.groupKey).push(entry)
  }

  const groups = []
  const fileIdToGroup = new Map()
  for (const [groupKey, entries] of groupsMap.entries()) {
    entries.sort(compareVersionEntries)
    entries.forEach((e, idx) => {
      if (!e.versionLabel && !e.isWorkingDraft && entries.length > 1) {
        e.versionLabel = `v${idx + 1}.0`
      }
    })
    const latest = entries[entries.length - 1]
    const primaryNonDraft = entries.find((e) => !e.isWorkingDraft) || latest
    const group = {
      groupKey,
      label: primaryNonDraft.stem + primaryNonDraft.ext,
      shortLabel: primaryNonDraft.stem,
      area: primaryNonDraft.file.area,
      spaceScope: latest.spaceScope,
      areaRank: Math.min(...entries.map((e) => e.areaRank)),
      versions: entries,
      latest,
    }
    groups.push(group)
    for (const e of entries) {
      fileIdToGroup.set(e.file.id, group)
    }
  }

  groups.sort((a, b) => {
    if (a.areaRank !== b.areaRank) return a.areaRank - b.areaRank
    return String(b.latest.file.updatedAt || b.latest.file.createdAt || '').localeCompare(
      String(a.latest.file.updatedAt || a.latest.file.createdAt || ''),
    )
  })

  return { groups, fileIdToGroup, bundleMap, visibleFiles, projectVisible }
}

export function buildSpaceTreeSections({
  files = [],
  sharedSpaces = { studioFiles: [], customerFiles: [] },
  uploadingFiles = [],
} = {}) {
  const visibleProject = (files || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f))
    .map((f) => normalizeCanvasFile(f, 'project'))

  const sharedCustomer = (sharedSpaces?.customerFiles || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f))
    .map((f) => normalizeCanvasFile(f, 'shared_customer'))

  const sharedStudio = (sharedSpaces?.studioFiles || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f))
    .map((f) => normalizeCanvasFile(f, 'shared_studio'))

  const pendingUploads = Array.isArray(uploadingFiles) ? uploadingFiles : []
  const filterPendingForFolder = (areaKey, folderFiles) => {
    const persistedNames = new Set(
      (folderFiles || []).map((f) => String(f?.filename || '').trim().toLowerCase()).filter(Boolean),
    )
    return pendingUploads.filter((u) => {
      if (!u) return false
      const matchesArea = areaKey === 'inputs' ? (!u.area || u.area === 'inputs') : u.area === areaKey
      if (!matchesArea) return false
      if (u.status === 'done' && persistedNames.has(String(u.name || '').trim().toLowerCase())) {
        return false
      }
      return true
    })
  }

  const delivFiles = visibleProject.filter((f) => f.area === 'deliverables')
  const inputFiles = visibleProject.filter((f) => !f.area || f.area === 'inputs')
  const workFiles = visibleProject.filter((f) => f.area === 'working')

  return {
    project: {
      id: 'project',
      label: '项目空间',
      folders: [
        {
          id: 'deliverables',
          label: '交付成稿',
          files: delivFiles,
          uploads: filterPendingForFolder('deliverables', delivFiles),
        },
        {
          id: 'inputs',
          label: '上传资料',
          files: inputFiles,
          uploads: filterPendingForFolder('inputs', inputFiles),
        },
        {
          id: 'working',
          label: '工作草稿',
          files: workFiles,
          uploads: filterPendingForFolder('working', workFiles),
        },
      ],
    },
    shared: {
      id: 'shared',
      label: '共享空间',
      folders: [
        {
          id: 'shared_customer',
          label: '我的共享资料',
          files: sharedCustomer,
          uploads: filterPendingForFolder('shared_customer', sharedCustomer),
        },
        {
          id: 'shared_studio',
          label: '工作室参考',
          files: sharedStudio,
          uploads: [],
        },
      ],
    },
  }
}

export function computeCanvasFilesSig(list) {
  if (!Array.isArray(list) || list.length === 0) return '0'
  const first = list[0]
  const last = list[list.length - 1]
  const mid = list[list.length >> 1]
  return `${list.length}:${first?.id || ''}:${first?.path || ''}:${first?.bytes ?? ''}:${mid?.id || ''}:${last?.id || ''}:${last?.path || ''}:${last?.bytes ?? ''}:${last?.sha256 || ''}`
}
