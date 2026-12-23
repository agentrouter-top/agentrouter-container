// Universal Domain-Agnostic Dual-Pane Workspace & Artifact Canvas Base.
// Left pane: Conversation Workroom + Composer.
// Right pane: Pluggable Artifact Canvas slot (`registerCanvasViewer`).
// Supports desktop split-screen with draggable hairline resize handle, mobile full-height sheet,
// file switcher pills, version switcher, and Quote-to-Chat bridge.

import { buildFileDownloadUrl, buildFileExportUrl, fetchFileArrayBuffer, fetchFileText } from './api.js'
import { formatBytes } from './state.js'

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

function buildFileCatalog(files, events) {
  const bundleMap = buildBundleMetadataMap(events)
  const areaRank = { deliverables: 0, inputs: 1, working: 2 }

  // Exclude voice recordings from canvas document switcher unless explicitly opened
  const visibleFiles = (files || []).filter((f) => {
    const mime = String(f?.mimeType || '').toLowerCase()
    return !mime.startsWith('audio/')
  })

  const enriched = visibleFiles.map((file) => {
    const bundleInfo = bundleMap.get(file.id) || null
    const ext = getFileExtension(file.filename)
    const stem = stripVersionFromBasename(file.filename)
    const rawVersion =
      file.version || bundleInfo?.cardVersion || extractVersionFromFilename(file.filename) || null
    const groupKey = `${file.area || 'files'}:${stem.toLowerCase()}:${ext}`
    return {
      file,
      ext,
      stem,
      groupKey,
      versionLabel: rawVersion,
      role: bundleInfo?.role || null,
      bundleSeq: bundleInfo?.bundleSeq || 0,
      areaRank: areaRank[file.area] ?? 3,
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
      if (!e.versionLabel && entries.length > 1) {
        e.versionLabel = `v${idx + 1}.0`
      }
    })
    const latest = entries[entries.length - 1]
    const group = {
      groupKey,
      label: latest.stem + latest.ext,
      shortLabel: latest.stem,
      area: latest.file.area,
      areaRank: latest.areaRank,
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
    return String(b.latest.file.createdAt || '').localeCompare(String(a.latest.file.createdAt || ''))
  })

  return { groups, fileIdToGroup, bundleMap, visibleFiles }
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
} = {}) {
  let project = null
  let files = []
  let events = []
  let catalog = { groups: [], fileIdToGroup: new Map(), bundleMap: new Map(), visibleFiles: [] }

  let isOpen = false
  let activeFile = null
  let activeMountCleanup = null
  let openToken = 0
  let chatWidthPct = loadSavedChatPct()

  // Cache fetched buffers per fileId+sha256 to make switching tabs/versions instant
  const bufferCache = new Map()

  function applyChatWidth(pct) {
    chatWidthPct = Math.max(MIN_CHAT_PCT, Math.min(MAX_CHAT_PCT, pct))
    if (splitEl) {
      splitEl.style.setProperty('--workspace-chat-width', `${chatWidthPct}%`)
    }
    // Mirror onto #app so fixed overlays (e.g. .studio-toast) can stay anchored inside the chat pane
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
    isOpen = false
    activeFile = null
    if (paneEl) paneEl.replaceChildren()
    syncOpenClasses()
  }

  function resolveFileByIdOrObj(fileOrId) {
    if (!fileOrId) return null
    if (typeof fileOrId === 'string') {
      return files.find((f) => f.id === fileOrId) || null
    }
    if (fileOrId.id) {
      return files.find((f) => f.id === fileOrId.id) || fileOrId
    }
    if (fileOrId.fileId) {
      return (
        files.find((f) => f.id === fileOrId.fileId) || {
          id: fileOrId.fileId,
          filename: fileOrId.filename || 'document',
          mimeType: fileOrId.mimeType || '',
          bytes: fileOrId.bytes || 0,
          area: fileOrId.area || 'deliverables',
          version: fileOrId.version || null,
          sha256: fileOrId.sha256 || '',
        }
      )
    }
    return null
  }

  async function cachedFetchBuffer(fileId) {
    if (!project) throw new Error('No active project')
    const meta = files.find((f) => f.id === fileId)
    const cacheKey = `${project.id}:${fileId}:${meta?.sha256 || ''}`
    if (bufferCache.has(cacheKey)) {
      return bufferCache.get(cacheKey).slice(0)
    }
    const buf = await fetchFileArrayBuffer(project.id, fileId)
    bufferCache.set(cacheKey, buf)
    return buf.slice(0)
  }

  async function cachedFetchText(fileId) {
    if (!project) throw new Error('No active project')
    const buf = await cachedFetchBuffer(fileId)
    return new TextDecoder('utf-8').decode(buf)
  }

  function renderPaneShell(targetFile) {
    if (!paneEl) return null
    paneEl.replaceChildren()

    const group = catalog.fileIdToGroup.get(targetFile.id) || null
    const versions = group ? group.versions : []
    const currentVersionIdx = versions.findIndex((v) => v.file.id === targetFile.id)
    const currentVersionLabel =
      versions[currentVersionIdx]?.versionLabel ||
      targetFile.version ||
      extractVersionFromFilename(targetFile.filename) ||
      null

    // Previous version (for diff toggle)
    let previousVersionEntry = null
    let nextVersionEntry = null
    if (versions.length > 1 && currentVersionIdx >= 0) {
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
    tabsStrip.setAttribute('aria-label', '项目空间文件切换')

    const tabGroups = catalog.groups.length > 0
      ? catalog.groups
      : [
          {
            groupKey: targetFile.id,
            label: targetFile.filename,
            shortLabel: stripVersionFromBasename(targetFile.filename),
            area: targetFile.area || 'deliverables',
            latest: { file: targetFile },
            versions: [{ file: targetFile, versionLabel: currentVersionLabel }],
          },
        ]

    for (const g of tabGroups) {
      const isSelected = g.versions.some((v) => v.file.id === targetFile.id)
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = `canvas-file-tab${isSelected ? ' is-active' : ''}${g.area === 'deliverables' ? ' is-deliverable' : ''}`
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', String(isSelected))
      tab.title = g.latest.file.filename
      tab.dataset.fileId = isSelected ? targetFile.id : g.latest.file.id

      const dot = document.createElement('span')
      dot.className = 'canvas-tab-dot'
      dot.setAttribute('aria-hidden', 'true')

      const lbl = document.createElement('span')
      lbl.className = 'canvas-tab-label'
      lbl.textContent = g.latest.file.filename

      tab.append(dot, lbl)

      if (g.versions.length > 1) {
        const badge = document.createElement('span')
        badge.className = 'canvas-tab-ver-count'
        badge.textContent = isSelected && currentVersionLabel ? currentVersionLabel : `${g.versions.length}版`
        tab.appendChild(badge)
      }

      tab.addEventListener('click', () => {
        if (!isSelected) {
          void openFile(g.latest.file.id)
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

    // Row 2: Active document meta + version switcher + contextual viewer actions
    const toolsRow = document.createElement('div')
    toolsRow.className = 'canvas-tools-row'

    const metaSide = document.createElement('div')
    metaSide.className = 'canvas-doc-meta'

    const areaTag = document.createElement('span')
    areaTag.className = `canvas-area-tag area-${targetFile.area || 'deliverables'}`
    areaTag.textContent =
      targetFile.area === 'deliverables'
        ? '交付成稿'
        : targetFile.area === 'working'
          ? '过程稿'
          : '项目材料'
    metaSide.appendChild(areaTag)

    if (versions.length > 1) {
      const verSwitcher = document.createElement('div')
      verSwitcher.className = 'canvas-version-switcher'
      verSwitcher.setAttribute('role', 'group')
      verSwitcher.setAttribute('aria-label', '切换文档版本')

      for (const vEntry of versions) {
        const vBtn = document.createElement('button')
        vBtn.type = 'button'
        const activeVer = vEntry.file.id === targetFile.id
        vBtn.className = `canvas-ver-pill${activeVer ? ' is-active' : ''}`
        vBtn.textContent = vEntry.versionLabel || 'v1.0'
        vBtn.dataset.versionFileId = vEntry.file.id
        vBtn.addEventListener('click', () => {
          if (!activeVer) void openFile(vEntry.file.id)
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

    const actionsSlot = document.createElement('div')
    actionsSlot.className = 'canvas-viewer-actions'
    actionsSlot.id = 'canvas-viewer-actions'

    toolsRow.append(metaSide, actionsSlot)
    header.appendChild(toolsRow)

    const bodyHost = document.createElement('div')
    bodyHost.className = 'canvas-body-host'
    bodyHost.id = 'canvas-body-host'

    paneEl.append(header, bodyHost)
    revealActiveFileTab(tabsStrip)

    return {
      bodyHost,
      actionsSlot,
      versions,
      currentVersionLabel,
      previousVersionEntry,
      nextVersionEntry,
    }
  }

  // Keep the active file tab visible (critical on 390px mobile where tabs overflow).
  // Equivalent to scrollIntoView({ inline: 'nearest', block: 'nearest' }) but scoped to the
  // tab strip only, so it never nudges overflow-hidden ancestors during the pane slide-in.
  function revealActiveFileTab(tabsStrip) {
    if (!tabsStrip) return
    const run = () => {
      const activeTab = tabsStrip.querySelector('.canvas-file-tab.is-active')
      if (!activeTab || !activeTab.isConnected) return
      if (tabsStrip.scrollWidth <= tabsStrip.clientWidth + 1) return
      const stripRect = tabsStrip.getBoundingClientRect()
      const tabRect = activeTab.getBoundingClientRect()
      const inset = 12
      if (tabRect.left < stripRect.left + inset) {
        tabsStrip.scrollLeft += tabRect.left - stripRect.left - inset
      } else if (tabRect.right > stripRect.right - inset) {
        tabsStrip.scrollLeft += tabRect.right - stripRect.right + inset
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(run)
    } else {
      run()
    }
  }

  async function openFile(fileOrId, options = {}) {
    if (!project) return false
    const target = resolveFileByIdOrObj(fileOrId)
    if (!target) {
      onShowToast?.('未找到可预览的文件', 'warn')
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

    const ctx = {
      project,
      file: target,
      files,
      events,
      versions: shell.versions,
      currentVersionLabel: shell.currentVersionLabel,
      previousVersionFile: shell.previousVersionEntry?.file || null,
      previousVersionLabel: shell.previousVersionEntry?.versionLabel || null,
      nextVersionFile: shell.nextVersionEntry?.file || null,
      nextVersionLabel: shell.nextVersionEntry?.versionLabel || null,
      toolbarActionsEl: shell.actionsSlot,
      initialDiffMode: Boolean(options.diff),
      fetchFileBuffer: cachedFetchBuffer,
      fetchFileText: cachedFetchText,
      getDownloadUrl: (fileId = target.id) => buildFileDownloadUrl(project.id, fileId),
      getDocxExportUrl: (fileId = target.id) => buildFileExportUrl(project.id, fileId, 'docx'),
      openFile: (nextId, nextOpts) => openFile(nextId, nextOpts),
      showToast: (msg, tone) => onShowToast?.(msg, tone),
      quoteToChat: ({ fileId, filename, sectionTitle, selectedText }) => {
        onQuoteToChat?.({
          fileId: fileId || target.id,
          filename: filename || target.filename,
          sectionTitle: sectionTitle || '',
          selectedText: String(selectedText || '').trim(),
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

      if (mountResult && typeof mountResult.destroy === 'function') {
        activeMountCleanup = mountResult.destroy
      } else if (typeof mountResult === 'function') {
        activeMountCleanup = mountResult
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

  function setProjectContext({ project: nextProject, files: nextFiles = [], events: nextEvents = [] }) {
    const prevProjectId = project?.id || null
    const nextProjectId = nextProject?.id || null
    project = nextProject || null
    files = Array.isArray(nextFiles) ? nextFiles : []
    events = Array.isArray(nextEvents) ? nextEvents : []
    catalog = buildFileCatalog(files, events)

    if (prevProjectId !== nextProjectId) {
      bufferCache.clear()
      if (isOpen) {
        close()
      }
      return
    }

    if (isOpen && activeFile) {
      const stillExists = files.find((f) => f.id === activeFile.id)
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
      (g) => g.area === 'deliverables' && isCanvasPreviewableFile(g.latest.file),
    )
    if (deliverable) return deliverable.latest.file
    return catalog.groups[0]?.latest?.file || previewable[0]
  }

  return {
    setProjectContext,
    openFile,
    close,
    isOpen: () => isOpen,
    getActiveFile: () => activeFile,
    getPreviewableFiles,
    getDefaultOpenFile,
  }
}
