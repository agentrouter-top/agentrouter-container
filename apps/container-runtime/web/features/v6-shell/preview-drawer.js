// On-Demand Right Slide-Over Document & Diff Drawer (`v6-shell/preview-drawer.js`).

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { computeLatestDeliverableState } from '../v5-shell/latest-bundle-helper.js'
import { listVisibleV6Files } from './icons.js'
import { renderDrawerComparePaneInto } from './preview-drawer-compare.js'
import { renderDrawerArchivePaneInto, renderDrawerHeadInto, renderDrawerToolsInto } from './preview-drawer-ui.js'

export const V6_DRAWER_PIN_STORAGE_KEY = 'ar_v6_drawer_pinned_v1'

const store = (w) => { try { return w?.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null) } catch { return null } }

export function createV6PreviewDrawerController({ hostEl = null, doc = null, win = null, getCanvas = null, fetchFileDiff, onPicker = null, onChange = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let open = false
  let pinned = store(getWin())?.getItem?.(V6_DRAWER_PIN_STORAGE_KEY) === '1'
  let presentation = 'drawer' // 'light-modal' | 'full' | 'drawer'
  let tab = 'current'
  let mode = 'read'
  let scrim = null
  let drawer = null
  let head = null
  let tools = null
  let body = null
  let archPane = null
  let comparePane = null
  let curFile = null

  function ensureStructure() {
    const d = getDoc()
    if (!d || !hostEl) return false
    if (drawer?.parentNode === hostEl) return true
    scrim = h('div', { id: 'v6-drawer-scrim', class: 'v6-drawer-scrim hidden', on: { click: () => { if (!(pinned && presentation === 'drawer')) closePreviewDrawer() } } }, [], d)
    head = h('div', { class: 'v6-drawer-head' }, [], d)
    tools = h('div', { class: 'v6-drawer-tools' }, [], d)
    archPane = h('div', { id: 'v6-drawer-archive-pane', class: 'v6-drawer-archive-pane hidden' }, [], d)
    comparePane = h('div', { id: 'v6-drawer-compare-pane', class: 'v6-drawer-compare-pane hidden' }, [], d)
    body = h('div', { id: 'v6-drawer-body', class: 'v6-drawer-body' }, [archPane, comparePane], d)
    drawer = h('aside', { id: 'v6-doc-drawer', class: 'v6-doc-drawer hidden', role: 'complementary' }, [head, tools, body], d)
    hostEl.append(scrim, drawer)
    return true
  }

  function pickFile(ref = null) {
    if (ref && typeof ref === 'object') return ref
    const files = getPreviewFiles() || state.activeFiles || []
    if (typeof ref === 'string' && ref) {
      const hit = files.find((f) => f && (f.id === ref || f.filename === ref || f.path === ref))
      if (hit) return hit
    }
    const byId = (id) => (id ? files.find((f) => f?.id === id) : null)
    return byId(curFile?.id) || byId(state.activePreviewFile?.id) || state.activePreviewFile ||
      computeLatestDeliverableState(files, state.previewArtifacts).latestFiles[0] || listVisibleV6Files(files)[0] || null
  }

  function loadCanvas({ file = null, space = 'repo', projectId = null, section = null, page = null, highlight = null } = {}) {
    const canvas = getCanvas?.()
    const pid = projectId || getPreviewProjectId() || state.activeProjectId || null
    const target = pickFile(file)
    if (mode === 'compare' && presentation !== 'light-modal') {
      void renderDrawerComparePaneInto(comparePane, getDoc(), {
        projectId: pid, file: target, fetchFileDiff, canvas,
        onCloseToRead: () => { mode = 'read'; sync(); onChange?.() },
      })
      if (!target?.id && pid) void canvas?.openVersions?.(pid)
      return
    }
    if (!canvas) return
    if (tab === 'history' && !file) { if (pid) void canvas.openVersions?.(pid); return }
    if (target?.id) {
      curFile = target
      state.activePreviewFile = { ...target, space: space || target.space || 'repo' }
      if (canvas.openFile) { void canvas.openFile(target, { space: space || target.space || 'repo', projectId: pid, page, section, highlight }); return }
    }
    if (pid) void canvas.openRigidA4Doc?.(target || null, { projectId: pid, page, section, highlight })
  }

  function sync() {
    const d = getDoc()
    if (!d || !ensureStructure()) return
    const isLightModal = presentation === 'light-modal'
    const isFullEditor = presentation === 'full'
    hostEl.classList?.toggle?.('is-drawer-open', open)
    hostEl.classList?.toggle?.('is-drawer-pinned', open && pinned && !isLightModal && !isFullEditor)
    hostEl.classList?.toggle?.('is-drawer-light-modal', open && isLightModal)
    hostEl.classList?.toggle?.('is-drawer-full-editor', open && isFullEditor)
    drawer.classList?.toggle?.('hidden', !open)
    drawer.classList?.toggle?.('is-light-modal', open && isLightModal)
    drawer.classList?.toggle?.('is-full-editor', open && isFullEditor)
    scrim.classList?.toggle?.('hidden', !open || (pinned && !isLightModal && !isFullEditor))
    if (!open) return

    const files = listVisibleV6Files(getPreviewFiles() || state.activeFiles)
    const arch = files.filter((f) => computeLatestDeliverableState(files, state.previewArtifacts).supersededFileIds.has(f.id))
    const activeDoc = pickFile()
    renderDrawerHeadInto(head, d, {
      activeTab: tab, archivedCount: arch.length, pinned, presentation,
      onSelectTab: (t) => {
        tab = t
        if (t === 'history') mode = 'read'
        sync()
        if (t === 'current' || !arch.length) loadCanvas()
        onChange?.()
      },
      onTogglePin: () => togglePin(),
      onExpandFull: () => { presentation = 'full'; sync(); onChange?.() },
      onClose: closePreviewDrawer,
    })
    renderDrawerToolsInto(tools, d, {
      docLabel: activeDoc?.filename || (getPreviewProject() || state.activeProject)?.title || '选择文档',
      viewMode: mode, onOpenFilePicker: onPicker,
      onSelectMode: (m) => {
        mode = m
        tab = 'current'
        if (m === 'compare' && presentation === 'light-modal') presentation = 'full'
        sync()
        loadCanvas()
        onChange?.()
      },
    })

    const showCompare = mode === 'compare' && !isLightModal
    const showArch = !showCompare && tab === 'history' && arch.length > 0
    comparePane.classList?.toggle?.('hidden', !showCompare)
    archPane.classList?.toggle?.('hidden', !showArch)
    const vp = d.getElementById?.('v5-shell-main-viewport')
    if (vp?.parentNode === body) vp.classList?.toggle?.('hidden', showArch || showCompare)
    if (showArch) {
      renderDrawerArchivePaneInto(archPane, d, {
        archivedFiles: arch,
        onSelectArchivedFile: (f) => { tab = 'current'; mode = 'read'; curFile = f; sync(); loadCanvas({ file: f }) },
      })
    }
  }

  function openPreviewDrawer(o = {}) {
    ensureStructure()
    open = true
    if (typeof o.pin === 'boolean') { pinned = o.pin; store(getWin())?.setItem?.(V6_DRAWER_PIN_STORAGE_KEY, pinned ? '1' : '0') }
    const src = String(o.source || '').trim()
    if (o.presentation === 'light-modal' || o.presentation === 'full' || o.presentation === 'drawer') {
      presentation = o.presentation
    } else if ((src === 'artifact-card' || src === 'trust-receipt' || src === 'chat') && !pinned) {
      presentation = 'light-modal'
    } else if (src === 'space') {
      presentation = 'full'
    } else {
      presentation = 'drawer'
    }
    if (o.tab === 'history' || o.mode === 'history') tab = 'history'
    else if (o.tab === 'current' || o.fileId || o.file || o.mode === 'compare' || o.mode === 'diff') tab = 'current'
    if (presentation === 'light-modal' || tab === 'history') mode = 'read'
    else if (o.mode === 'compare' || o.mode === 'diff') mode = 'compare'
    else if (o.mode === 'read') mode = 'read'
    const resolved = pickFile(o.file || o.fileId || o.filename || o.basename || o.path || null)
    if (resolved) curFile = resolved
    sync()
    if (!o.skipCanvasLoad) loadCanvas({ ...o, file: resolved })
    onChange?.()
    return true
  }

  function closePreviewDrawer() {
    if (!open) return false
    open = false
    sync()
    onChange?.()
    return true
  }

  function togglePin(force = undefined) {
    pinned = force !== undefined ? Boolean(force) : !pinned
    if (pinned && (presentation === 'light-modal' || presentation === 'full')) presentation = 'drawer'
    store(getWin())?.setItem?.(V6_DRAWER_PIN_STORAGE_KEY, pinned ? '1' : '0')
    sync()
    onChange?.()
    return pinned
  }

  return {
    ensureStructure, openPreviewDrawer, closePreviewDrawer, togglePin, sync,
    getBodyEl: () => (ensureStructure(), body),
    isOpen: () => open, isPinned: () => pinned && presentation === 'drawer',
    getPresentation: () => presentation,
    setPresentation: (p) => { if (['light-modal', 'full', 'drawer'].includes(p)) { presentation = p; sync(); onChange?.() } },
    getState: () => ({ open, pinned, presentation, activeTab: tab, viewMode: mode, file: curFile }),
    destroy: () => { open = false; scrim?.remove?.(); drawer?.remove?.(); scrim = drawer = head = tools = body = archPane = comparePane = null },
  }
}
