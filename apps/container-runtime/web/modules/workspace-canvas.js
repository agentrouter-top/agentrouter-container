// Universal Domain-Agnostic Dual-Pane Workspace & Artifact Canvas Base.
// Left pane: Conversation Workroom + Composer.
// Right pane: Pluggable Artifact Canvas slot (`registerCanvasViewer`).
// Supports BOTH Project Space files (`project`) AND Shared Space files (`shared_customer` / `shared_studio`),
// desktop split-screen with draggable hairline resize handle, mobile full-height sheet,
// file switcher pills with space badges, version switcher, and Quote-to-Chat bridge.

import {
  buildFileDownloadUrl,
  buildFileExportUrl,
  compileProjectMasterDoc as apiCompileProjectMasterDoc,
  createAnnotation as apiCreateAnnotation,
  fetchFileArrayBuffer,
  fetchSharedFileArrayBuffer,
  getProjectMasterDoc as apiGetProjectMasterDoc,
  saveDraftFile as apiSaveDraftFile,
  sharedFileContentUrl,
  sharedFileExportUrl,
  updateAnnotation as apiUpdateAnnotation,
} from './api.js'
import { formatBytes } from './state.js'
import {
  buildMasterDocDisplayModel,
  buildPreviewContextPayload,
  mountLinkedMasterDocView,
  resolveMasterDocModuleForHeading,
} from '../kit/preview-switcher-kit.js'
import {
  buildProjectOverviewModel,
  createProjectPanorama,
} from '../kit/elements/project-panorama.js'
import { createFileSpaceTree } from '../kit/elements/file-space-tree.js'
import { initV5CanvasRuntime } from '../features/v5-canvas/index.js'

export { buildProjectOverviewModel, createFileSpaceTree, initV5CanvasRuntime }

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

  const isV5RailTarget = (e) =>
    Boolean(e?.target?.closest?.('#v5-space-rail, #v5-shell-rail-host'))

  const onDragEnter = (e) => {
    if (!isEnabled() || isV5RailTarget(e)) {
      hide()
      return
    }
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth += 1
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    syncOverlayCopy(scope)
    overlayEl?.classList.remove('hidden')
  }

  const onDragOver = (e) => {
    if (!isEnabled() || isV5RailTarget(e)) {
      hide()
      return
    }
    if (!hasFiles(e)) return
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
  fetchMasterDoc = null,
  compileMasterDoc = null,
  autoCheckMasterDoc = false,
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
  onMasterDocLoaded,
  onQuickPrompt,
} = {}) {
  let definition = null
  let project = null
  let chatProjectId = null
  let files = []
  let events = []
  let annotations = []
  let annotationPresets = [...DEFAULT_ANNOTATION_PRESETS]
  let sharedSpaces = { studioFiles: [], customerFiles: [] }
  let activeMasterDoc = null
  let masterDocProbeToken = 0
  let activeCanvasRegistry = null
  const localViewers = []
  let catalog = {
    groups: [],
    fileIdToGroup: new Map(),
    bundleMap: new Map(),
    visibleFiles: [],
    projectVisible: [],
  }

  function resolveStageEl() {
    if (!paneEl) return null
    return paneEl.querySelector?.('#workspace-canvas-stage') || paneEl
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
  const VIRTUAL_MASTER_DOC_ID = '__master_doc_canvas__'

  function isMasterDocAvailable(doc = activeMasterDoc) {
    return Boolean(doc && doc.available === true && typeof doc.markdown === 'string')
  }

  function buildVirtualMasterDocFile(doc = activeMasterDoc) {
    const model = buildMasterDocDisplayModel(doc)
    const cleanTitle = String(model.title || project?.title || '主文档总稿').trim() || '主文档总稿'
    return {
      id: VIRTUAL_MASTER_DOC_ID,
      filename: cleanTitle.endsWith('.md') ? cleanTitle : `${cleanTitle}.md`,
      displayTitle: cleanTitle,
      area: 'deliverables',
      mimeType: 'text/markdown',
      bytes: model.markdown.length,
      version: model.version || null,
      spaceScope: 'project',
      scope: 'project',
      isVirtualMasterDoc: true,
      masterDoc: doc,
    }
  }

  function triggerBlobDownload(blob, filename) {
    if (typeof document === 'undefined' || !blob) return false
    const createUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL
      : null
    if (!createUrl) return false
    const url = createUrl(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename || 'master-doc.docx'
    a.style.display = 'none'
    document.body?.appendChild?.(a)
    a.click()
    a.remove()
    if (typeof URL.revokeObjectURL === 'function') {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url)
        } catch {
          // ignore
        }
      }, 1500)
    }
    return true
  }

  function resolveAnnotationTargetIdForMasterDoc(modulePath = '') {
    if (modulePath && Array.isArray(files)) {
      const normPath = String(modulePath).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
      const matched = files.find((f) => {
        const fp = String(f?.path || f?.filename || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
        return fp === normPath || fp.endsWith(`/${normPath}`) || (normPath && normPath.endsWith(`/${fp}`))
      })
      if (matched?.id) return matched.id
    }
    const deliv = (files || []).find((f) => f?.area === 'deliverables' && f.id)
    if (deliv?.id) return deliv.id
    const anyFile = (files || []).find((f) => f?.id)
    if (anyFile?.id) return anyFile.id
    return activeMasterDoc?.docId || VIRTUAL_MASTER_DOC_ID
  }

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
  let openFileIds = []
  let activeMountCleanup = null
  let activeOverflowCleanup = null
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
  let lastPanoramaSig = ''
  let lastProjectContextSig = ''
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
    if (typeof activeOverflowCleanup === 'function') {
      try {
        activeOverflowCleanup()
      } catch {
        // ignore cleanup errors
      }
    }
    activeOverflowCleanup = null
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

  function collapseDownloadChromeToOverflowMenu(actionsSlot, targetFile, ctx) {
    if (typeof activeOverflowCleanup === 'function') {
      try {
        activeOverflowCleanup()
      } catch {
        // ignore
      }
      activeOverflowCleanup = null
    }
    if (!actionsSlot || !targetFile || targetFile.isVirtualOpsCanvas || targetFile.isVirtualMasterDoc) {
      return
    }
    actionsSlot.querySelector?.('.canvas-overflow-wrap')?.remove?.()

    const RAW_DOWNLOAD_IDS = new Set([
      'btn-canvas-download',
      'btn-canvas-download-docx',
      'btn-canvas-download-pdf',
    ])
    const RAW_DOWNLOAD_LABELS = new Set(['下载原文件', '下载 Word', '下载 PDF'])

    const children = Array.from(actionsSlot.childNodes || []).filter((n) => n && n.nodeType === 1)
    const tuckedItems = []
    for (const node of children) {
      if (node.id === 'btn-canvas-export-docx') continue
      const text = String(node.textContent || '').trim()
      const isRawDl =
        RAW_DOWNLOAD_IDS.has(node.id) ||
        (node.tagName === 'A' &&
          (node.getAttribute?.('download') !== null || RAW_DOWNLOAD_LABELS.has(text)) &&
          RAW_DOWNLOAD_LABELS.has(text))
      if (isRawDl) {
        node.remove?.()
        node.className = 'canvas-overflow-item is-download'
        node.setAttribute?.('role', 'menuitem')
        if (node.dataset) node.dataset.inOverflow = 'true'
        tuckedItems.push(node)
      }
    }

    if (tuckedItems.length === 0 && typeof ctx?.getDownloadUrl === 'function') {
      const fallbackDl = document.createElement('a')
      fallbackDl.id = 'btn-canvas-download'
      fallbackDl.className = 'canvas-overflow-item is-download'
      fallbackDl.setAttribute('role', 'menuitem')
      fallbackDl.dataset.inOverflow = 'true'
      fallbackDl.href = ctx.getDownloadUrl(targetFile.id)
      fallbackDl.target = '_blank'
      fallbackDl.rel = 'noopener'
      fallbackDl.setAttribute('download', targetFile.filename || '')
      fallbackDl.textContent = '下载原文件'
      tuckedItems.push(fallbackDl)
    }

    if (tuckedItems.length === 0) return

    const wrap = document.createElement('div')
    wrap.className = 'canvas-overflow-wrap'

    const triggerBtn = document.createElement('button')
    triggerBtn.type = 'button'
    triggerBtn.id = 'btn-canvas-more'
    triggerBtn.className = 'canvas-overflow-trigger'
    triggerBtn.setAttribute('aria-label', '更多文件操作')
    triggerBtn.setAttribute('aria-haspopup', 'menu')
    triggerBtn.setAttribute('aria-expanded', 'false')
    triggerBtn.title = '更多操作'
    triggerBtn.appendChild(
      createIconSvg('M5 10a1 1 0 1 1 0 .01M10 10a1 1 0 1 1 0 .01M15 10a1 1 0 1 1 0 .01'),
    )

    const menu = document.createElement('div')
    menu.id = 'canvas-overflow-menu'
    menu.className = 'canvas-overflow-menu hidden'
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-hidden', 'true')

    const closeMenu = () => {
      menu.classList.add('hidden')
      menu.setAttribute('aria-hidden', 'true')
      triggerBtn.setAttribute('aria-expanded', 'false')
      wrap.classList.remove('is-open')
    }

    for (const item of tuckedItems) {
      item.addEventListener?.('click', () => closeMenu())
      menu.appendChild(item)
    }

    triggerBtn.addEventListener('click', (e) => {
      e?.stopPropagation?.()
      const willOpen = menu.classList.contains('hidden')
      if (willOpen) {
        menu.classList.remove('hidden')
        menu.setAttribute('aria-hidden', 'false')
        triggerBtn.setAttribute('aria-expanded', 'true')
        wrap.classList.add('is-open')
      } else {
        closeMenu()
      }
    })

    const onDocClick = (e) => {
      if (menu.classList.contains('hidden')) return
      const target = e?.target
      if (target && (wrap.contains?.(target) || target === triggerBtn || target === menu)) return
      closeMenu()
    }
    const onDocKeyDown = (e) => {
      if (e?.key === 'Escape' && !menu.classList.contains('hidden')) {
        closeMenu()
      }
    }
    document.addEventListener?.('click', onDocClick)
    document.addEventListener?.('keydown', onDocKeyDown)
    activeOverflowCleanup = () => {
      document.removeEventListener?.('click', onDocClick)
      document.removeEventListener?.('keydown', onDocKeyDown)
    }

    wrap.append(triggerBtn, menu)
    actionsSlot.appendChild(wrap)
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
    openFileIds = []
    activeHeaderEl = null
    activeBodyHost = null
    lastPanoramaSig = ''
    fileTabsResizeObserver?.disconnect()
    fileTabsResizeObserver = null
    const stageEl = resolveStageEl()
    if (paneEl) {
      paneEl.classList.remove('is-diff-active')
    }
    if (stageEl) {
      stageEl.replaceChildren()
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
    v5CanvasRuntime?.invalidateFiles?.([...idSet])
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
    if (fileId === VIRTUAL_MASTER_DOC_ID) {
      return isMasterDocAvailable() ? buildVirtualMasterDocFile() : null
    }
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
    if (fileOrId.isVirtualMasterDoc || fileOrId.id === VIRTUAL_MASTER_DOC_ID) {
      if (fileOrId.masterDoc && fileOrId.masterDoc.available === true) {
        return buildVirtualMasterDocFile(fileOrId.masterDoc)
      }
      return isMasterDocAvailable() ? buildVirtualMasterDocFile() : null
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

    // Unified single Canvas bar (<= 40px): Mobile back + Space Drawer pill + active file title
    // (or open-file tabs ONLY when >= 2 files are actively open side-by-side) + viewer actions + Close.
    const tabsRow = document.createElement('div')
    tabsRow.className = 'canvas-tabs-row is-unified-canvas-bar'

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
    spaceToggleBtn.title = '打开统一文件空间目录树'
    spaceToggleBtn.setAttribute('aria-label', '文件空间')
    spaceToggleBtn.setAttribute('aria-controls', 'drawer-studio')
    spaceToggleBtn.setAttribute('aria-expanded', String(spaceDrawerOpen))

    const spaceLabel = document.createElement('span')
    spaceLabel.className = 'canvas-space-label'
    spaceLabel.textContent = '文件空间'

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

    let tabsStrip = null
    if (targetFile) {
      // Collect only actively opened files for the horizontal tab strip (hidden unless >= 2 open)
      const openGroups = []
      const seenGroupKeys = new Set()
      const orderedIds = openFileIds.includes(targetFile.id)
        ? openFileIds
        : [...openFileIds, targetFile.id]

      for (const fid of orderedIds) {
        if (fid === VIRTUAL_MASTER_DOC_ID && isMasterDocAvailable()) {
          if (!seenGroupKeys.has(VIRTUAL_MASTER_DOC_ID)) {
            seenGroupKeys.add(VIRTUAL_MASTER_DOC_ID)
            const mFile = buildVirtualMasterDocFile()
            openGroups.push({
              groupKey: VIRTUAL_MASTER_DOC_ID,
              label: mFile.displayTitle || mFile.filename,
              shortLabel: mFile.displayTitle || stripVersionFromBasename(mFile.filename),
              area: 'deliverables',
              spaceScope: 'project',
              isVirtualMasterDoc: true,
              latest: { file: mFile },
              versions: [{ file: mFile, versionLabel: mFile.version || '主文档' }],
            })
          }
          continue
        }
        if (fid === VIRTUAL_OPS_FILE_ID && hasLiveOpsSignalContext() && !findPrimaryPluginArtifact()) {
          if (!seenGroupKeys.has(VIRTUAL_OPS_FILE_ID)) {
            seenGroupKeys.add(VIRTUAL_OPS_FILE_ID)
            const vFile = buildVirtualOpsCanvasFile()
            openGroups.push({
              groupKey: VIRTUAL_OPS_FILE_ID,
              label: vFile.filename,
              shortLabel: stripVersionFromBasename(vFile.filename),
              area: vFile.area,
              spaceScope: 'project',
              latest: { file: vFile },
              versions: [{ file: vFile, versionLabel: '实时视图' }],
            })
          }
          continue
        }
        const g = catalog.fileIdToGroup.get(fid)
        if (g) {
          if (!seenGroupKeys.has(g.groupKey)) {
            seenGroupKeys.add(g.groupKey)
            openGroups.push(g)
          }
          continue
        }
        const known = fid === targetFile.id ? targetFile : findKnownFileById(fid)
        if (known && !seenGroupKeys.has(known.id)) {
          seenGroupKeys.add(known.id)
          const kScope = resolveFileSpaceScope(known)
          openGroups.push({
            groupKey: known.id,
            label: known.filename,
            shortLabel: stripVersionFromBasename(known.filename),
            area: known.area || kScope,
            spaceScope: kScope,
            latest: { file: known },
            versions: [{ file: known, versionLabel: fid === targetFile.id ? currentVersionLabel : null }],
          })
        }
      }

      if (openGroups.length >= 2) {
        tabsStrip = document.createElement('div')
        tabsStrip.className = 'canvas-file-tabs'
        tabsStrip.setAttribute('role', 'tablist')
        tabsStrip.setAttribute('aria-label', '已打开文件切换')
        tabsStrip.addEventListener('scroll', () => syncFileTabsOverflow(tabsStrip), { passive: true })

        for (const g of openGroups) {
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

          if (g.isVirtualMasterDoc || g.latest?.file?.isVirtualMasterDoc) {
            const mBadge = document.createElement('span')
            mBadge.className = 'canvas-tab-space-pill is-master-doc'
            mBadge.textContent = '主文档'
            tab.appendChild(mBadge)
          } else if (gScope === 'shared_customer') {
            const sBadge = document.createElement('span')
            sBadge.className = 'canvas-tab-space-pill is-shared-customer'
            sBadge.textContent = '共享'
            tab.appendChild(sBadge)
          } else if (gScope === 'shared_studio') {
            const sBadge = document.createElement('span')
            sBadge.className = 'canvas-tab-space-pill is-shared-studio'
            sBadge.textContent = '参考'
            tab.appendChild(sBadge)
          }

          tab.addEventListener('click', () => {
            if (!isSelected) {
              void openFile(g.latest.file, { confirmIfDirty: true })
            }
          })
          tabsStrip.appendChild(tab)
        }
        tabsRow.appendChild(tabsStrip)
      } else {
        // Single active file: clean compact title + optional shared/version badge (zero open-file tab strip)
        const currentMeta = document.createElement('div')
        currentMeta.className = 'canvas-current-file-meta'

        if (isSharedTarget) {
          const spaceBadge = document.createElement('span')
          spaceBadge.className = `canvas-space-badge scope-${targetScope}`
          spaceBadge.textContent = targetScope === 'shared_customer' ? '共享空间' : '工作室参考'
          currentMeta.appendChild(spaceBadge)
        } else if (targetFile.isVirtualMasterDoc) {
          const mBadge = document.createElement('span')
          mBadge.className = 'canvas-tab-space-pill is-master-doc'
          mBadge.textContent = '主文档'
          currentMeta.appendChild(mBadge)
        }

        const titleEl = document.createElement('span')
        titleEl.className = 'canvas-current-file-name'
        titleEl.textContent = (targetFile.displayTitle || targetFile.filename || '').replace(/\.(?:md|markdown)$/i, '')
        titleEl.title = targetFile.filename || ''
        currentMeta.appendChild(titleEl)

        tabsRow.appendChild(currentMeta)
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
        tabsRow.appendChild(verSwitcher)
      } else if (currentVersionLabel) {
        const verBadge = document.createElement('span')
        verBadge.className = 'canvas-single-ver'
        verBadge.textContent = currentVersionLabel
        tabsRow.appendChild(verBadge)
      }
    } else {
      const explorerTitle = document.createElement('span')
      explorerTitle.className = 'canvas-explorer-heading'
      explorerTitle.textContent = '成果画布'
      tabsRow.appendChild(explorerTitle)
    }

    const actionsSlot = existingActionsSlot || document.createElement('div')
    if (!existingActionsSlot) {
      actionsSlot.className = 'canvas-viewer-actions'
      actionsSlot.id = 'canvas-viewer-actions'
    }
    if (targetFile) {
      tabsRow.appendChild(actionsSlot)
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

    tabsRow.appendChild(closeBtn)
    header.appendChild(tabsRow)

    if (tabsStrip) {
      revealActiveFileTab(tabsStrip)
    }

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
    const stageEl = resolveStageEl()
    if (!paneEl || !stageEl) return null
    stageEl.replaceChildren()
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
    stageEl.append(headerInfo.header, workspaceShell)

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
    lastPanoramaSig = ''
    isDiffModeActive = Boolean(options.diff)
    activeFile = target
    if (target.id && !openFileIds.includes(target.id)) {
      const targetGroup = catalog.fileIdToGroup.get(target.id)
      const sameGroupIdx = targetGroup
        ? openFileIds.findIndex((id) => catalog.fileIdToGroup.get(id)?.groupKey === targetGroup.groupKey)
        : -1
      if (sameGroupIdx >= 0) {
        openFileIds[sameGroupIdx] = target.id
      } else {
        openFileIds = [...openFileIds.slice(-7), target.id]
      }
    }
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
        const sectionTitle =
          metadata?.sectionTitle || anchor?.locator?.sectionTitle || ''
        const resolvedMod =
          !metadata?.moduleId && isMasterDocAvailable()
            ? resolveMasterDocModuleForHeading({
                sourceMap: activeMasterDoc?.sourceMap,
                sectionTitle,
              })
            : null
        const moduleId =
          metadata?.moduleId ||
          anchor?.locator?.custom?.moduleId ||
          resolvedMod?.moduleId ||
          undefined
        const modulePath =
          metadata?.modulePath ||
          anchor?.locator?.custom?.modulePath ||
          resolvedMod?.path ||
          undefined
        const previewCtx = buildPreviewContextPayload({
          previewProjectId: project.id,
          previewProjectTitle: project.title,
          moduleId,
          modulePath,
          sectionTitle,
          fileId: anchor?.targetId || target.id,
          filename: target.filename,
          chatProjectId,
        })
        const enrichedMetadata = {
          ...(metadata || {}),
          ...previewCtx,
        }
        const enrichedAnchor = anchor
          ? {
              ...anchor,
              locator: {
                ...(anchor.locator || {}),
                ...(sectionTitle ? { sectionTitle } : {}),
                custom: {
                  ...(anchor.locator?.custom || {}),
                  previewProjectId: project.id,
                  ...(moduleId ? { moduleId } : {}),
                  ...(modulePath ? { modulePath } : {}),
                },
              },
            }
          : anchor
        const res = await apiCreateAnnotation(project.id, {
          anchor: enrichedAnchor,
          presetId,
          comment,
          metadata: enrichedMetadata,
        })
        if (res?.annotation) {
          upsertAnnotation(res.annotation)
        }
        onAnnotationCreated?.({ ...res, previewContext: previewCtx })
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
      quoteToChat: ({ fileId, filename, sectionTitle, selectedText, moduleId, modulePath }) => {
        const resolvedMod =
          !moduleId && isMasterDocAvailable()
            ? resolveMasterDocModuleForHeading({
                sourceMap: activeMasterDoc?.sourceMap,
                sectionTitle,
              })
            : null
        const finalModuleId = moduleId || resolvedMod?.moduleId || undefined
        const finalModulePath = modulePath || resolvedMod?.path || undefined
        onQuoteToChat?.({
          fileId: fileId || target.id,
          filename: filename || target.filename,
          sectionTitle: sectionTitle || '',
          selectedText: String(selectedText || '').trim(),
          spaceScope: targetScope,
          previewProjectId: project?.id || null,
          previewProjectTitle: project?.title || '',
          ...(finalModuleId ? { moduleId: finalModuleId } : {}),
          ...(finalModulePath ? { modulePath: finalModulePath } : {}),
        })
        if (window.innerWidth < 1024) {
          void close()
        }
      },
    }

    try {
      let mountResult
      if (target.isVirtualMasterDoc && isMasterDocAvailable(target.masterDoc || activeMasterDoc)) {
        const docPayload = target.masterDoc || activeMasterDoc
        mountResult = mountLinkedMasterDocView(shell.bodyHost, {
          project,
          masterDoc: docPayload,
          toolbarActionsEl: shell.actionsSlot,
          annotations,
          annotationPresets,
          onShowToast: (msg, tone) => onShowToast?.(msg, tone),
          onCompileDocx: async ({ projectId: pid, manifestPath }) => {
            const targetPid = pid || project?.id
            if (!targetPid) throw new Error('请先选择工程')
            const compileFn =
              typeof compileMasterDoc === 'function'
                ? compileMasterDoc
                : apiCompileProjectMasterDoc
            const compiled = await compileFn(targetPid, { manifestPath })
            triggerBlobDownload(compiled.blob, compiled.filename)
            onShowToast?.(`已编译并导出 Word：${compiled.filename}`, 'ok', 3400)
            return compiled
          },
          onDiscussSection: ({ previewProjectId, previewProjectTitle, moduleId, path: modPath, sectionTitle, filename }) => {
            onQuoteToChat?.({
              fileId: resolveAnnotationTargetIdForMasterDoc(modPath),
              filename: filename || target.filename,
              sectionTitle: sectionTitle || '',
              selectedText: '',
              spaceScope: 'project',
              previewProjectId: previewProjectId || project?.id || null,
              previewProjectTitle: previewProjectTitle || project?.title || '',
              ...(moduleId ? { moduleId } : {}),
              ...(modPath ? { modulePath: modPath } : {}),
            })
            if (typeof window !== 'undefined' && window.innerWidth < 1024) {
              void close()
            }
          },
          onAnnotateSection: async ({ preset, moduleId, sectionTitle, path: modPath, exact }) => {
            const targetId = resolveAnnotationTargetIdForMasterDoc(modPath)
            const res = await ctx.createAnnotation({
              anchor: {
                targetKind: 'file',
                targetId,
                ...(docPayload.version ? { version: docPayload.version } : {}),
                locator: {
                  kind: 'text_quote',
                  exact: exact || sectionTitle || docPayload.title || '章节标记',
                  sectionTitle: sectionTitle || '',
                  custom: {
                    previewProjectId: project?.id || null,
                    ...(moduleId ? { moduleId } : {}),
                    ...(modPath ? { modulePath: modPath } : {}),
                  },
                },
              },
              presetId: preset?.id || 'revise',
              metadata: {
                previewProjectId: project?.id || null,
                ...(moduleId ? { moduleId } : {}),
                ...(modPath ? { modulePath: modPath } : {}),
                sectionTitle: sectionTitle || '',
              },
            })
            onShowToast?.(`已标记「${sectionTitle || preset?.label || '章节'}」并附带工程定位`)
            return res
          },
        })
      } else {
        mountResult = matchedViewer
          ? await matchedViewer.mount(shell.bodyHost, ctx)
          : mountFallbackViewer(shell.bodyHost, ctx)
      }

      if (token !== openToken) {
        if (mountResult && typeof mountResult.destroy === 'function') {
          mountResult.destroy()
        }
        return false
      }

      activeViewerHandle = mountResult && typeof mountResult === 'object' ? mountResult : null
      activeCtx = ctx
      collapseDownloadChromeToOverflowMenu(shell.actionsSlot, target, ctx)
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
        activeFile.isVirtualMasterDoc || prefersAllAnnotationsForRecipe()
          ? annotations
          : getAnnotationsForFile(activeFile),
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
        activeFile.isVirtualMasterDoc || prefersAllAnnotationsForRecipe()
          ? annotations
          : getAnnotationsForFile(activeFile),
      )
    }
  }

  async function loadMasterDoc(projectId, { autoOpen = false, manifestPath } = {}) {
    const pid = projectId || project?.id
    if (!pid) return null
    const fetchFn =
      typeof fetchMasterDoc === 'function'
        ? fetchMasterDoc
        : typeof globalThis.fetch === 'function'
          ? apiGetProjectMasterDoc
          : null
    if (!fetchFn) return null
    const probeSeq = ++masterDocProbeToken
    try {
      const doc = await fetchFn(pid, manifestPath ? { manifestPath } : undefined)
      if (probeSeq !== masterDocProbeToken || project?.id !== pid) {
        return doc || null
      }
      activeMasterDoc = doc && doc.available === true ? doc : null
      onMasterDocLoaded?.(pid, doc || { available: false })
      if (isMasterDocAvailable(activeMasterDoc)) {
        if (autoOpen || (!activeFile && isOpen)) {
          await openFile(buildVirtualMasterDocFile(activeMasterDoc))
        } else if (isOpen && activeHeaderEl && activeFile) {
          refreshHeaderInPlace(activeFile)
        }
      }
      return doc || { available: false }
    } catch {
      // Fail-soft when /master-doc returns 404 or is unavailable
      if (probeSeq === masterDocProbeToken && project?.id === pid) {
        activeMasterDoc = null
      }
      return { available: false }
    }
  }

  function dispatchQuickPromptToChat(promptText) {
    const clean = String(promptText || '').trim()
    if (!clean) return false
    if (typeof onQuickPrompt === 'function') {
      onQuickPrompt(clean)
      return true
    }
    if (typeof document === 'undefined') return false
    const input = document.getElementById('chat-input')
    if (!input) return false
    if (input.disabled) {
      onShowToast?.('当前输入框暂不可用', 'warn')
      return false
    }
    input.value = clean
    const form = document.getElementById('chat-form')
    if (form && typeof form.requestSubmit === 'function') {
      form.requestSubmit()
      return true
    }
    const sendBtn = document.getElementById('btn-chat-send')
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click()
      return true
    }
    input.focus?.()
    return true
  }

  function computeCanvasFilesSig(list) {
    if (!Array.isArray(list) || list.length === 0) return '0'
    const first = list[0]
    const last = list[list.length - 1]
    const mid = list[list.length >> 1]
    return `${list.length}:${first?.id || ''}:${first?.path || ''}:${first?.bytes ?? ''}:${mid?.id || ''}:${last?.id || ''}:${last?.path || ''}:${last?.bytes ?? ''}:${last?.sha256 || ''}`
  }

  function openEmptyProjectPreview(targetProject = project) {
    const nextSig = `${targetProject?.id || ''}:${targetProject?.archivedAt || ''}:${computeCanvasFilesSig(files)}`
    if (
      isOpen &&
      !activeFile &&
      lastPanoramaSig === nextSig &&
      activeBodyHost &&
      activeBodyHost.querySelector?.('#canvas-empty-state')
    ) {
      syncHeaderSpaceTrigger()
      return true
    }

    openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    isDiffModeActive = false
    activeFile = null
    isOpen = true
    syncOpenClasses()

    const shell = renderPaneShell(null)
    if (!shell) return false

    const panorama = createProjectPanorama({
      project: targetProject,
      files,
      isPreviewable: isFilePreviewableForController,
      onOpenSpace: (tab) => onOpenSpaceDrawer?.(tab),
      onOpenFile: (file) => {
        void openFile(file)
      },
      onQuickPrompt: dispatchQuickPromptToChat,
    })
    if (panorama) {
      shell.bodyHost.replaceChildren(panorama)
      lastPanoramaSig = nextSig
    }
    return true
  }

  async function switchPreviewProject(
    nextProject,
    { files: nextFiles, events: nextEvents, annotations: nextAnnotations, masterDoc: nextMasterDoc, chatProjectId: nextChatId } = {},
  ) {
    const resolvedProject =
      typeof nextProject === 'string' ? { id: nextProject, title: nextProject } : nextProject
    if (!resolvedProject?.id) return false

    if (activeViewerHandle?.hasUnsavedChanges?.()) {
      await flushUnsavedDraft()
    }

    setProjectContext({
      project: resolvedProject,
      ...(nextChatId !== undefined ? { chatProjectId: nextChatId } : {}),
      files: nextFiles ?? [],
      events: nextEvents ?? [],
      annotations: nextAnnotations ?? [],
      masterDoc: nextMasterDoc !== undefined ? nextMasterDoc : null,
      preserveOpenOnSwitch: true,
    })

    let resolvedMaster = nextMasterDoc !== undefined ? nextMasterDoc : null
    if (nextMasterDoc === undefined) {
      resolvedMaster = await loadMasterDoc(resolvedProject.id, { autoOpen: false })
    }

    if (isMasterDocAvailable(resolvedMaster)) {
      return openFile(buildVirtualMasterDocFile(resolvedMaster))
    }
    const fallbackFile = getDefaultOpenFile()
    if (fallbackFile) {
      return openFile(fallbackFile)
    }
    return openEmptyProjectPreview(resolvedProject)
  }

  function setProjectContext({
    definition: nextDefinition,
    project: nextProject,
    chatProjectId: nextChatProjectId,
    isExplicitOperator: nextIsExplicitOperator,
    files: nextFiles = [],
    events: nextEvents = [],
    sharedSpaces: nextSharedSpaces,
    annotations: nextAnnotations,
    annotationPresets: nextPresets,
    masterDoc: nextMasterDoc,
    preserveOpenOnSwitch = false,
  }) {
    const prevProjectId = project?.id || null
    const nextProjectId = nextProject?.id || null
    const nextContextSig = [
      nextDefinition !== undefined ? nextDefinition?.id || '' : definition?.id || '',
      nextProjectId || '',
      nextProject?.updatedAt || '',
      nextProject?.archivedAt || '',
      nextProject?.status || '',
      nextChatProjectId !== undefined ? nextChatProjectId || '' : chatProjectId || '',
      nextIsExplicitOperator !== undefined ? (nextIsExplicitOperator ? 1 : 0) : (isExplicitOperator ? 1 : 0),
      computeCanvasFilesSig(nextFiles),
      `${Array.isArray(nextEvents) ? nextEvents.length : 0}:${nextEvents?.[nextEvents.length - 1]?.seq || 0}`,
      Array.isArray(nextAnnotations)
        ? `${nextAnnotations.length}:${nextAnnotations[nextAnnotations.length - 1]?.status || ''}`
        : 'keep',
      nextSharedSpaces
        ? `${nextSharedSpaces.customerFiles?.length || 0}:${nextSharedSpaces.studioFiles?.length || 0}`
        : 'keep',
      nextMasterDoc !== undefined
        ? `${nextMasterDoc?.available ? 1 : 0}:${nextMasterDoc?.docId || ''}:${nextMasterDoc?.version || ''}`
        : 'keep',
    ].join('|')
    if (prevProjectId && prevProjectId === nextProjectId && nextContextSig === lastProjectContextSig) {
      return
    }
    lastProjectContextSig = nextContextSig
    if (nextChatProjectId !== undefined) {
      chatProjectId = nextChatProjectId || null
    }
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
    if (nextMasterDoc !== undefined) {
      activeMasterDoc = nextMasterDoc && nextMasterDoc.available === true ? nextMasterDoc : null
    } else if (prevProjectId !== nextProjectId) {
      activeMasterDoc = null
    }
    if (nextSharedSpaces) {
      sharedSpaces = {
        studioFiles: Array.isArray(nextSharedSpaces.studioFiles) ? nextSharedSpaces.studioFiles : [],
        customerFiles: Array.isArray(nextSharedSpaces.customerFiles) ? nextSharedSpaces.customerFiles : [],
      }
    }
    catalog = buildFileCatalog(files, events, sharedSpaces)

    if (prevProjectId !== nextProjectId) {
      openFileIds = []
      // Preserve shared space cache entries across project switches; clear project-scoped entries
      for (const key of [...bufferCache.keys()]) {
        if (key.startsWith('project:')) bufferCache.delete(key)
      }
      if (
        !preserveOpenOnSwitch &&
        isOpen &&
        (!activeFile || !isSharedSpaceScope(resolveFileSpaceScope(activeFile)))
      ) {
        close()
      }
      if (nextProjectId && nextMasterDoc === undefined && (autoCheckMasterDoc || typeof fetchMasterDoc === 'function')) {
        void loadMasterDoc(nextProjectId, { autoOpen: false })
      }
      return
    }

    if (isOpen && activeHeaderEl) {
      syncHeaderSpaceTrigger()
    }

    if (isOpen && activeFile) {
      if (activeFile.isVirtualMasterDoc) {
        if (!isMasterDocAvailable()) {
          const fallback = getDefaultOpenFile()
          if (fallback) void openFile(fallback)
          else close()
        } else if (activeViewerHandle?.setAnnotations && Array.isArray(nextAnnotations)) {
          activeViewerHandle.setAnnotations(annotations)
        }
        return
      }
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

  function openSpaceExplorer(options = {}) {
    if (options && options.inline === true) {
      return openFileSpaceView(options)
    }
    onOpenSpaceDrawer?.('project')
    return Promise.resolve(true)
  }

  function openFileSpaceView({
    workspaceTree = null,
    projects = [],
    uploadingFiles = [],
    onSelectFile = null,
    onAskAgentForDownload = null,
  } = {}) {
    openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    lastPanoramaSig = ''
    isDiffModeActive = false
    activeFile = null
    isOpen = true
    syncOpenClasses()

    const shell = renderPaneShell(null)
    if (!shell) return Promise.resolve(false)

    const host = document.createElement('div')
    host.className = 'canvas-inline-space-host'
    const treeHandle = createFileSpaceTree({
      title: '文件空间',
      workspaceTree,
      projects,
      activeProject: project,
      files,
      sharedSpaces,
      uploadingFiles,
      activeFileId: null,
      isPreviewable: isFilePreviewableForController,
      getDownloadUrl: (file, root) => {
        const scope = resolveFileSpaceScope(file)
        if (isSharedSpaceScope(scope)) return sharedFileContentUrl(file.id, false)
        const pid = file.projectId || root?.projectId || project?.id
        return pid ? buildFileDownloadUrl(pid, file.id) : '#'
      },
      onSelectFile: (file, root) => {
        if (typeof onSelectFile === 'function') {
          onSelectFile(file, root)
        } else {
          void openFile(file)
        }
      },
      onAskAgentForDownload: (file, root) => {
        if (typeof onAskAgentForDownload === 'function') {
          onAskAgentForDownload(file, root)
        } else {
          dispatchQuickPromptToChat(`请给我「${file.filename}」的直接下载链接`)
        }
      },
    })
    if (treeHandle?.el) {
      host.appendChild(treeHandle.el)
      activeMountCleanup = () => treeHandle.destroy()
      activeViewerHandle = treeHandle
    }
    shell.bodyHost.replaceChildren(host)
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
    const isSheetRecipe =
      definition?.canvasPluginId === 'sheet' || definition?.canvasPluginId === 'sheet-canvas'
    if (
      isMasterDocAvailable() &&
      definition?.canvasPluginId !== 'ops-canvas' &&
      !isSheetRecipe
    ) {
      return buildVirtualMasterDocFile()
    }
    const primaryArtifact = findPrimaryPluginArtifact()
    if (primaryArtifact && isFilePreviewableForController(primaryArtifact)) {
      return primaryArtifact
    }
    const activePlugin = getActivePluginDescriptor()
    const preferredExts =
      activePlugin?.primaryExtensions?.length > 0 && definition?.canvasPluginId !== 'ops-canvas'
        ? activePlugin.primaryExtensions
        : isSheetRecipe
          ? ['.xlsx', '.xls', '.csv', '.sheet.json']
          : []
    if (preferredExts.length > 0) {
      // Non-sheet recipes (e.g. Doc Studio) NEVER auto-open raw `inputs/` files as deliverables
      const eligibleGroups = catalog.groups.filter(
        (g) => g.spaceScope === 'project' && (isSheetRecipe || g.area === 'deliverables'),
      )
      for (const ext of preferredExts) {
        const hit = eligibleGroups.find((g) => {
          const fname = String(g.latest?.file?.filename || '').toLowerCase()
          const matchesExt = ext.indexOf('.', 1) > 0 ? fname.endsWith(ext) : getFileExtension(fname) === ext
          return matchesExt && isFilePreviewableForController(g.latest.file)
        })
        if (hit) return hit.latest.file
      }
    }
    const deliverable = catalog.groups.find(
      (g) => g.spaceScope === 'project' && g.area === 'deliverables' && isFilePreviewableForController(g.latest.file),
    )
    if (deliverable) return deliverable.latest.file
    if (hasLiveOpsSignalContext()) {
      return buildVirtualOpsCanvasFile()
    }
    return null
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
    const stageEl = resolveStageEl() || paneEl
    const shellNode = activeBodyHost?.parentNode
    if (shellNode && shellNode.parentNode === stageEl) {
      stageEl.insertBefore(banner, shellNode)
    } else if (activeBodyHost && activeBodyHost.parentNode === stageEl) {
      stageEl.insertBefore(banner, activeBodyHost)
    } else {
      stageEl.appendChild(banner)
    }
  }

  const v5CanvasRuntime =
    typeof document !== 'undefined' && document.getElementById('v5-canvas-root')
      ? initV5CanvasRuntime({ onShowToast })
      : null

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
    loadMasterDoc,
    getMasterDoc: () => activeMasterDoc,
    openMasterDoc: (docOverride) => {
      const doc = docOverride || activeMasterDoc
      if (!isMasterDocAvailable(doc)) return Promise.resolve(false)
      if (docOverride) activeMasterDoc = docOverride
      return openFile(buildVirtualMasterDocFile(doc))
    },
    switchPreviewProject,
    openEmptyProjectPreview,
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
    getV5Canvas: () => v5CanvasRuntime,
    openV5Brief: (projectId, opts) => v5CanvasRuntime?.openBrief?.(projectId, opts) ?? null,
    openV5Doc: (fileOrId, opts) => v5CanvasRuntime?.openRigidA4Doc?.(fileOrId, opts) ?? null,
    openV5Versions: (projectId, opts) => v5CanvasRuntime?.openVersions?.(projectId, opts) ?? null,
    handleCanvasFocus: (focusPayload) => v5CanvasRuntime?.handleCanvasFocus?.(focusPayload) ?? false,
    openFile,
    openSpaceExplorer,
    openFileSpaceView,
    openAndFocus,
    close,
    flushUnsavedDraft,
    hasUnsavedChanges,
    isOpen: () => isOpen,
    getActiveFile: () => activeFile,
    getPreviewProject: () => project,
    getActiveViewerHandle: () => activeViewerHandle,
    getPreviewableFiles,
    getDefaultOpenFile,
  }

  if (canvasRegistry) {
    controllerApi.setCanvasRegistry(canvasRegistry)
  }

  return controllerApi
}
