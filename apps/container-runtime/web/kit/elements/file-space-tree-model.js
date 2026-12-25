// Pure-Data Unified File Space Tree Model (`web/kit/elements/file-space-tree-model.js`)
// 100% DOM-free, recipe-agnostic directory builder, root normalizer, type-badge resolver & search filter.

const NATURAL_COLLATOR =
  typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
    : { compare: (a, b) => String(a || '').localeCompare(String(b || '')) }

export function formatSpaceBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n >= 1024 * 1024 * 1024) {
    const gb = n / (1024 * 1024 * 1024)
    return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(2)} GB`
  }
  if (n >= 1024 * 1024) {
    const mb = n / (1024 * 1024)
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
  }
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`
  return `${n} B`
}

function getExt(filename) {
  const name = String(filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function getFileSpaceTypeBadge(filename) {
  const ext = getExt(filename)
  switch (ext) {
    case '.md':
    case '.markdown':
      return { tag: 'MD', tone: 'indigo' }
    case '.docx':
    case '.doc':
    case '.wps':
    case '.rtf':
      return { tag: 'DOC', tone: 'glacier' }
    case '.xlsx':
    case '.xls':
    case '.csv':
      return { tag: 'XLS', tone: 'pass' }
    case '.pdf':
      return { tag: 'PDF', tone: 'rose' }
    case '.zip':
    case '.rar':
    case '.7z':
    case '.tar':
    case '.gz':
    case '.tgz':
      return { tag: 'ZIP', tone: 'amber' }
    case '.pptx':
    case '.ppt':
      return { tag: 'PPT', tone: 'amber' }
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.webp':
    case '.gif':
      return { tag: 'IMG', tone: 'pass' }
    case '.json':
    case '.yaml':
    case '.yml':
      return { tag: 'JSON', tone: 'amber' }
    case '.txt':
      return { tag: 'TXT', tone: 'neutral' }
    default:
      return {
        tag: ext ? ext.replace('.', '').toUpperCase().slice(0, 4) : 'FILE',
        tone: 'neutral',
      }
  }
}

export function isHiddenSpaceSystemFile(file) {
  if (!file) return true
  const mime = String(file.mimeType || '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  const filename = String(file.filename || '').trim()
  const relPath = String(file.path || '').replace(/\\/g, '/').trim()
  if (filename.startsWith('.ar-') || relPath.startsWith('.ar-') || relPath.includes('/.ar-')) {
    return true
  }
  if (relPath.startsWith('working/specialists/') || relPath.startsWith('specialists/')) {
    return true
  }
  return false
}

function splitDirectorySegments(file, rootKind = 'project') {
  const rawPath = String(file?.path || file?.filename || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
  const stripped = rawPath.replace(/^(?:inputs|working|deliverables)\//i, '')
  const parts = stripped.split('/').filter(Boolean)
  const dirParts = parts.length > 1 ? parts.slice(0, -1) : []

  if (rootKind === 'project' && file?.area === 'deliverables') {
    if (dirParts.length === 0) {
      return ['交付成稿']
    }
    if (/^v\d+(?:\.\d+)*$/i.test(dirParts[0]) || dirParts[0] === 'deliverables') {
      return ['交付成稿', ...dirParts]
    }
  }
  if (rootKind === 'project' && file?.area === 'working') {
    if (dirParts.length === 0) {
      return ['工作草稿']
    }
    if (dirParts[0] === 'working-drafts') {
      return ['工作草稿', ...dirParts.slice(1)]
    }
  }
  return dirParts
}

function finalizeFolderNode(node) {
  node.folders.sort((a, b) => {
    if (a.name === '交付成稿' && b.name !== '交付成稿') return -1
    if (b.name === '交付成稿' && a.name !== '交付成稿') return 1
    return NATURAL_COLLATOR.compare(a.name, b.name)
  })
  node.files.sort((a, b) => NATURAL_COLLATOR.compare(a.filename || a.path || '', b.filename || b.path || ''))

  let count = node.files.length
  let bytes = node.files.reduce((sum, f) => sum + (Number(f.bytes ?? f.sizeBytes) || 0), 0)

  for (const child of node.folders) {
    finalizeFolderNode(child)
    count += child.fileCount
    bytes += child.totalBytes
  }
  node.fileCount = count
  node.totalBytes = bytes
  return node
}

/**
 * Pure directory tree builder: parses flat or nested `relativePath` items into
 * real multi-level collapsible folders with recursive file counts & total bytes.
 */
export function buildDirectoryTree(files = [], { rootId = 'root', rootKind = 'project' } = {}) {
  const root = {
    key: `${rootId}::`,
    name: '',
    relPath: '',
    folders: [],
    files: [],
    fileCount: 0,
    totalBytes: 0,
  }
  const folderByRel = new Map([['', root]])

  const visible = (Array.isArray(files) ? files : []).filter((f) => !isHiddenSpaceSystemFile(f))
  for (const rawFile of visible) {
    const normalizedFile = {
      ...rawFile,
      id: rawFile.id || rawFile.fileId || '',
      bytes: Math.max(0, Number(rawFile.bytes ?? rawFile.sizeBytes ?? 0) || 0),
      spaceScope:
        rawFile.spaceScope ||
        rawFile.scope ||
        (rootKind === 'shared' ? 'shared_customer' : 'project'),
    }
    const dirSegments = splitDirectorySegments(normalizedFile, rootKind)
    let parent = root
    let accPath = ''
    for (const seg of dirSegments) {
      accPath = accPath ? `${accPath}/${seg}` : seg
      let child = folderByRel.get(accPath)
      if (!child) {
        child = {
          key: `${rootId}::${accPath}`,
          name: seg,
          relPath: accPath,
          folders: [],
          files: [],
          fileCount: 0,
          totalBytes: 0,
        }
        folderByRel.set(accPath, child)
        parent.folders.push(child)
      }
      parent = child
    }
    parent.files.push(normalizedFile)
  }

  return finalizeFolderNode(root)
}

/**
 * Normalize either `/api/container/v1/workspace/tree` server payload OR local client state
 * into a unified `AgentTeam`-style list of root folders (all active projects + optional `_通用资料`).
 */
export function buildFileSpaceRoots({
  workspaceTree = null,
  projects = [],
  activeProject = null,
  files = [],
  sharedSpaces = { studioFiles: [], customerFiles: [] },
  uploadingFiles = [],
} = {}) {
  const activeProjectId = activeProject?.id || null
  const pendingUploads = (Array.isArray(uploadingFiles) ? uploadingFiles : []).filter(Boolean)

  const roots = []
  const rootOrder = { project: 0, inbox: 1, shared: 2 }
  const seenProjectIds = new Set()

  if (workspaceTree && Array.isArray(workspaceTree.roots) && workspaceTree.roots.length > 0) {
    for (const rawRoot of workspaceTree.roots) {
      if (!rawRoot) continue
      const isInbox = rawRoot.kind === 'inbox'
      const rootId = rawRoot.id || (isInbox ? '__inbox__' : rawRoot.id)
      const isActiveProj = rawRoot.kind === 'project' && rawRoot.id === activeProjectId
      const sourceFiles =
        isActiveProj && Array.isArray(files) && files.length > 0
          ? files.map((f) => ({ ...f, projectId: activeProjectId, spaceScope: 'project' }))
          : Array.isArray(rawRoot.files)
            ? rawRoot.files
            : []
      const tree = buildDirectoryTree(sourceFiles, { rootId, rootKind: rawRoot.kind })
      const persistedNames = new Set(
        sourceFiles.map((f) => String(f?.filename || '').trim().toLowerCase()).filter(Boolean),
      )
      const rootUploads = isActiveProj
        ? pendingUploads.filter(
            (u) =>
              (!u.area || u.area === 'inputs' || u.area === 'working' || u.area === 'deliverables') &&
              !(u.status === 'done' && persistedNames.has(String(u.name || '').trim().toLowerCase())),
          )
        : []
      if (rawRoot.kind === 'project') seenProjectIds.add(rawRoot.id)
      roots.push({
        id: rootId,
        kind: rawRoot.kind,
        name: rawRoot.name || (isInbox ? '待整理来件 · 自由拖入' : rawRoot.kind === 'shared' ? '通用资料与模板' : '未命名项目'),
        slug: rawRoot.slug || null,
        projectId: rawRoot.kind === 'project' ? (rawRoot.projectId || rawRoot.id) : isInbox ? rawRoot.projectId || activeProjectId : null,
        status: rawRoot.status || null,
        isActive: isActiveProj,
        fileCount: tree.fileCount,
        totalBytes: tree.totalBytes,
        uploads: rootUploads,
        tree,
      })
    }
  } else {
    const projectList = []
    const added = new Set()
    if (activeProject?.id) {
      projectList.push(activeProject)
      added.add(activeProject.id)
    }
    for (const p of Array.isArray(projects) ? projects : []) {
      if (!p?.id || p.purgedAt || p.archivedAt || added.has(p.id)) continue
      projectList.push(p)
      added.add(p.id)
    }

    for (const proj of projectList) {
      const isActiveProj = proj.id === activeProjectId
      const projFiles = isActiveProj
        ? (Array.isArray(files) ? files : []).map((f) => ({
            ...f,
            projectId: proj.id,
            spaceScope: 'project',
          }))
        : Array.isArray(proj.files)
          ? proj.files.map((f) => ({ ...f, projectId: proj.id, spaceScope: 'project' }))
          : []
      const tree = buildDirectoryTree(projFiles, { rootId: proj.id, rootKind: 'project' })
      const persistedNames = new Set(
        projFiles.map((f) => String(f?.filename || '').trim().toLowerCase()).filter(Boolean),
      )
      const rootUploads = isActiveProj
        ? pendingUploads.filter(
            (u) =>
              (!u.area || u.area === 'inputs' || u.area === 'working' || u.area === 'deliverables') &&
              !(u.status === 'done' && persistedNames.has(String(u.name || '').trim().toLowerCase())),
          )
        : []
      seenProjectIds.add(proj.id)
      roots.push({
        id: proj.id,
        kind: 'project',
        name: proj.title || proj.name || '未命名项目',
        slug: null,
        projectId: proj.id,
        status: proj.status || null,
        isActive: isActiveProj,
        fileCount: tree.fileCount,
        totalBytes: tree.totalBytes,
        uploads: rootUploads,
        tree,
      })
    }

    const sharedCombined = [
      ...(Array.isArray(sharedSpaces?.customerFiles) ? sharedSpaces.customerFiles : []).map((f) => ({
        ...f,
        projectId: null,
        spaceScope: 'shared_customer',
        area: 'shared_customer',
      })),
      ...(Array.isArray(sharedSpaces?.studioFiles) ? sharedSpaces.studioFiles : []).map((f) => ({
        ...f,
        projectId: null,
        spaceScope: 'shared_studio',
        area: 'shared_studio',
      })),
    ].filter((f) => !isHiddenSpaceSystemFile(f))

    if (sharedCombined.length > 0) {
      const sharedTree = buildDirectoryTree(sharedCombined, {
        rootId: '__shared_common__',
        rootKind: 'shared',
      })
      roots.push({
        id: '__shared_common__',
        kind: 'shared',
        name: '通用资料与模板',
        slug: '_通用资料',
        projectId: null,
        status: null,
        isActive: false,
        fileCount: sharedTree.fileCount,
        totalBytes: sharedTree.totalBytes,
        uploads: [],
        tree: sharedTree,
      })
    }
  }

  roots.sort((a, b) => {
    if (a.kind !== b.kind) return rootOrder[a.kind] - rootOrder[b.kind]
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
    return 0
  })

  if (activeProjectId && !seenProjectIds.has(activeProjectId)) {
    const activeFiles = (Array.isArray(files) ? files : []).map((f) => ({
      ...f,
      projectId: activeProjectId,
      spaceScope: 'project',
    }))
    const tree = buildDirectoryTree(activeFiles, { rootId: activeProjectId, rootKind: 'project' })
    roots.unshift({
      id: activeProjectId,
      kind: 'project',
      name: activeProject.title || '当前项目',
      slug: null,
      projectId: activeProjectId,
      status: activeProject.status || null,
      isActive: true,
      fileCount: tree.fileCount,
      totalBytes: tree.totalBytes,
      uploads: pendingUploads,
      tree,
    })
  }

  return roots
}

function filterFolderNode(folder, needle, parentMatched, expandedKeys) {
  const folderMatches =
    parentMatched ||
    String(folder.name || '').toLowerCase().includes(needle) ||
    String(folder.relPath || '').toLowerCase().includes(needle)

  const matchedFiles = folderMatches
    ? [...folder.files]
    : folder.files.filter((f) => {
        const fname = String(f.filename || '').toLowerCase()
        const fpath = String(f.path || '').toLowerCase()
        return fname.includes(needle) || fpath.includes(needle)
      })

  const matchedFolders = []
  for (const sub of folder.folders) {
    const pruned = filterFolderNode(sub, needle, folderMatches, expandedKeys)
    if (pruned) matchedFolders.push(pruned)
  }

  if (!folderMatches && matchedFiles.length === 0 && matchedFolders.length === 0) {
    return null
  }

  const fileCount =
    matchedFiles.length + matchedFolders.reduce((sum, sub) => sum + sub.fileCount, 0)
  const totalBytes =
    matchedFiles.reduce((sum, f) => sum + (Number(f.bytes ?? f.sizeBytes) || 0), 0) +
    matchedFolders.reduce((sum, sub) => sum + sub.totalBytes, 0)

  if (folder.relPath) {
    expandedKeys.add(folder.key)
  }

  return {
    ...folder,
    folders: matchedFolders,
    files: matchedFiles,
    fileCount,
    totalBytes,
  }
}

export function filterFileSpaceRoots(roots = [], rawQuery = '') {
  const needle = String(rawQuery || '').trim().toLowerCase()
  if (!needle) {
    return {
      roots,
      query: '',
      matchedFilesCount: roots.reduce((s, r) => s + r.fileCount, 0),
      autoExpandedKeys: new Set(),
    }
  }

  const autoExpandedKeys = new Set()
  const filtered = []
  let matchedFilesCount = 0

  for (const root of roots) {
    const rootMatches =
      String(root.name || '').toLowerCase().includes(needle) ||
      String(root.slug || '').toLowerCase().includes(needle)
    const prunedTree = filterFolderNode(root.tree, needle, rootMatches, autoExpandedKeys)
    if (rootMatches || (prunedTree && (prunedTree.fileCount > 0 || prunedTree.folders.length > 0))) {
      const nextTree = prunedTree || root.tree
      autoExpandedKeys.add(root.id)
      matchedFilesCount += nextTree.fileCount
      filtered.push({
        ...root,
        fileCount: nextTree.fileCount,
        totalBytes: nextTree.totalBytes,
        tree: nextTree,
      })
    }
  }

  return { roots: filtered, query: needle, matchedFilesCount, autoExpandedKeys }
}
