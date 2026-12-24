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

const PREVIEWABLE_EXTS = new Set(['.md', '.markdown', '.txt', '.docx', '.pdf'])

export function registerCanvasViewer(viewerDef) {
  if (!viewerDef || !viewerDef.id || typeof viewerDef.match !== 'function' || typeof viewerDef.mount !== 'function') {
    throw new Error('Invalid canvas viewer definition')
  }
  const idx = registeredViewers.findIndex((v) => v.id === viewerDef.id)
  if (idx >= 0) registeredViewers[idx] = viewerDef
  else registeredViewers.push(viewerDef)
  registeredViewers.sort((a, b) => (b.priority || 0) - (a.priority || 0))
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

export function isCanvasPreviewableFile(file) {
  if (!file) return false
  const mime = String(file.mimeType || '').toLowerCase()
  if (mime.startsWith('audio/')) return false
  const ext = getFileExtension(file.filename)
  if (PREVIEWABLE_EXTS.has(ext)) return true
  if (
    mime.startsWith('text/') ||
    mime === 'application/pdf' ||
    mime.includes('wordprocessingml')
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

  // Exclude voice recordings from canvas document switcher unless explicitly opened
  const projectVisible = (files || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/'))
    .map((f) => normalizeCanvasFile(f, 'project'))

  const sharedCustomerVisible = (sharedSpaces?.customerFiles || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/'))
    .map((f) => normalizeCanvasFile(f, 'shared_customer'))

  const sharedStudioVisible = (sharedSpaces?.studioFiles || [])
    .filter((f) => !String(f?.mimeType || '').toLowerCase().startsWith('audio/'))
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
  meta.textContent = `${formatBytes(ctx.file.bytes)} · ${ctx.file.mimeType || '未知格式'} · 暂不支持在线预览，请直接下载查看原件。`

  const dl = document.createElement('a')
  dl.className = 'btn btn-primary btn-touch'
  dl.href = ctx.getDownloadUrl(ctx.file.id)
  dl.target = '_blank'
  dl.rel = 'noopener'
  dl.textContent = '下载原件查看'

  wrap.append(badge, title, meta, dl)
  container.replaceChildren(wrap)
  return { destroy() {} }
}

export function createWorkspaceCanvasController({
  appEl,
  splitEl,
  resizerEl,
  paneEl,
  onQuoteToChat,
  onOpenStateChange,
  onShowToast,
  onAnnotationCreated,
  onDraftSaved,
  onFocusTimelineEvent,
} = {}) {
  let project = null
  let files = []
  let events = []
  let annotations = []
  let annotationPresets = [...DEFAULT_ANNOTATION_PRESETS]
  let sharedSpaces = { studioFiles: [], customerFiles: [] }
  let catalog = {
    groups: [],
    fileIdToGroup: new Map(),
    bundleMap: new Map(),
    visibleFiles: [],
    projectVisible: [],
  }

  let isOpen = false
  let activeFile = null
  let activeMountCleanup = null
  let activeViewerHandle = null
  let activeCtx = null
  let activeHeaderEl = null
  let activeUpdateBannerEl = null
  let activeBodyHost = null
  let canvasActivities = []
  let openToken = 0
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

  function renderHeaderActivityBadge(headerEl, targetFile) {
    if (!headerEl || !targetFile) return
    const slot = headerEl.querySelector('#canvas-header-activity-slot')
    if (!slot) return
    slot.textContent = ''
    const matching = getActivitiesForFile(targetFile)
    if (matching.length === 0) {
      slot.classList.add('hidden')
      return
    }
    slot.classList.remove('hidden')
    const act = matching[0]
    const pill = document.createElement('span')
    pill.className = `canvas-header-activity-pill tone-${act.tone || 'neutral'}`
    const dot = document.createElement('span')
    dot.className = 'canvas-activity-dot'
    dot.setAttribute('aria-hidden', 'true')
    const actionLabel =
      act.action === 'editing'
        ? '修订中'
        : act.action === 'reviewing'
          ? '复核中'
          : act.action === 'reading'
            ? '查阅中'
            : act.action === 'diff_ready'
              ? '新版就绪'
              : '协同中'
    const txt = document.createElement('span')
    txt.textContent = `${act.agentLabel || act.agentRole} ${actionLabel}${matching.length > 1 ? ` +${matching.length - 1}` : ''}`
    pill.append(dot, txt)
    slot.appendChild(pill)
  }

  function syncOpenClasses() {
    if (appEl) appEl.classList.toggle('has-canvas-open', isOpen)
    if (splitEl) splitEl.classList.toggle('is-canvas-open', isOpen)
    if (resizerEl) resizerEl.classList.toggle('hidden', !isOpen)
    if (paneEl) paneEl.classList.toggle('hidden', !isOpen)
    onOpenStateChange?.(isOpen, activeFile)
  }

  function close() {
    if (!isOpen && !activeFile) return
    openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    isOpen = false
    activeFile = null
    activeHeaderEl = null
    activeBodyHost = null
    fileTabsResizeObserver?.disconnect()
    fileTabsResizeObserver = null
    if (paneEl) paneEl.replaceChildren()
    syncOpenClasses()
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
    const targetScope = resolveFileSpaceScope(targetFile)
    const isSharedTarget = isSharedSpaceScope(targetScope)

    const group = catalog.fileIdToGroup.get(targetFile.id) || null
    const versions = group ? group.versions : []
    const currentVersionIdx = versions.findIndex((v) => v.file.id === targetFile.id)
    const currentEntry = currentVersionIdx >= 0 ? versions[currentVersionIdx] : null
    const currentVersionLabel = isSharedTarget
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

    // Row 1: Mobile back + File switcher tabs + Close button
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
    mobileBackBtn.addEventListener('click', () => close())
    tabsRow.appendChild(mobileBackBtn)

    const tabsStrip = document.createElement('div')
    tabsStrip.className = 'canvas-file-tabs'
    tabsStrip.setAttribute('role', 'tablist')
    tabsStrip.setAttribute('aria-label', '项目空间与共享空间文件切换')
    tabsStrip.addEventListener('scroll', () => syncFileTabsOverflow(tabsStrip), { passive: true })

    // Include project file groups plus the active shared file (and any previewable shared files)
    const tabGroups = catalog.groups.length > 0
      ? catalog.groups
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

    // Ensure currently open file always appears in tab strip even if not yet in catalog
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
      lbl.textContent = g.latest.file.filename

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
      } else if (g.versions.length > 1) {
        const badge = document.createElement('span')
        badge.className = 'canvas-tab-ver-count'
        badge.textContent = isSelected && currentVersionLabel ? currentVersionLabel : `${g.versions.length}版`
        tab.appendChild(badge)
      }

      tab.addEventListener('click', () => {
        if (!isSelected) {
          void openFile(g.latest.file, { confirmIfDirty: true })
        }
      })
      tabsStrip.appendChild(tab)
    }

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.id = 'btn-canvas-close'
    closeBtn.className = 'canvas-close-btn'
    closeBtn.setAttribute('aria-label', '关闭成果画布')
    closeBtn.title = '关闭画布'
    closeBtn.appendChild(createIconSvg('M5.5 5.5l9 9M14.5 5.5l-9 9'))
    closeBtn.addEventListener('click', () => close())

    tabsRow.append(tabsStrip, closeBtn)
    header.appendChild(tabsRow)

    // Row 2: Active space badge + document meta + version switcher + contextual viewer actions
    const toolsRow = document.createElement('div')
    toolsRow.className = 'canvas-tools-row'

    const metaSide = document.createElement('div')
    metaSide.className = 'canvas-doc-meta'

    const spaceBadge = document.createElement('span')
    spaceBadge.className = `canvas-space-badge scope-${targetScope}`
    spaceBadge.textContent =
      targetScope === 'shared_customer'
        ? '共享空间'
        : targetScope === 'shared_studio'
          ? '工作室参考'
          : '项目空间'
    metaSide.appendChild(spaceBadge)

    if (!isSharedTarget) {
      const isWorkingDraft = Boolean(currentEntry?.isWorkingDraft) || (
        targetFile.area === 'working' &&
        (String(targetFile.path || '').startsWith('working-drafts/') ||
          String(targetFile.version || '').startsWith('draft:'))
      )
      const areaTag = document.createElement('span')
      areaTag.className = `canvas-area-tag area-${targetFile.area || 'deliverables'}`
      areaTag.textContent =
        targetFile.area === 'deliverables'
          ? '交付成稿'
          : targetFile.area === 'working'
            ? (isWorkingDraft ? '工作草稿' : '过程稿')
            : '上传资料'
      metaSide.appendChild(areaTag)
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

    const sizeNote = document.createElement('span')
    sizeNote.className = 'canvas-size-note mono'
    sizeNote.textContent = formatBytes(targetFile.bytes)
    metaSide.appendChild(sizeNote)

    const activitySlot = document.createElement('span')
    activitySlot.id = 'canvas-header-activity-slot'
    activitySlot.className = 'canvas-header-activity-slot hidden'
    metaSide.appendChild(activitySlot)

    const actionsSlot = existingActionsSlot || document.createElement('div')
    if (!existingActionsSlot) {
      actionsSlot.className = 'canvas-viewer-actions'
      actionsSlot.id = 'canvas-viewer-actions'
    }

    toolsRow.append(metaSide, actionsSlot)
    header.appendChild(toolsRow)

    renderHeaderActivityBadge(header, targetFile)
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

    const headerInfo = buildHeaderShell(targetFile, null)
    const bodyHost = document.createElement('div')
    bodyHost.className = 'canvas-body-host'
    bodyHost.id = 'canvas-body-host'

    activeHeaderEl = headerInfo.header
    activeBodyHost = bodyHost
    paneEl.append(headerInfo.header, bodyHost)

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
    if (
      options.confirmIfDirty &&
      activeViewerHandle?.hasUnsavedChanges?.() &&
      typeof window !== 'undefined' &&
      !window.confirm('当前文档有未保存的草稿修改，切换版本或文件将丢失未保存改动，确定继续吗？')
    ) {
      return false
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
    activeFile = target
    isOpen = true
    syncOpenClasses()

    const shell = renderPaneShell(target)
    if (!shell) return false

    const loading = document.createElement('div')
    loading.className = 'canvas-loading-state'
    loading.innerHTML = '<span class="canvas-spinner" aria-hidden="true"></span><span>正在加载文档画布…</span>'
    shell.bodyHost.replaceChildren(loading)

    const matchedViewer = registeredViewers.find((v) => {
      try {
        return Boolean(v.match(target))
      } catch {
        return false
      }
    })

    clearUpdateBanner()
    const ctx = {
      project,
      file: target,
      spaceScope: targetScope,
      files,
      events,
      annotationPresets,
      annotations: getAnnotationsForFile(target),
      canvasActivities: getActivitiesForFile(target),
      versions: shell.versions,
      currentVersionLabel: shell.currentVersionLabel,
      previousVersionFile: shell.previousVersionEntry?.file || null,
      previousVersionLabel: shell.previousVersionEntry?.versionLabel || null,
      nextVersionFile: shell.nextVersionEntry?.file || null,
      nextVersionLabel: shell.nextVersionEntry?.versionLabel || null,
      toolbarActionsEl: shell.actionsSlot,
      initialDiffMode: Boolean(options.diff),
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
          close()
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
      p.textContent = err?.message || '请稍后重试，或直接下载原件查看。'
      const dl = document.createElement('a')
      dl.className = 'btn btn-primary btn-touch'
      dl.href = ctx.getDownloadUrl(target.id)
      dl.target = '_blank'
      dl.rel = 'noopener'
      dl.textContent = '下载原件'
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
      activeViewerHandle.setAnnotations(getAnnotationsForFile(activeFile))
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
      activeViewerHandle.setAnnotations(getAnnotationsForFile(activeFile))
    }
  }

  function setProjectContext({
    project: nextProject,
    files: nextFiles = [],
    events: nextEvents = [],
    sharedSpaces: nextSharedSpaces,
    annotations: nextAnnotations,
    annotationPresets: nextPresets,
  }) {
    const prevProjectId = project?.id || null
    const nextProjectId = nextProject?.id || null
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

    if (isOpen && activeFile) {
      const stillExists = findKnownFileById(activeFile.id)
      if (!stillExists) {
        close()
      } else if (activeViewerHandle?.setAnnotations && Array.isArray(nextAnnotations)) {
        activeViewerHandle.setAnnotations(getAnnotationsForFile(stillExists))
      }
    }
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
    return catalog.visibleFiles.filter(isCanvasPreviewableFile)
  }

  function getDefaultOpenFile() {
    const previewable = getPreviewableFiles()
    if (previewable.length === 0) return null
    const deliverable = catalog.groups.find(
      (g) => g.spaceScope === 'project' && g.area === 'deliverables' && isCanvasPreviewableFile(g.latest.file),
    )
    if (deliverable) return deliverable.latest.file
    return catalog.groups.find((g) => isCanvasPreviewableFile(g.latest.file))?.latest?.file || previewable[0]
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
    if (activeBodyHost && activeBodyHost.parentNode === paneEl) {
      paneEl.insertBefore(banner, activeBodyHost)
    } else {
      paneEl.appendChild(banner)
    }
  }

  return {
    setProjectContext,
    setSharedSpaces,
    setAnnotations,
    upsertAnnotation,
    setCanvasActivity,
    notifyFileUpdated,
    invalidateBufferCache,
    openFile,
    openAndFocus,
    close,
    isOpen: () => isOpen,
    getActiveFile: () => activeFile,
    getActiveViewerHandle: () => activeViewerHandle,
    getPreviewableFiles,
    getDefaultOpenFile,
  }
}
