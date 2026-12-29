// On-Demand Right Slide-Over Document & Diff Drawer (`v6-shell/preview-drawer.js`).

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { computeLatestDeliverableState } from '../v5-shell/latest-bundle-helper.js'
import { listVisibleV6Files } from './icons.js'
import { renderDrawerArchivePaneInto, renderDrawerHeadInto, renderDrawerToolsInto } from './preview-drawer-ui.js'

export const V6_DRAWER_PIN_STORAGE_KEY = 'ar_v6_drawer_pinned_v1'

const store = (w) => { try { return w?.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null) } catch { return null } }

export function createV6PreviewDrawerController({ hostEl = null, doc = null, win = null, getCanvas = null, getWsCanvas = null, onPicker = null, onChange = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let open = false
  let pinned = store(getWin())?.getItem?.(V6_DRAWER_PIN_STORAGE_KEY) === '1'
  let tab = 'current'
  let mode = 'read'
  let scrim = null
  let drawer = null
  let head = null
  let tools = null
  let body = null
  let archPane = null
  let curFile = null

  function ensureStructure() {
    const d = getDoc()
    if (!d || !hostEl) return false
    if (drawer?.parentNode === hostEl) return true
    scrim = h('div', { id: 'v6-drawer-scrim', class: 'v6-drawer-scrim hidden', on: { click: () => { if (!pinned) closePreviewDrawer() } } }, [], d)
    head = h('div', { class: 'v6-drawer-head' }, [], d)
    tools = h('div', { class: 'v6-drawer-tools' }, [], d)
    archPane = h('div', { id: 'v6-drawer-archive-pane', class: 'v6-drawer-archive-pane hidden' }, [], d)
    body = h('div', { id: 'v6-drawer-body', class: 'v6-drawer-body' }, [archPane], d)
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
    if (!canvas) return
    if (tab === 'history' && !file) { if (pid) void canvas.openVersions?.(pid); return }
    const target = pickFile(file)
    if (mode === 'compare') {
      if (target) void getWsCanvas?.()?.openDeliverableDiff?.(target, { projectId: pid })
      if (pid && canvas.openVersions) { void canvas.openVersions(pid); return }
    }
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
    hostEl.classList?.toggle?.('is-drawer-open', open)
    hostEl.classList?.toggle?.('is-drawer-pinned', open && pinned)
    drawer.classList?.toggle?.('hidden', !open)
    scrim.classList?.toggle?.('hidden', !open || pinned)
    if (!open) return

    const files = listVisibleV6Files(getPreviewFiles() || state.activeFiles)
    const arch = files.filter((f) => computeLatestDeliverableState(files, state.previewArtifacts).supersededFileIds.has(f.id))
    const activeDoc = pickFile()
    renderDrawerHeadInto(head, d, {
      activeTab: tab, archivedCount: arch.length, pinned,
      onSelectTab: (t) => { tab = t; sync(); if (t === 'current' || !arch.length) loadCanvas(); onChange?.() },
      onTogglePin: () => togglePin(), onClose: closePreviewDrawer,
    })
    renderDrawerToolsInto(tools, d, {
      docLabel: activeDoc?.filename || (getPreviewProject() || state.activeProject)?.title || '选择文档',
      viewMode: mode, onOpenFilePicker: onPicker,
      onSelectMode: (m) => { mode = m; tab = 'current'; sync(); loadCanvas(); onChange?.() },
    })

    const showArch = tab === 'history' && arch.length > 0
    archPane.classList?.toggle?.('hidden', !showArch)
    const vp = d.getElementById?.('v5-shell-main-viewport')
    if (vp?.parentNode === body) vp.classList?.toggle?.('hidden', showArch)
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
    if (o.tab === 'history' || o.mode === 'history') tab = 'history'
    else if (o.tab === 'current' || o.fileId || o.file) tab = 'current'
    if (o.mode === 'compare' || o.mode === 'diff') mode = 'compare'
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
    store(getWin())?.setItem?.(V6_DRAWER_PIN_STORAGE_KEY, pinned ? '1' : '0')
    sync()
    onChange?.()
    return pinned
  }

  return {
    ensureStructure, openPreviewDrawer, closePreviewDrawer, togglePin, sync,
    getBodyEl: () => (ensureStructure(), body),
    isOpen: () => open, isPinned: () => pinned,
    getState: () => ({ open, pinned, activeTab: tab, viewMode: mode, file: curFile }),
    destroy: () => { open = false; scrim?.remove?.(); drawer?.remove?.(); scrim = drawer = head = tools = body = archPane = null },
  }
}
