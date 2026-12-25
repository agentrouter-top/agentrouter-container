// Universal Domain-Agnostic Dual-Pane Workspace & Artifact Canvas Base.
// Left pane: Conversation Workroom + Composer.
// Right pane: Pluggable Artifact Canvas slot (`registerCanvasViewer`).
// Supports BOTH Project Space files (`project`) AND Shared Space files (`shared_customer` / `shared_studio`),
// desktop split-screen with draggable hairline resize handle, mobile full-height sheet,
// file switcher pills with space badges, version switcher, and Quote-to-Chat bridge.

import {
  buildFileDownloadUrl,
  buildFileExportUrl,
  createAnnotation as apiCreateAnnotation,
  fetchFileArrayBuffer,
  fetchSharedFileArrayBuffer,
  saveDraftFile as apiSaveDraftFile,
  sharedFileContentUrl,
  sharedFileExportUrl,
  updateAnnotation as apiUpdateAnnotation,
} from './api.js'
import { formatBytes } from './state.js'

export const DEFAULT_ANNOTATION_PRESETS = [
  { id: 'revise', label: '需修订', intent: 'revise', tone: 'accent', requiresComment: false },
  { id: 'verify', label: '待核实', intent: 'verify', tone: 'warn', requiresComment: false },
  { id: 'flag_risk', label: '风险标记', intent: 'flag_risk', tone: 'danger', requiresComment: false },
  { id: 'approve', label: '已确认', intent: 'approve', tone: 'success', requiresComment: false },
]

const registeredViewers = []
const WIDTH_STORAGE_KEY = 'ar_workspace_chat_pct'
const DEFAULT_CHAT_PCT = 43
const MIN_CHAT_PCT = 30
const MAX_CHAT_PCT = 62

const PREVIEWABLE_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.docx',
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.csv',
  '.xlsx',
  '.xls',
  '.json',
])

const IMAGE_MIME_SET = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function registerCanvasViewer(viewerDef) {
  if (!viewerDef || !viewerDef.id || typeof viewerDef.match !== 'function' || typeof viewerDef.mount !== 'function') {
    throw new Error('Invalid canvas viewer definition')
  }
  const idx = registeredViewers.findIndex((v) => v.id === viewerDef.id)
  if (idx >= 0) registeredViewers[idx] = viewerDef
  else registeredViewers.push(viewerDef)
  registeredViewers.sort((a, b) => (b.priority || 0) - (a.priority || 0))
}

export function unregisterCanvasViewer(viewerId) {
  const idx = registeredViewers.findIndex((v) => v.id === viewerId)
  if (idx < 0) return false
  registeredViewers.splice(idx, 1)
  return true
}

export function listRegisteredCanvasViewers() {
  return [...registeredViewers]
}

export function getFileExtension(filename) {
  const name = String(filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function resolveFileSpaceScope(file) {
  const raw = file?.spaceScope || file?.scope || 'project'
  if (raw === 'shared_studio' || raw === 'shared_customer') return raw
  return 'project'
}

export function isSharedSpaceScope(scope) {
  return scope === 'shared_studio' || scope === 'shared_customer'
}

export function isInternalAgentFile(file) {
  if (!file) return true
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

export function showPreExportGuardDialog({ placeholderCount, filename, onConfirm } = {}) {
  const count = Math.max(1, Number(placeholderCount) || 0)
  const cleanName = String(filename || '当前文稿').replace(/\.(md|markdown)$/i, '').trim() || '当前文稿'
  if (typeof document === 'undefined') {
    if (typeof onConfirm === 'function') onConfirm()
    return null
  }

  document.getElementById('export-guard-dialog')?.remove()

  const backdrop = document.createElement('div')
  backdrop.id = 'export-guard-dialog'
  backdrop.className = 'modal-backdrop export-guard-backdrop'
  backdrop.setAttribute('role', 'dialog')
  backdrop.setAttribute('aria-modal', 'true')
  backdrop.setAttribute('aria-labelledby', 'export-guard-title')

  const card = document.createElement('div')
  card.className = 'export-guard-card'

  const badge = document.createElement('div')
  badge.className = 'export-guard-badge'
  badge.textContent = '导出前确认'

  const title = document.createElement('h3')
  title.id = 'export-guard-title'
  title.className = 'export-guard-title'
  title.textContent = `还有 ${count} 处待完善项`

  const body = document.createElement('p')
  body.className = 'export-guard-body'
  body.textContent = `当前文稿「${cleanName}」尚有 ${count} 处待补充内容，建议在画布中替换后再导出正式版。`

  const actions = document.createElement('div')
  actions.className = 'export-guard-actions'

  const stayBtn = document.createElement('button')
  stayBtn.type = 'button'
  stayBtn.className = 'export-guard-btn is-secondary'
  stayBtn.textContent = '留在画布完善'

  const proceedBtn = document.createElement('button')
  proceedBtn.type = 'button'
  proceedBtn.className = 'export-guard-btn is-primary'
  proceedBtn.textContent = '继续导出 Word'

  const closeDialog = () => {
    document.removeEventListener('keydown', onKeyDown)
    backdrop.remove()
  }

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      closeDialog()
    }
  }

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) closeDialog()
  })
  stayBtn.addEventListener('click', closeDialog)
  proceedBtn.addEventListener('click', () => {
    closeDialog()
    onConfirm?.()
  })

  document.addEventListener('keydown', onKeyDown)
  actions.append(stayBtn, proceedBtn)
  card.append(badge, title, body, actions)
  backdrop.appendChild(card)
  document.body.appendChild(backdrop)
  stayBtn.focus?.()
  return backdrop
}

export function isCanvasPreviewableFile(file) {
  if (!file) return false
  const mime = String(file.mimeType || '').toLowerCase()
  const ext = getFileExtension(file.filename)
  if (ext === '.svg' || mime === 'image/svg+xml') return false
  if (mime.startsWith('audio/')) return false
  if (PREVIEWABLE_EXTS.has(ext)) return true
  if (
    mime.startsWith('text/') ||
    mime === 'application/pdf' ||
    mime === 'application/json' ||
    mime.includes('wordprocessingml') ||
    IMAGE_MIME_SET.has(mime)
  ) {
    return true
  }
  return registeredViewers.some((v) => {
    try {
      return Boolean(v.match(file))
    } catch {
      return false
    }
  })
}

function normalizeCanvasFile(raw, defaultScope = 'project') {
  if (!raw) return null
  const scope = resolveFileSpaceScope({ ...raw, spaceScope: raw.spaceScope || raw.scope || defaultScope })
  return {
    ...raw,
    id: raw.id || raw.fileId,
    bytes: Number(raw.bytes ?? raw.sizeBytes ?? 0),
    sizeBytes: Number(raw.sizeBytes ?? raw.bytes ?? 0),
    spaceScope: scope,
    scope,
    area: isSharedSpaceScope(scope) ? scope : (raw.area || 'deliverables'),
  }
}

function extractVersionFromFilename(filename) {
  const base = String(filename || '').replace(/\.[^.]+$/, '')
  const m = base.match(/(?:^|[_\-\s])(v\d+(?:\.\d+)*)$/i)
  return m ? m[1].toLowerCase() : null
}

function stripVersionFromBasename(filename) {
  const base = String(filename || '').replace(/\.[^.]+$/, '')
  const stripped = base.replace(/[_\-\s]*v\d+(?:\.\d+)*$/i, '').trim()
  return stripped || base
}

function parseVersionSortKey(ver) {
  const m = String(ver || '').match(/(\d+(?:\.\d+)*)/)
  if (!m) return null
  return m[1].split('.').map((n) => Number(n) || 0)
}

function compareVersionEntries(a, b) {
  if (Boolean(a.isWorkingDraft) !== Boolean(b.isWorkingDraft)) {
    return a.isWorkingDraft ? 1 : -1
  }
  const va = parseVersionSortKey(a.versionLabel)
  const vb = parseVersionSortKey(b.versionLabel)
  if (va && vb) {
    const len = Math.max(va.length, vb.length)
    for (let i = 0; i < len; i += 1) {
      const diff = (va[i] || 0) - (vb[i] || 0)
      if (diff !== 0) return diff
    }
  }
  if (a.bundleSeq !== b.bundleSeq) return a.bundleSeq - b.bundleSeq
  return String(a.file.createdAt || '').localeCompare(String(b.file.createdAt || ''))
}

function buildBundleMetadataMap(events) {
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

export function getFileKindBadge(filename) {
  const ext = getFileExtension(filename)
  switch (ext) {
    case '.md':
    case '.markdown':
      return { tag: 'MD', tone: 'indigo' }
    case '.docx':
    case '.doc':
      return { tag: 'DOC', tone: 'glacier' }
    case '.pdf':
      return { tag: 'PDF', tone: 'rose' }
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.webp':
    case '.gif':
      return { tag: 'IMG', tone: 'pass' }
    case '.csv':
    case '.xlsx':
    case '.xls':
      return { tag: 'TBL', tone: 'pass' }
    case '.json':
      return { tag: 'JSON', tone: 'amber' }
    case '.txt':
      return { tag: 'TXT', tone: 'neutral' }
    default:
      return { tag: ext ? ext.replace('.', '').toUpperCase().slice(0, 4) : 'FILE', tone: 'neutral' }
  }
}

export function countVisibleProjectFiles(files = []) {
  return (Array.isArray(files) ? files : []).filter(
    (f) => f && !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f),
  ).length
}

export function attachGlobalSpaceDropController({
  target = typeof window !== 'undefined' ? window : null,
  overlayEl = null,
  titleEl = null,
  subEl = null,
  isEnabled = () => true,
  resolveDropScope = () => 'project',
  extractFiles = null,
  onScanStart = null,
  onDropProjectFiles,
  onDropSharedFiles,
} = {}) {
  if (!target) return { destroy() {}, hide() {} }

  let dragDepth = 0

  const hasFiles = (e) => {
    const dt = e?.dataTransfer
    if (!dt) return false
    const types = Array.from(dt.types || [])
    if (types.includes('Files')) return true
    return Boolean(dt.files && dt.files.length > 0)
  }

  const syncOverlayCopy = (scope) => {
    if (!overlayEl) return
    const isShared = scope === 'shared_customer'
    overlayEl.dataset.dropScope = isShared ? 'shared_customer' : 'project'
    if (titleEl) {
      titleEl.textContent = isShared
        ? '松开即可放入「共享空间」· 后续项目自动复用'
        : '松开即可放入「项目空间」· 协作团队将自动查阅'
    }
    if (subEl) {
      subEl.textContent = isShared
        ? '支持拖拽文件或整个文件夹（自动读取子目录，后台分批同步）'
        : '支持拖拽任意资料文件或整个文件夹，后台自动同步且不打断当前工作'
    }
  }

  const hide = () => {
    dragDepth = 0
    if (overlayEl) {
      overlayEl.classList.add('hidden')
      delete overlayEl.dataset.dropScope
    }
  }

  const onDragEnter = (e) => {
    if (!isEnabled() || !hasFiles(e)) return
    e.preventDefault()
    dragDepth += 1
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    syncOverlayCopy(scope)
    overlayEl?.classList.remove('hidden')
  }

  const onDragOver = (e) => {
    if (!isEnabled() || !hasFiles(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    syncOverlayCopy(scope)
    overlayEl?.classList.remove('hidden')
  }

  const onDragLeave = (e) => {
    if (!hasFiles(e)) return
    dragDepth = Math.max(0, dragDepth - 1)
    const leftViewport =
      Boolean(e.isTrusted) &&
      e.relatedTarget === null &&
      typeof window !== 'undefined' &&
      (e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight)
    if (dragDepth === 0 || leftViewport) {
      hide()
    }
  }

  const deliverExtracted = (scope, extracted) => {
    const isRich = extracted && !Array.isArray(extracted) && Array.isArray(extracted.files)
    const files = isRich ? extracted.files : Array.from(extracted || [])
    const meta = isRich ? extracted : null
    if (files.length === 0 && !meta) return
    if (scope === 'shared_customer') {
      void onDropSharedFiles?.(files, meta)
    } else {
      void onDropProjectFiles?.(files, meta)
    }
  }

  const onDrop = (e) => {
    if (!isEnabled() || !hasFiles(e)) return
    e.preventDefault()
    e.stopPropagation()
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    if (typeof extractFiles === 'function') {
      // Must call extractFiles synchronously inside drop event before DataTransfer clears.
      const maybePromise = extractFiles(e.dataTransfer, { scope })
      hide()
      if (maybePromise && typeof maybePromise.then === 'function') {
        onScanStart?.({ scope })
        void maybePromise.then(
          (result) => deliverExtracted(scope, result),
          () => deliverExtracted(scope, { files: [], skippedJunkCount: 0, skippedErrorCount: 1, warnings: ['读取文件夹内容失败，请重试'] }),
        )
      } else {
        deliverExtracted(scope, maybePromise)
      }
      return
    }
    const dropped = Array.from(e.dataTransfer?.files || [])
    hide()
    if (dropped.length === 0) return
    if (scope === 'shared_customer') {
      void onDropSharedFiles?.(dropped)
    } else {
      void onDropProjectFiles?.(dropped)
    }
  }

  const onReset = () => {
    if (dragDepth > 0 || (overlayEl && !overlayEl.classList.contains('hidden'))) {
      hide()
    }
  }

  target.addEventListener('dragenter', onDragEnter)
  target.addEventListener('dragover', onDragOver)
  target.addEventListener('dragleave', onDragLeave)
  target.addEventListener('drop', onDrop)
  target.addEventListener('dragend', onReset)
  target.addEventListener('blur', onReset)

  return {
    hide,
    getDragDepth: () => dragDepth,
    destroy() {
      hide()
      target.removeEventListener('dragenter', onDragEnter)
      target.removeEventListener('dragover', onDragOver)
      target.removeEventListener('dragleave', onDragLeave)
      target.removeEventListener('drop', onDrop)
      target.removeEventListener('dragend', onReset)
      target.removeEventListener('blur', onReset)
    },
  }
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

function loadSavedChatPct() {
  try {
    const raw = Number(localStorage.getItem(WIDTH_STORAGE_KEY))
    if (Number.isFinite(raw) && raw >= MIN_CHAT_PCT && raw <= MAX_CHAT_PCT) {
      return raw
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_CHAT_PCT
}

function saveChatPct(pct) {
  try {
    localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(pct * 10) / 10))
  } catch {
    // ignore storage errors
  }
}

function createIconSvg(pathD) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('ui-icon')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.6')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

function mountFallbackViewer(container, ctx) {
  const wrap = document.createElement('div')
  wrap.className = 'canvas-fallback-card'

  const badge = document.createElement('div')
  badge.className = 'canvas-fallback-badge'
  badge.textContent = (getFileExtension(ctx.file.filename) || 'FILE').replace('.', '').toUpperCase()

  const title = document.createElement('h3')
  title.className = 'canvas-fallback-title'
  title.textContent = ctx.file.filename

  const meta = document.createElement('p')
  meta.className = 'canvas-fallback-meta'
  meta.textContent = `${formatBytes(ctx.file.bytes)} · ${ctx.file.mimeType || '未知格式'} · 暂不支持在线预览，请直接下载查看原文件。`

  const dl = document.createElement('a')
  dl.className = 'btn btn-primary btn-touch'
  dl.href = ctx.getDownloadUrl(ctx.file.id)
  dl.target = '_blank'
  dl.rel = 'noopener'
  dl.textContent = '下载原文件'

  wrap.append(badge, title, meta, dl)
  container.replaceChildren(wrap)
  return { destroy() {} }
}

export function createWorkspaceCanvasController({
  appEl,
  splitEl,
  resizerEl,
  paneEl,
  canvasRegistry = null,
  onQuoteToChat,
  onOpenStateChange,
  onShowToast,
  onAnnotationCreated,
  onDraftSaved,
  onFocusTimelineEvent,
  onOpenSpaceDrawer,
  onRespondCard,
  onUploadProjectFiles,
  onQuotaBlocked,
  onSubmitStaged,
  onClearStaged,
} = {}) {
  let definition = null
  let project = null
  let files = []
  let events = []
  let annotations = []
  let annotationPresets = [...DEFAULT_ANNOTATION_PRESETS]
  let sharedSpaces = { studioFiles: [], customerFiles: [] }
  let activeCanvasRegistry = null
  const localViewers = []
  let catalog = {
    groups: [],
    fileIdToGroup: new Map(),
    bundleMap: new Map(),
    visibleFiles: [],
    projectVisible: [],
  }

  function registerViewer(viewerDef) {
    if (!viewerDef || !viewerDef.id || typeof viewerDef.match !== 'function' || typeof viewerDef.mount !== 'function') {
      throw new Error('Invalid canvas viewer definition')
    }
    const idx = localViewers.findIndex((v) => v.id === viewerDef.id)
    if (idx >= 0) localViewers[idx] = viewerDef
    else localViewers.push(viewerDef)
    localViewers.sort((a, b) => (b.priority || 0) - (a.priority || 0))
  }

  function unregisterViewer(viewerId) {
    const idx = localViewers.findIndex((v) => v.id === viewerId)
    if (idx < 0) return false
    localViewers.splice(idx, 1)
    return true
  }

  function listViewers() {
    const byId = new Map()
    for (const v of registeredViewers) {
      byId.set(v.id, v)
    }
    for (const v of localViewers) {
      byId.set(v.id, v)
    }
    return Array.from(byId.values()).sort((a, b) => (b.priority || 0) - (a.priority || 0))
  }

  function getActivePluginDescriptor() {
    if (!activeCanvasRegistry || !definition?.canvasPluginId) return null
    return activeCanvasRegistry.getPlugin?.(definition.canvasPluginId) || null
  }

  function prefersAllAnnotationsForRecipe() {
    const plugin = getActivePluginDescriptor()
    if (plugin) return Boolean(plugin.prefersAllAnnotations)
    return definition?.canvasPluginId === 'sheet'
  }

  function deriveMatchCapabilities() {
    const list = Array.isArray(definition?.primitives) ? definition.primitives : []
    const enabled = {}
    for (const p of list) {
      if (p?.id) enabled[p.id] = p.enabled !== false
    }
    return {
      primitives: enabled,
      canvasPluginId: definition?.canvasPluginId || null,
      workspaceAccess: definition?.spacePolicy?.workspaceAccess || 'subject_only',
    }
  }

  function isFilePreviewableForController(file) {
    if (!file) return false
    const ext = getFileExtension(file.filename)
    const mime = String(file.mimeType || '').toLowerCase()
    if (ext === '.svg' || mime === 'image/svg+xml') return false
    if (mime.startsWith('audio/')) return false
    if (isCanvasPreviewableFile(file)) return true
    const matchCtx = {
      definition,
      recipe: definition,
      project,
      files,
      events,
      sharedSpaces,
      annotations,
      annotationPresets,
      capabilities: deriveMatchCapabilities(),
    }
    if (activeCanvasRegistry) {
      try {
        if (
          activeCanvasRegistry.resolveCanvasPlugin({
            file,
            recipe: definition,
            definition,
            capabilities: matchCtx.capabilities,
            context: matchCtx,
          })
        ) {
          return true
        }
      } catch {
        // fall through to viewer list
      }
    }
    return localViewers.some((v) => {
      try {
        return Boolean(v.match(file, matchCtx))
      } catch {
        return false
      }
    })
  }

  const VIRTUAL_OPS_FILE_ID = '__ops_live_canvas__'

  function findPrimaryPluginArtifact() {
    const primaryNames = Array.isArray(definition?.canvasPolicy?.primaryArtifactFilenames)
      ? definition.canvasPolicy.primaryArtifactFilenames
      : []
    if (primaryNames.length === 0) return null
    for (const name of primaryNames) {
      const hit = catalog.groups.find(
        (g) => g.spaceScope === 'project' && g.latest?.file?.filename === name,
      )
      if (hit?.latest?.file) return hit.latest.file
    }
    return null
  }

  function hasLiveOpsSignalContext() {
    if (definition?.canvasPluginId !== 'ops-canvas' || !project) return false
    return Boolean(
      project.intakeData?.signalCase ||
        events.some(
          (e) =>
            e?.payload?.kind === 'signal_received' ||
            e?.payload?.card?.type === 'approval_gate',
        ),
    )
  }

  function buildVirtualOpsCanvasFile() {
    const primaryName = definition?.canvasPolicy?.primaryArtifactFilenames?.[0] || 'ops-decision.json'
    return {
      id: VIRTUAL_OPS_FILE_ID,
      filename: primaryName,
      area: definition?.spacePolicy?.decisionArtifactArea || 'deliverables',
      mimeType: 'application/json',
      bytes: 0,
      spaceScope: 'project',
      scope: 'project',
      isVirtualOpsCanvas: true,
    }
  }

  let isOpen = false
  let activeFile = null
  let activeMountCleanup = null
  let activeViewerHandle = null
  let activeCtx = null
  let isExplicitOperator = false
  let activeHeaderEl = null
  let activeUpdateBannerEl = null
  let activeBodyHost = null
  let spaceDrawerOpen = false
  let spaceBadgePulseTimer = null
  let isDiffModeActive = false
  let canvasActivities = []
  let openToken = 0
  let hasCustomChatPct = false
  try {
    const savedRaw = localStorage.getItem(WIDTH_STORAGE_KEY)
    hasCustomChatPct = Boolean(savedRaw && Number.isFinite(Number(savedRaw)))
  } catch {
    hasCustomChatPct = false
  }
  let chatWidthPct = loadSavedChatPct()

  // Cache fetched buffers per space+fileId+sha256 to make switching tabs/versions instant
  const bufferCache = new Map()

  function applyChatWidth(pct) {
    chatWidthPct = Math.max(MIN_CHAT_PCT, Math.min(MAX_CHAT_PCT, pct))
    if (splitEl) {
      splitEl.style.setProperty('--workspace-chat-width', `${chatWidthPct}%`)
    }
    if (appEl) {
      appEl.style.setProperty('--workspace-chat-width', `${chatWidthPct}%`)
    }
  }
  applyChatWidth(chatWidthPct)

  // Drag-to-resize handle
  if (resizerEl && splitEl) {
    let dragging = false
    let activePointerId = null

    const onPointerMove = (e) => {
      if (!dragging) return
      const rect = splitEl.getBoundingClientRect()
      if (rect.width <= 0) return
      const pct = ((e.clientX - rect.left) / rect.width) * 100
      applyChatWidth(pct)
    }

    const endDrag = () => {
      if (!dragging) return
      dragging = false
      splitEl.classList.remove('is-resizing')
      if (activePointerId !== null) {
        try {
          resizerEl.releasePointerCapture(activePointerId)
        } catch {
          // ignore
        }
        activePointerId = null
      }
      saveChatPct(chatWidthPct)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
    }

    resizerEl.addEventListener('pointerdown', (e) => {
      if (window.innerWidth < 1024) return
      e.preventDefault()
      dragging = true
      activePointerId = e.pointerId
      splitEl.classList.add('is-resizing')
      try {
        resizerEl.setPointerCapture(e.pointerId)
      } catch {
        // ignore
      }
      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', endDrag)
      window.addEventListener('pointercancel', endDrag)
    })

    resizerEl.addEventListener('dblclick', () => {
      applyChatWidth(DEFAULT_CHAT_PCT)
      saveChatPct(chatWidthPct)
    })

    resizerEl.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        applyChatWidth(chatWidthPct - 2)
        saveChatPct(chatWidthPct)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        applyChatWidth(chatWidthPct + 2)
        saveChatPct(chatWidthPct)
      }
    })
  }

  function unmountActiveViewer() {
    if (typeof activeMountCleanup === 'function') {
      try {
        activeMountCleanup()
      } catch {
        // ignore cleanup errors
      }
    }
    activeMountCleanup = null
    activeViewerHandle = null
    activeCtx = null
  }

  function clearUpdateBanner() {
    if (activeUpdateBannerEl) {
      activeUpdateBannerEl.remove()
      activeUpdateBannerEl = null
    }
  }

  function getActivitiesForFile(targetFile) {
    if (!targetFile || !Array.isArray(canvasActivities) || canvasActivities.length === 0) return []
    const group = catalog.fileIdToGroup.get(targetFile.id)
    const groupFileIds = new Set([targetFile.id])
    if (group) {
      for (const v of group.versions || []) {
        if (v?.file?.id) groupFileIds.add(v.file.id)
      }
    }
    const targetName = String(targetFile.filename || '').toLowerCase()
    return canvasActivities.filter((act) => {
      if (!act || act.action === 'idle') return false
      if (act.targetId && groupFileIds.has(act.targetId)) return true
      if (act.filename && targetName && act.filename.toLowerCase() === targetName) return true
      return false
    })
  }

  function renderHeaderActivityBadge() {
    // Single Source of Truth: specialist status lives in L2 bar & subtle heading markers;
    // suppress duplicate header activity pill shouting.
  }

  function syncHeaderSpaceTrigger() {
    if (!activeHeaderEl) return
    const btn = activeHeaderEl.querySelector('#btn-canvas-space-tree')
    if (!btn) return
    btn.classList.toggle('is-active', spaceDrawerOpen)
    btn.setAttribute('aria-expanded', String(spaceDrawerOpen))
    const countEl = btn.querySelector('.canvas-space-count')
    if (countEl) {
      const visibleCount = countVisibleProjectFiles(files)
      if (visibleCount > 0) {
        countEl.textContent = String(visibleCount)
        countEl.classList.remove('hidden')
      } else {
        countEl.textContent = ''
        countEl.classList.add('hidden')
      }
    }
  }

  function setSpaceDrawerOpen(open) {
    spaceDrawerOpen = Boolean(open)
    syncHeaderSpaceTrigger()
  }

  function pulseSpaceBadge() {
    syncHeaderSpaceTrigger()
    if (!activeHeaderEl) return
    const btn = activeHeaderEl.querySelector('#btn-canvas-space-tree')
    if (!btn) return
    btn.classList.remove('is-just-dropped')
    void btn.offsetWidth
    btn.classList.add('is-just-dropped')
    if (spaceBadgePulseTimer) clearTimeout(spaceBadgePulseTimer)
    spaceBadgePulseTimer = setTimeout(() => {
      btn.classList.remove('is-just-dropped')
      spaceBadgePulseTimer = null
    }, 1700)
  }

  function syncOpenClasses() {
    if (appEl) appEl.classList.toggle('has-canvas-open', isOpen)
    if (splitEl) splitEl.classList.toggle('is-canvas-open', isOpen)
    if (resizerEl) resizerEl.classList.toggle('hidden', !isOpen)
    if (paneEl) paneEl.classList.toggle('hidden', !isOpen)
    onOpenStateChange?.(isOpen, activeFile)
  }

  async function flushUnsavedDraft() {
    if (!activeViewerHandle) return true
    if (typeof activeViewerHandle.flushPendingDraft === 'function') {
      return Boolean(await activeViewerHandle.flushPendingDraft())
    }
    return true
  }

  function hasUnsavedChanges() {
    return Boolean(activeViewerHandle?.hasUnsavedChanges?.())
  }

  function finishCloseSync() {
    if (!isOpen && !activeFile) return true
    openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    if (spaceBadgePulseTimer) {
      clearTimeout(spaceBadgePulseTimer)
      spaceBadgePulseTimer = null
    }
    isOpen = false
    isDiffModeActive = false
    activeFile = null
    activeHeaderEl = null
    activeBodyHost = null
    fileTabsResizeObserver?.disconnect()
    fileTabsResizeObserver = null
    if (paneEl) {
      paneEl.classList.remove('is-diff-active')
      paneEl.replaceChildren()
    }
    syncOpenClasses()
    return true
  }

  function close({ skipFlush = false } = {}) {
    if (!isOpen && !activeFile) return true
    if (
      !skipFlush &&
      activeViewerHandle?.hasUnsavedChanges?.() &&
      typeof activeViewerHandle?.flushPendingDraft === 'function'
    ) {
      return flushUnsavedDraft().then((saved) => {
        if (
          !saved &&
          typeof window !== 'undefined' &&
          !window.confirm('自动保存草稿失败，关闭画布将丢失未保存修改，确定继续吗？')
        ) {
          return false
        }
        return finishCloseSync()
      })
    }
    return finishCloseSync()
  }

  function invalidateBufferCache(fileIds = []) {
    const idSet = new Set((Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean))
    if (idSet.size === 0) {
      bufferCache.clear()
      return
    }
    for (const key of [...bufferCache.keys()]) {
      for (const id of idSet) {
        if (key.includes(`:${id}:`)) {
          bufferCache.delete(key)
          break
        }
      }
    }
  }

  function getAnnotationsForFile(targetFile) {
    if (!targetFile) return []
    const targetIds = new Set([targetFile.id])
    const rawVer = typeof targetFile.version === 'string' ? targetFile.version : ''
    if (rawVer.startsWith('draft:')) {
      targetIds.add(rawVer.slice('draft:'.length))
    }
    const group = catalog.fileIdToGroup.get(targetFile.id)
    if (group) {
      const targetGroupEntry = group.versions.find((v) => v.file.id === targetFile.id)
      if (targetGroupEntry?.sourceFileId) {
        targetIds.add(targetGroupEntry.sourceFileId)
      }
    }
    return annotations.filter((ann) => targetIds.has(ann.targetId))
  }

  function findKnownFileById(fileId) {
    if (fileId === VIRTUAL_OPS_FILE_ID) {
      const realPrimary = findPrimaryPluginArtifact()
      if (realPrimary) return realPrimary
      if (hasLiveOpsSignalContext()) return buildVirtualOpsCanvasFile()
      return null
    }
    const inProj = files.find((f) => f.id === fileId)
    if (inProj) return normalizeCanvasFile(inProj, 'project')
    const inCust = (sharedSpaces?.customerFiles || []).find((f) => f.id === fileId)
    if (inCust) return normalizeCanvasFile(inCust, 'shared_customer')
    const inStudio = (sharedSpaces?.studioFiles || []).find((f) => f.id === fileId)
    if (inStudio) return normalizeCanvasFile(inStudio, 'shared_studio')
    return null
  }

  function resolveFileByIdOrObj(fileOrId) {
    if (!fileOrId) return null
    if (typeof fileOrId === 'string') {
      return findKnownFileById(fileOrId)
    }
    if (fileOrId.isVirtualOpsCanvas || fileOrId.id === VIRTUAL_OPS_FILE_ID) {
      return findKnownFileById(VIRTUAL_OPS_FILE_ID) || buildVirtualOpsCanvasFile()
    }
    const id = fileOrId.id || fileOrId.fileId
    if (id) {
      const known = findKnownFileById(id)
      if (known) return known
    }
    const scope = resolveFileSpaceScope(fileOrId)
    return normalizeCanvasFile(
      {
        ...fileOrId,
        id: id || '',
        filename: fileOrId.filename || 'document',
        mimeType: fileOrId.mimeType || '',
        bytes: fileOrId.bytes ?? fileOrId.sizeBytes ?? 0,
        area: isSharedSpaceScope(scope) ? scope : fileOrId.area || 'deliverables',
        version: fileOrId.version || null,
        sha256: fileOrId.sha256 || '',
      },
      scope,
    )
  }

  async function cachedFetchBufferForFile(fileObjOrId, fallbackScope = 'project') {
    const resolved =
      typeof fileObjOrId === 'string'
        ? findKnownFileById(fileObjOrId) || { id: fileObjOrId, spaceScope: fallbackScope, sha256: '' }
        : normalizeCanvasFile(fileObjOrId, fallbackScope)

    const scope = resolveFileSpaceScope(resolved)
    const fileId = resolved.id
    if (isSharedSpaceScope(scope)) {
      const cacheKey = `space:${scope}:${fileId}:${resolved.sha256 || ''}`
      if (bufferCache.has(cacheKey)) {
        return bufferCache.get(cacheKey).slice(0)
      }
      const buf = await fetchSharedFileArrayBuffer(fileId)
      bufferCache.set(cacheKey, buf)
      return buf.slice(0)
    }

    if (!project) throw new Error('No active project')
    const cacheKey = `project:${project.id}:${fileId}:${resolved.sha256 || ''}`
    if (bufferCache.has(cacheKey)) {
      return bufferCache.get(cacheKey).slice(0)
    }
    const buf = await fetchFileArrayBuffer(project.id, fileId)
    bufferCache.set(cacheKey, buf)
    return buf.slice(0)
  }

  async function cachedFetchTextForFile(fileObjOrId, fallbackScope = 'project') {
    const buf = await cachedFetchBufferForFile(fileObjOrId, fallbackScope)
    return new TextDecoder('utf-8').decode(buf)
  }

  function buildHeaderShell(targetFile, existingActionsSlot = null) {
    const targetScope = targetFile ? resolveFileSpaceScope(targetFile) : 'project'
    const isSharedTarget = isSharedSpaceScope(targetScope)

    const group = targetFile ? catalog.fileIdToGroup.get(targetFile.id) || null : null
    const versions = group ? group.versions : []
    const currentVersionIdx = targetFile ? versions.findIndex((v) => v.file.id === targetFile.id) : -1
    const currentEntry = currentVersionIdx >= 0 ? versions[currentVersionIdx] : null
    const currentVersionLabel = !targetFile || isSharedTarget
      ? null
      : currentEntry?.versionLabel ||
        (typeof targetFile.version === 'string' && targetFile.version.startsWith('draft:')
          ? '草稿'
          : targetFile.version) ||
        extractVersionFromFilename(targetFile.filename) ||
        null

    let previousVersionEntry = null
    let nextVersionEntry = null
    if (!isSharedTarget && versions.length > 1 && currentVersionIdx >= 0) {
      if (currentVersionIdx > 0) {
        previousVersionEntry = versions[currentVersionIdx - 1]
      }
      if (currentVersionIdx < versions.length - 1) {
        nextVersionEntry = versions[currentVersionIdx + 1]
      }
    }

    const header = document.createElement('div')
    header.className = 'canvas-topbar'

    // Row 1 (<= 48px): Mobile back + Space Explorer toggle + File switcher tabs + Close button
    const tabsRow = document.createElement('div')
    tabsRow.className = 'canvas-tabs-row'

    const mobileBackBtn = document.createElement('button')
    mobileBackBtn.type = 'button'
    mobileBackBtn.className = 'canvas-mobile-back'
    mobileBackBtn.id = 'btn-canvas-mobile-back'
    mobileBackBtn.append(
      createIconSvg('M12 5l-5 5 5 5'),
      document.createTextNode('返回对话'),
    )
    mobileBackBtn.addEventListener('click', () => {
      void close()
    })
    tabsRow.appendChild(mobileBackBtn)

    const spaceToggleBtn = document.createElement('button')
    spaceToggleBtn.type = 'button'
    spaceToggleBtn.id = 'btn-canvas-space-tree'
    spaceToggleBtn.className = `canvas-space-tree-btn${spaceDrawerOpen ? ' is-active' : ''}`
    spaceToggleBtn.title = '查看或下载项目空间与共享空间文件'
    spaceToggleBtn.setAttribute('aria-label', '项目空间')
    spaceToggleBtn.setAttribute('aria-controls', 'drawer-studio')
    spaceToggleBtn.setAttribute('aria-expanded', String(spaceDrawerOpen))

    const spaceLabel = document.createElement('span')
    spaceLabel.className = 'canvas-space-label'
    spaceLabel.textContent = '项目空间'

    const visibleCount = countVisibleProjectFiles(files)
    const countBadge = document.createElement('span')
    countBadge.className = `canvas-space-count${visibleCount > 0 ? '' : ' hidden'}`
    countBadge.textContent = visibleCount > 0 ? String(visibleCount) : ''

    spaceToggleBtn.append(
      createIconSvg('M3 5.5A1.5 1.5 0 0 1 4.5 4h3l1.2 1.5H15.5A1.5 1.5 0 0 1 17 7v7.5A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5v-9z'),
      spaceLabel,
      countBadge,
    )
    spaceToggleBtn.addEventListener('click', () => {
      onOpenSpaceDrawer?.('project')
    })
    tabsRow.appendChild(spaceToggleBtn)

    const tabsStrip = document.createElement('div')
    tabsStrip.className = 'canvas-file-tabs'
    tabsStrip.setAttribute('role', 'tablist')
    tabsStrip.setAttribute('aria-label', '项目空间与共享空间文件切换')
    tabsStrip.addEventListener('scroll', () => syncFileTabsOverflow(tabsStrip), { passive: true })

    if (targetFile) {
      let tabGroups = catalog.groups.length > 0
        ? [...catalog.groups]
        : [
            {
              groupKey: targetFile.id,
              label: targetFile.filename,
              shortLabel: stripVersionFromBasename(targetFile.filename),
              area: targetFile.area || 'deliverables',
              spaceScope: targetScope,
              latest: { file: targetFile },
              versions: [{ file: targetFile, versionLabel: currentVersionLabel }],
            },
          ]

      if (hasLiveOpsSignalContext() && !findPrimaryPluginArtifact()) {
        const vFile = buildVirtualOpsCanvasFile()
        if (!tabGroups.some((g) => g.versions.some((v) => v.file.id === VIRTUAL_OPS_FILE_ID))) {
          tabGroups = [
            {
              groupKey: VIRTUAL_OPS_FILE_ID,
              label: vFile.filename,
              shortLabel: stripVersionFromBasename(vFile.filename),
              area: vFile.area,
              spaceScope: 'project',
              latest: { file: vFile },
              versions: [{ file: vFile, versionLabel: '实时视图' }],
            },
            ...tabGroups,
          ]
        }
      }

      const hasTargetGroup = tabGroups.some((g) => g.versions.some((v) => v.file.id === targetFile.id))
      const renderedGroups = hasTargetGroup
        ? tabGroups
        : [
            ...tabGroups,
            {
              groupKey: targetFile.id,
              label: targetFile.filename,
              shortLabel: stripVersionFromBasename(targetFile.filename),
              area: targetFile.area || targetScope,
              spaceScope: targetScope,
              latest: { file: targetFile },
              versions: [{ file: targetFile, versionLabel: currentVersionLabel }],
            },
          ]

      for (const g of renderedGroups) {
        const isSelected = g.versions.some((v) => v.file.id === targetFile.id)
        const gScope = g.spaceScope || resolveFileSpaceScope(g.latest.file)
        const tab = document.createElement('button')
        tab.type = 'button'
        tab.className = `canvas-file-tab${isSelected ? ' is-active' : ''}${
          gScope === 'shared_customer'
            ? ' is-shared-customer'
            : gScope === 'shared_studio'
              ? ' is-shared-studio'
              : g.area === 'deliverables'
                ? ' is-deliverable'
                : ''
        }`
        tab.setAttribute('role', 'tab')
        tab.setAttribute('aria-selected', String(isSelected))
        tab.title = g.latest.file.filename
        tab.dataset.fileId = isSelected ? targetFile.id : g.latest.file.id
        tab.dataset.spaceScope = gScope

        const dot = document.createElement('span')
        dot.className = 'canvas-tab-dot'
        dot.setAttribute('aria-hidden', 'true')

        const lbl = document.createElement('span')
        lbl.className = 'canvas-tab-label'
        lbl.textContent = g.latest.file.filename.replace(/\.(?:md|markdown)$/i, '')

        tab.append(dot, lbl)

        if (gScope === 'shared_customer') {
          const sBadge = document.createElement('span')
          sBadge.className = 'canvas-tab-space-pill is-shared-customer'
          sBadge.textContent = '共享'
          tab.appendChild(sBadge)
        } else if (gScope === 'shared_studio') {
          const sBadge = document.createElement('span')
          sBadge.className = 'canvas-tab-space-pill is-shared-studio'
          sBadge.textContent = '参考'
          tab.appendChild(sBadge)
        } else if (g.versions.length > 1 && !isSelected) {
          const badge = document.createElement('span')
          badge.className = 'canvas-tab-ver-count'
          badge.textContent = `${g.versions.length}版`
          tab.appendChild(badge)
        }

        tab.addEventListener('click', () => {
          if (!isSelected) {
            void openFile(g.latest.file, { confirmIfDirty: true })
          }
        })
        tabsStrip.appendChild(tab)
      }
    } else {
      const explorerTitle = document.createElement('span')
      explorerTitle.className = 'canvas-explorer-heading'
      explorerTitle.textContent = '项目空间与共享空间'
      tabsStrip.appendChild(explorerTitle)
    }

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.id = 'btn-canvas-close'
    closeBtn.className = 'canvas-close-btn'
    closeBtn.setAttribute('aria-label', '关闭成果画布')
    closeBtn.title = '关闭画布'
    closeBtn.appendChild(createIconSvg('M5.5 5.5l9 9M14.5 5.5l-9 9'))
    closeBtn.addEventListener('click', () => {
      void close()
    })

    tabsRow.append(tabsStrip, closeBtn)
    header.appendChild(tabsRow)

    // Row 2 (<= 36px): Slim sub-bar with Space badge + version switcher + viewer actions
    const toolsRow = document.createElement('div')
    toolsRow.className = 'canvas-tools-row'

    const metaSide = document.createElement('div')
    metaSide.className = 'canvas-doc-meta'

    if (targetFile) {
      const hideRedundantProjectPill =
        definition?.canvasPluginId === 'ops-canvas' &&
        !isSharedTarget &&
        (targetFile.isVirtualOpsCanvas ||
          targetFile.filename === 'ops-decision.json' ||
          targetFile.filename.endsWith('.ops.json'))
      if (!hideRedundantProjectPill) {
        const spaceBadge = document.createElement('span')
        spaceBadge.className = `canvas-space-badge scope-${targetScope}`
        spaceBadge.textContent =
          targetScope === 'shared_customer'
            ? '共享空间'
            : targetScope === 'shared_studio'
              ? '工作室参考'
              : '项目空间'
        metaSide.appendChild(spaceBadge)
      }

      if (!isSharedTarget && versions.length > 1) {
        const verSwitcher = document.createElement('div')
        verSwitcher.className = 'canvas-version-switcher'
        verSwitcher.setAttribute('role', 'group')
        verSwitcher.setAttribute('aria-label', '切换文档版本')

        for (const vEntry of versions) {
          const vBtn = document.createElement('button')
          vBtn.type = 'button'
          const activeVer = vEntry.file.id === targetFile.id
          vBtn.className = `canvas-ver-pill${activeVer ? ' is-active' : ''}${vEntry.isWorkingDraft ? ' is-draft' : ''}`
          vBtn.textContent = vEntry.versionLabel || 'v1.0'
          vBtn.dataset.versionFileId = vEntry.file.id
          vBtn.addEventListener('click', () => {
            if (!activeVer) void openFile(vEntry.file, { confirmIfDirty: true })
          })
          verSwitcher.appendChild(vBtn)
        }
        metaSide.appendChild(verSwitcher)
      } else if (currentVersionLabel) {
        const verBadge = document.createElement('span')
        verBadge.className = 'canvas-single-ver'
        verBadge.textContent = currentVersionLabel
        metaSide.appendChild(verBadge)
      }
    }

    const actionsSlot = existingActionsSlot || document.createElement('div')
    if (!existingActionsSlot) {
      actionsSlot.className = 'canvas-viewer-actions'
      actionsSlot.id = 'canvas-viewer-actions'
    }

    toolsRow.append(metaSide, actionsSlot)
    if (targetFile) {
      header.appendChild(toolsRow)
    }

    revealActiveFileTab(tabsStrip)

    return {
      header,
      actionsSlot,
      versions,
      currentVersionLabel,
      previousVersionEntry,
      nextVersionEntry,
    }
  }

  function renderPaneShell(targetFile) {
    if (!paneEl) return null
    paneEl.replaceChildren()
    paneEl.classList.toggle('is-diff-active', isDiffModeActive)

    const headerInfo = buildHeaderShell(targetFile, null)
    const workspaceShell = document.createElement('div')
    workspaceShell.className = 'canvas-workspace-shell'

    const bodyHost = document.createElement('div')
    bodyHost.className = 'canvas-body-host'
    bodyHost.id = 'canvas-body-host'

    workspaceShell.append(bodyHost)

    activeHeaderEl = headerInfo.header
    activeBodyHost = bodyHost
    paneEl.append(headerInfo.header, workspaceShell)

    return {
      bodyHost,
      actionsSlot: headerInfo.actionsSlot,
      versions: headerInfo.versions,
      currentVersionLabel: headerInfo.currentVersionLabel,
      previousVersionEntry: headerInfo.previousVersionEntry,
      nextVersionEntry: headerInfo.nextVersionEntry,
    }
  }

  function refreshHeaderInPlace(targetFile) {
    if (!paneEl || !activeHeaderEl || !targetFile) return null
    const existingActionsSlot = activeHeaderEl.querySelector('#canvas-viewer-actions')
    const headerInfo = buildHeaderShell(targetFile, existingActionsSlot)
    activeHeaderEl.replaceWith(headerInfo.header)
    activeHeaderEl = headerInfo.header
    return headerInfo
  }

  // Edge-fade state for the file tab strip: .has-overflow-start / .has-overflow-end
  let fileTabsResizeObserver = null

  function syncFileTabsOverflow(tabsStrip) {
    if (!tabsStrip || !tabsStrip.isConnected) return
    const maxScroll = tabsStrip.scrollWidth - tabsStrip.clientWidth
    const overflowing = maxScroll > 1
    tabsStrip.classList.toggle('has-overflow-start', overflowing && tabsStrip.scrollLeft > 1)
    tabsStrip.classList.toggle('has-overflow-end', overflowing && tabsStrip.scrollLeft < maxScroll - 1)
  }

  function watchFileTabsOverflow(tabsStrip) {
    fileTabsResizeObserver?.disconnect()
    fileTabsResizeObserver = null
    if (!tabsStrip || typeof ResizeObserver !== 'function') return
    fileTabsResizeObserver = new ResizeObserver(() => syncFileTabsOverflow(tabsStrip))
    fileTabsResizeObserver.observe(tabsStrip)
  }

  function revealActiveFileTab(tabsStrip) {
    if (!tabsStrip) return
    watchFileTabsOverflow(tabsStrip)
    const run = () => {
      const activeTab = tabsStrip.querySelector('.canvas-file-tab.is-active')
      if (!activeTab || !activeTab.isConnected) return
      if (tabsStrip.scrollWidth <= tabsStrip.clientWidth + 1) {
        syncFileTabsOverflow(tabsStrip)
        return
      }
      const stripRect = tabsStrip.getBoundingClientRect()
      const tabRect = activeTab.getBoundingClientRect()
      // Clear the 36px trailing fade so the active tab is never ghosted
      const inset = 40
      if (tabRect.left < stripRect.left + inset) {
        tabsStrip.scrollLeft += tabRect.left - stripRect.left - inset
      } else if (tabRect.right > stripRect.right - inset) {
        tabsStrip.scrollLeft += tabRect.right - stripRect.right + inset
      }
      syncFileTabsOverflow(tabsStrip)
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(run)
    } else {
      run()
    }
  }

  async function openFile(fileOrId, options = {}) {
    if (options.confirmIfDirty && activeViewerHandle?.hasUnsavedChanges?.()) {
      const saved = await flushUnsavedDraft()
      if (
        !saved &&
        typeof window !== 'undefined' &&
        !window.confirm('自动保存草稿失败，切换版本或文件将丢失未保存改动，确定继续吗？')
      ) {
        return false
      }
    }

    const target = resolveFileByIdOrObj(fileOrId)
    if (!target) {
      onShowToast?.('未找到可预览的文件', 'warn')
      return false
    }
    const targetScope = resolveFileSpaceScope(target)
    if (!isSharedSpaceScope(targetScope) && !project) {
      onShowToast?.('请先进入一个项目再预览项目文件', 'warn')
      return false
    }

    const token = ++openToken
    unmountActiveViewer()
    isDiffModeActive = Boolean(options.diff)
    activeFile = target
    isOpen = true
    syncOpenClasses()

    const shell = renderPaneShell(target)
    if (!shell) return false

    const loading = document.createElement('div')
    loading.className = 'canvas-loading-state'
    const spinner = document.createElement('span')
    spinner.className = 'canvas-spinner'
    spinner.setAttribute('aria-hidden', 'true')
    const loadingText = document.createElement('span')
    loadingText.textContent = '正在加载成果画布…'
    loading.append(spinner, loadingText)
    shell.bodyHost.replaceChildren(loading)

    const matchCtx = {
      definition,
      recipe: definition,
      project,
      files,
      events,
      sharedSpaces,
      annotations,
      annotationPresets,
      capabilities: deriveMatchCapabilities(),
    }
    const mergedViewers = listViewers()

    let matchedViewer = null
    if (activeCanvasRegistry) {
      const matchedPlugin = activeCanvasRegistry.resolveCanvasPlugin({
        file: target,
        recipe: definition,
        definition,
        capabilities: matchCtx.capabilities,
        context: matchCtx,
      })
      if (matchedPlugin) {
        const pluginAliases = new Set([matchedPlugin.id, ...(matchedPlugin.aliases || [])])
        const pluginViewerIdSet = new Set(
          activeCanvasRegistry.getPluginViewerIds?.(matchedPlugin.id) || matchedPlugin.viewerIds || [],
        )
        matchedViewer =
          mergedViewers.find((v) => {
            const belongs =
              (v.pluginId && pluginAliases.has(v.pluginId)) || pluginViewerIdSet.has(v.id)
            if (!belongs) return false
            try {
              return Boolean(v.match(target, matchCtx))
            } catch {
              return false
            }
          }) ||
          (typeof matchedPlugin.mount === 'function'
            ? {
                id: matchedPlugin.id,
                pluginId: matchedPlugin.id,
                priority: matchedPlugin.priority,
                mount: matchedPlugin.mount,
              }
            : null)
      }
    }

    if (!matchedViewer) {
      const preferredPlugin = getActivePluginDescriptor()
      const preferredIds = new Set(
        [definition?.canvasPluginId, preferredPlugin?.id, ...(preferredPlugin?.aliases || [])].filter(Boolean),
      )
      matchedViewer =
        mergedViewers.find((v) => {
          try {
            return Boolean(
              v.pluginId &&
                preferredIds.size > 0 &&
                preferredIds.has(v.pluginId) &&
                v.match(target, matchCtx),
            )
          } catch {
            return false
          }
        }) ||
        mergedViewers.find((v) => {
          try {
            return Boolean(v.match(target, matchCtx))
          } catch {
            return false
          }
        })
    }

    clearUpdateBanner()
    const ctx = {
      definition,
      project,
      isExplicitOperator,
      file: target,
      spaceScope: targetScope,
      files,
      events,
      sharedSpaces,
      annotationPresets,
      annotations: getAnnotationsForFile(target),
      allAnnotations: annotations,
      canvasActivities: getActivitiesForFile(target),
      versions: shell.versions,
      currentVersionLabel: shell.currentVersionLabel,
      previousVersionFile: shell.previousVersionEntry?.file || null,
      previousVersionLabel: shell.previousVersionEntry?.versionLabel || null,
      nextVersionFile: shell.nextVersionEntry?.file || null,
      nextVersionLabel: shell.nextVersionEntry?.versionLabel || null,
      toolbarActionsEl: shell.actionsSlot,
      initialDiffMode: Boolean(options.diff),
      isSpaceSidebarVisible: () => false,
      onDiffModeChange: (active) => {
        isDiffModeActive = Boolean(active)
        if (paneEl) paneEl.classList.toggle('is-diff-active', isDiffModeActive)
      },
      fetchFileBuffer: (fileId = target.id) => cachedFetchBufferForFile(fileId, targetScope),
      fetchFileText: (fileId = target.id) => cachedFetchTextForFile(fileId, targetScope),
      getDownloadUrl: (fileId = target.id) => {
        if (isSharedSpaceScope(targetScope)) {
          return sharedFileContentUrl(fileId, false)
        }
        return project ? buildFileDownloadUrl(project.id, fileId) : '#'
      },
      getDocxExportUrl: (fileId = target.id) => {
        if (isSharedSpaceScope(targetScope)) {
          return sharedFileExportUrl(fileId, 'docx')
        }
        return project ? buildFileExportUrl(project.id, fileId, 'docx') : '#'
      },
      openFile: (nextId, nextOpts) => openFile(nextId, nextOpts),
      openSpaceDrawer: (tab = 'project') => onOpenSpaceDrawer?.(tab),
      respondToCard: (cardId, payload) => onRespondCard?.(cardId, payload),
      uploadFiles: (pickedFiles) => onUploadProjectFiles?.(pickedFiles),
      onQuotaBlocked: (err) => onQuotaBlocked?.(err),
      submitStagedAnnotations: () => onSubmitStaged?.(),
      clearStagedAnnotations: () => onClearStaged?.(),
      showToast: (msg, tone) => onShowToast?.(msg, tone),
      createAnnotation: async ({ anchor, presetId, comment, metadata }) => {
        if (!project) throw new Error('请先进入项目再添加批注')
        const res = await apiCreateAnnotation(project.id, {
          anchor,
          presetId,
          comment,
          metadata,
        })
        if (res?.annotation) {
          upsertAnnotation(res.annotation)
        }
        onAnnotationCreated?.(res)
        return res
      },
      updateAnnotation: async (annotationId, patch) => {
        if (!project) throw new Error('请先进入项目')
        const res = await apiUpdateAnnotation(project.id, annotationId, patch)
        if (res?.annotation) {
          upsertAnnotation(res.annotation)
        }
        return res
      },
      saveDraftFile: async ({ fileId, content, expectedSha256 }) => {
        if (!project) throw new Error('请先进入项目再保存草稿')
        const targetId = fileId || ctx.file.id
        const res = await apiSaveDraftFile(project.id, targetId, {
          content,
          expectedSha256,
          createWorkingCopy: true,
        })
        const savedNorm = normalizeCanvasFile(res.file, 'project')
        invalidateBufferCache([targetId, savedNorm.id])
        const nextFiles = files.filter((f) => f.id !== savedNorm.id)
        nextFiles.push(res.file)
        files = nextFiles
        catalog = buildFileCatalog(files, events, sharedSpaces)

        activeFile = savedNorm
        ctx.file = savedNorm
        const headerInfo = refreshHeaderInPlace(savedNorm)
        if (headerInfo) {
          ctx.versions = headerInfo.versions
          ctx.currentVersionLabel = headerInfo.currentVersionLabel
          ctx.previousVersionFile = headerInfo.previousVersionEntry?.file || null
          ctx.previousVersionLabel = headerInfo.previousVersionEntry?.versionLabel || null
          ctx.nextVersionFile = headerInfo.nextVersionEntry?.file || null
          ctx.nextVersionLabel = headerInfo.nextVersionEntry?.versionLabel || null
        }
        onOpenStateChange?.(isOpen, activeFile)
        onDraftSaved?.(res, target)
        return { ...res, file: savedNorm, headerInfo }
      },
      onAnnotationClick: (annotation) => {
        onFocusTimelineEvent?.(annotation?.resolutionSeq || annotation?.eventSeq, annotation)
      },
      quoteToChat: ({ fileId, filename, sectionTitle, selectedText }) => {
        onQuoteToChat?.({
          fileId: fileId || target.id,
          filename: filename || target.filename,
          sectionTitle: sectionTitle || '',
          selectedText: String(selectedText || '').trim(),
          spaceScope: targetScope,
        })
        if (window.innerWidth < 1024) {
          void close()
        }
      },
    }

    try {
      const mountResult = matchedViewer
        ? await matchedViewer.mount(shell.bodyHost, ctx)
        : mountFallbackViewer(shell.bodyHost, ctx)

      if (token !== openToken) {
        if (mountResult && typeof mountResult.destroy === 'function') {
          mountResult.destroy()
        }
        return false
      }

      activeViewerHandle = mountResult && typeof mountResult === 'object' ? mountResult : null
      activeCtx = ctx
      if (mountResult && typeof mountResult.destroy === 'function') {
        activeMountCleanup = mountResult.destroy
      } else if (typeof mountResult === 'function') {
        activeMountCleanup = mountResult
      }
      if (options.focusAnchor && activeViewerHandle?.focusAnchor) {
        await activeViewerHandle.focusAnchor(options.focusAnchor)
      }
      return true
    } catch (err) {
      if (token !== openToken) return false
      const errBox = document.createElement('div')
      errBox.className = 'canvas-fallback-card is-error'
      const h = document.createElement('h3')
      h.className = 'canvas-fallback-title'
      h.textContent = '文档预览加载失败'
      const p = document.createElement('p')
      p.className = 'canvas-fallback-meta'
      p.textContent = err?.message || '请稍后重试，或直接下载原文件查看。'
      const dl = document.createElement('a')
      dl.className = 'btn btn-primary btn-touch'
      dl.href = ctx.getDownloadUrl(target.id)
      dl.target = '_blank'
      dl.rel = 'noopener'
      dl.textContent = '下载原文件'
      errBox.append(h, p, dl)
      shell.bodyHost.replaceChildren(errBox)
      return false
    }
  }

  async function openAndFocus(fileId, anchor) {
    const resolvedId = fileId || anchor?.targetId
    if (!resolvedId) return false
    const target = resolveFileByIdOrObj(resolvedId)
    if (!target) {
      onShowToast?.('未找到批注关联的目标文档', 'warn')
      return false
    }
    if (isOpen && activeFile && activeFile.id === target.id && activeViewerHandle?.focusAnchor) {
      await activeViewerHandle.focusAnchor(anchor)
      return true
    }
    return openFile(target, { focusAnchor: anchor })
  }

  function setAnnotations(nextAnnotations = []) {
    annotations = Array.isArray(nextAnnotations) ? [...nextAnnotations] : []
    if (isOpen && activeFile && activeViewerHandle?.setAnnotations) {
      activeViewerHandle.setAnnotations(
        prefersAllAnnotationsForRecipe() ? annotations : getAnnotationsForFile(activeFile),
      )
    }
  }

  function upsertAnnotation(annotation) {
    if (!annotation || !annotation.id) return
    const idx = annotations.findIndex((a) => a.id === annotation.id)
    if (idx >= 0) {
      annotations[idx] = annotation
    } else {
      annotations.push(annotation)
    }
    if (isOpen && activeFile && activeViewerHandle?.setAnnotations) {
      activeViewerHandle.setAnnotations(
        prefersAllAnnotationsForRecipe() ? annotations : getAnnotationsForFile(activeFile),
      )
    }
  }

  function setProjectContext({
    definition: nextDefinition,
    project: nextProject,
    isExplicitOperator: nextIsExplicitOperator,
    files: nextFiles = [],
    events: nextEvents = [],
    sharedSpaces: nextSharedSpaces,
    annotations: nextAnnotations,
    annotationPresets: nextPresets,
  }) {
    const prevProjectId = project?.id || null
    const nextProjectId = nextProject?.id || null
    if (nextIsExplicitOperator !== undefined) {
      isExplicitOperator = Boolean(nextIsExplicitOperator)
    }
    if (nextDefinition !== undefined) {
      definition = nextDefinition || null
      const activePlugin = getActivePluginDescriptor()
      const preferredWidth =
        activePlugin?.defaultChatWidthPct ??
        (definition?.canvasPluginId === 'sheet' ? 31 : null)
      if (!hasCustomChatPct && preferredWidth !== null) {
        applyChatWidth(preferredWidth)
      }
    }
    project = nextProject || null
    files = Array.isArray(nextFiles) ? nextFiles : []
    events = Array.isArray(nextEvents) ? nextEvents : []
    if (Array.isArray(nextPresets) && nextPresets.length > 0) {
      annotationPresets = nextPresets
    }
    if (Array.isArray(nextAnnotations)) {
      annotations = [...nextAnnotations]
    } else if (prevProjectId !== nextProjectId) {
      annotations = []
    }
    if (nextSharedSpaces) {
      sharedSpaces = {
        studioFiles: Array.isArray(nextSharedSpaces.studioFiles) ? nextSharedSpaces.studioFiles : [],
        customerFiles: Array.isArray(nextSharedSpaces.customerFiles) ? nextSharedSpaces.customerFiles : [],
      }
    }
    catalog = buildFileCatalog(files, events, sharedSpaces)

    if (prevProjectId !== nextProjectId) {
      // Preserve shared space cache entries across project switches; clear project-scoped entries
      for (const key of [...bufferCache.keys()]) {
        if (key.startsWith('project:')) bufferCache.delete(key)
      }
      if (isOpen && activeFile && !isSharedSpaceScope(resolveFileSpaceScope(activeFile))) {
        close()
      }
      return
    }

    if (isOpen && activeHeaderEl) {
      syncHeaderSpaceTrigger()
    }

    if (isOpen && activeFile) {
      if (activeFile.isVirtualOpsCanvas) {
        const realPrimary = findPrimaryPluginArtifact()
        if (realPrimary) {
          void openFile(realPrimary)
          return
        }
      }
      const stillExists = findKnownFileById(activeFile.id)
      if (!stillExists) {
        close()
        return
      }
      const resolvedAnnotations = getAnnotationsForFile(stillExists)
      if (typeof activeViewerHandle?.updateContext === 'function') {
        activeViewerHandle.updateContext({
          definition,
          project,
          files,
          events,
          sharedSpaces,
          annotations: resolvedAnnotations,
          allAnnotations: annotations,
          annotationPresets,
        })
      } else if (activeViewerHandle?.setAnnotations && Array.isArray(nextAnnotations)) {
        activeViewerHandle.setAnnotations(
          prefersAllAnnotationsForRecipe() ? annotations : resolvedAnnotations,
        )
      }
    }
  }

  function setUploadingFiles() {
    // Upload status lives cleanly in the Slide-Over Space Drawer and transient notice pill.
  }

  function openSpaceExplorer() {
    onOpenSpaceDrawer?.('project')
    return Promise.resolve(true)
  }

  function setSharedSpaces(nextSharedSpaces) {
    sharedSpaces = {
      studioFiles: Array.isArray(nextSharedSpaces?.studioFiles) ? nextSharedSpaces.studioFiles : [],
      customerFiles: Array.isArray(nextSharedSpaces?.customerFiles) ? nextSharedSpaces.customerFiles : [],
    }
    catalog = buildFileCatalog(files, events, sharedSpaces)
    if (isOpen && activeFile && isSharedSpaceScope(resolveFileSpaceScope(activeFile))) {
      const stillExists = findKnownFileById(activeFile.id)
      if (!stillExists) {
        close()
      }
    }
  }

  function getPreviewableFiles() {
    return catalog.visibleFiles.filter(isFilePreviewableForController)
  }

  function getDefaultOpenFile() {
    const primaryArtifact = findPrimaryPluginArtifact()
    if (primaryArtifact && isFilePreviewableForController(primaryArtifact)) {
      return primaryArtifact
    }
    const activePlugin = getActivePluginDescriptor()
    const preferredExts =
      activePlugin?.primaryExtensions?.length > 0 && definition?.canvasPluginId !== 'ops-canvas'
        ? activePlugin.primaryExtensions
        : definition?.canvasPluginId === 'sheet'
          ? ['.xlsx', '.xls', '.csv', '.sheet.json']
          : []
    if (preferredExts.length > 0) {
      const projectGroups = catalog.groups.filter((g) => g.spaceScope === 'project')
      for (const ext of preferredExts) {
        const hit = projectGroups.find((g) => {
          const fname = String(g.latest?.file?.filename || '').toLowerCase()
          const matchesExt = ext.indexOf('.', 1) > 0 ? fname.endsWith(ext) : getFileExtension(fname) === ext
          return matchesExt && isFilePreviewableForController(g.latest.file)
        })
        if (hit) return hit.latest.file
      }
    }
    const previewable = getPreviewableFiles()
    const deliverable = catalog.groups.find(
      (g) => g.spaceScope === 'project' && g.area === 'deliverables' && isFilePreviewableForController(g.latest.file),
    )
    if (deliverable) return deliverable.latest.file
    if (hasLiveOpsSignalContext()) {
      return buildVirtualOpsCanvasFile()
    }
    if (previewable.length === 0) return null
    return catalog.groups.find((g) => isFilePreviewableForController(g.latest.file))?.latest?.file || previewable[0]
  }

  function setCanvasActivity(nextActivities = []) {
    canvasActivities = Array.isArray(nextActivities) ? [...nextActivities] : []
    if (isOpen && activeFile) {
      if (activeHeaderEl) {
        renderHeaderActivityBadge(activeHeaderEl, activeFile)
      }
      if (activeViewerHandle?.setCanvasActivity) {
        activeViewerHandle.setCanvasActivity(getActivitiesForFile(activeFile))
      }
    }
  }

  function notifyFileUpdated(payload) {
    if (!payload || !payload.fileId) return
    invalidateBufferCache([payload.fileId, payload.previousFileId].filter(Boolean))
    if (!isOpen || !activeFile || !paneEl) return

    const headerInfo = refreshHeaderInPlace(activeFile)
    if (headerInfo && activeCtx) {
      activeCtx.versions = headerInfo.versions
      activeCtx.currentVersionLabel = headerInfo.currentVersionLabel
      activeCtx.previousVersionFile = headerInfo.previousVersionEntry?.file || null
      activeCtx.previousVersionLabel = headerInfo.previousVersionEntry?.versionLabel || null
      activeCtx.nextVersionFile = headerInfo.nextVersionEntry?.file || null
      activeCtx.nextVersionLabel = headerInfo.nextVersionEntry?.versionLabel || null
    }

    const activeGroup = catalog.fileIdToGroup.get(activeFile.id)
    const sameGroup =
      activeFile.id === payload.fileId ||
      (Boolean(payload.previousFileId) &&
        (activeFile.id === payload.previousFileId ||
          activeFile.version === `draft:${payload.previousFileId}`)) ||
      Boolean(activeGroup?.versions?.some((v) => v.file.id === payload.fileId))

    if (!sameGroup) return

    clearUpdateBanner()
    const hasUnsaved = Boolean(activeViewerHandle?.hasUnsavedChanges?.())
    if (!hasUnsaved) {
      void openFile(payload.fileId)
      onShowToast?.(`已更新至 ${payload.version || '最新版本'}`, 'info', 2800)
      return
    }
    const banner = document.createElement('div')
    banner.id = 'canvas-update-banner'
    banner.className = 'canvas-update-banner'
    banner.setAttribute('role', 'status')

    const msg = document.createElement('span')
    msg.className = 'canvas-update-msg'
    const who = payload.agentLabel || '工作团队'
    const ver = payload.version ? ` ${payload.version}` : ''
    msg.textContent = hasUnsaved
      ? `「${who}」已发布新版本${ver}（您当前的未保存草稿已保留）`
      : `「${who}」已发布新版本${ver}`

    const actions = document.createElement('div')
    actions.className = 'canvas-update-actions'

    const diffBtn = document.createElement('button')
    diffBtn.type = 'button'
    diffBtn.className = 'canvas-update-btn is-diff'
    diffBtn.textContent = '查看红绿改动对比'
    diffBtn.addEventListener('click', () => {
      if (!activeViewerHandle?.hasUnsavedChanges?.() && activeFile?.id === payload.fileId && activeViewerHandle?.setDiffMode) {
        clearUpdateBanner()
        void activeViewerHandle.setDiffMode(true)
      } else {
        void openFile(payload.fileId, { diff: true, confirmIfDirty: true })
      }
    })

    const switchBtn = document.createElement('button')
    switchBtn.type = 'button'
    switchBtn.className = 'canvas-update-btn is-switch'
    switchBtn.textContent = '切换至新版'
    switchBtn.addEventListener('click', () => {
      void openFile(payload.fileId, { confirmIfDirty: true })
    })

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'canvas-update-dismiss'
    closeBtn.setAttribute('aria-label', '关闭提示')
    closeBtn.textContent = '×'
    closeBtn.addEventListener('click', () => clearUpdateBanner())

    actions.append(diffBtn, switchBtn, closeBtn)
    banner.append(msg, actions)
    activeUpdateBannerEl = banner
    const shellNode = activeBodyHost?.parentNode
    if (shellNode && shellNode.parentNode === paneEl) {
      paneEl.insertBefore(banner, shellNode)
    } else if (activeBodyHost && activeBodyHost.parentNode === paneEl) {
      paneEl.insertBefore(banner, activeBodyHost)
    } else {
      paneEl.appendChild(banner)
    }
  }

  const controllerApi = {
    setProjectContext,
    setSharedSpaces,
    setUploadingFiles,
    setSpaceDrawerOpen,
    syncSpaceCount: syncHeaderSpaceTrigger,
    pulseSpaceBadge,
    setAnnotations,
    upsertAnnotation,
    setCanvasActivity,
    notifyFileUpdated,
    invalidateBufferCache,
    registerViewer,
    unregisterViewer,
    listViewers,
    setCanvasRegistry(nextRegistry, { skipMount = false } = {}) {
      activeCanvasRegistry = nextRegistry || null
      if (activeCanvasRegistry && !skipMount) {
        activeCanvasRegistry.attachWorkspaceCanvas?.(controllerApi)
      }
      return activeCanvasRegistry
    },
    getCanvasRegistry: () => activeCanvasRegistry,
    openFile,
    openSpaceExplorer,
    openAndFocus,
    close,
    flushUnsavedDraft,
    hasUnsavedChanges,
    isOpen: () => isOpen,
    getActiveFile: () => activeFile,
    getActiveViewerHandle: () => activeViewerHandle,
    getPreviewableFiles,
    getDefaultOpenFile,
  }

  if (canvasRegistry) {
    controllerApi.setCanvasRegistry(canvasRegistry)
  }

  return controllerApi
}
