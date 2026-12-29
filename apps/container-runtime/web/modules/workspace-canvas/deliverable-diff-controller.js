// Studio Canvas Ribbon 1-Click Deliverable Version Diff Controller.
// Mounts `#v5-btn-deliverable-diff-entry` inside `#v5-shell-subbar-host .v5-canvas-ribbon-right`
// and coordinates `xuzhang:open-file-diff` across V5 Canvas, File Versions Modal, and Classic Canvas.
import { getFileVersionDiff, rollbackFileVersion } from '../api-tree-crud.js'
import { state } from '../state.js'
import { createDeliverableDiffDrawer } from './deliverable-diff-drawer.js'
import { resolveActiveDeliverableForDiff } from './deliverable-diff-engine.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

function makeDiffIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const p = doc.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', 'M6 4.5v11M3.5 7L6 4.5 8.5 7M14 15.5v-11M11.5 13L14 15.5 16.5 13')
  svg.appendChild(p)
  return svg
}

function dispatchWindowEvent(win, type, detail) {
  if (!win || typeof win.dispatchEvent !== 'function') return
  try {
    if (typeof CustomEvent === 'function') {
      win.dispatchEvent(new CustomEvent(type, { detail }))
    } else {
      win.dispatchEvent({ type, detail })
    }
  } catch {
    // ignore dispatch failures in constrained DOM tests
  }
}

export function createDeliverableDiffController({
  doc: docOverride = null,
  win: winOverride = null,
  stateRef = state,
  fetchDiff = getFileVersionDiff,
  rollbackVersion = rollbackFileVersion,
  onShowToast = null,
  exposeGlobal = true,
} = {}) {
  const getDoc = () => docOverride || (typeof document !== 'undefined' ? document : null)
  const getWin = () => winOverride || (typeof window !== 'undefined' ? window : null)

  let mounted = false
  let destroyed = false
  let triggerBtnEl = null
  let activeFileOverride = null
  let ribbonObserver = null
  let observedSubbarHost = null

  const drawer = createDeliverableDiffDrawer({
    doc: docOverride,
    win: winOverride,
    fetchDiff,
    rollbackVersion,
    onShowToast,
    onCloseChange: () => renderTrigger(),
    onRolledBack: (payload) => {
      dispatchWindowEvent(getWin(), 'xuzhang:v5-file-replaced', { ...payload, operation: 'rolled_back' })
    },
  })

  function resolveCurrentTarget() {
    return resolveActiveDeliverableForDiff({ state: stateRef, activeFile: activeFileOverride })
  }

  function findRibbonRight() {
    const d = getDoc()
    if (!d) return null
    const host = d.getElementById?.('v5-shell-subbar-host') || d
    return host.querySelector?.('.v5-canvas-ribbon-right') || null
  }

  function ribbonRightHasBtn() {
    const r = findRibbonRight()
    return Boolean(r && triggerBtnEl && triggerBtnEl.parentNode === r)
  }

  function ensureRibbonObserver() {
    if (destroyed || !mounted || typeof MutationObserver !== 'function') return
    const subbarHost = getDoc()?.getElementById?.('v5-shell-subbar-host') || null
    if (!subbarHost) {
      if (ribbonObserver) { ribbonObserver.disconnect(); ribbonObserver = null; observedSubbarHost = null }
      return
    }
    if (observedSubbarHost === subbarHost && ribbonObserver) return
    ribbonObserver?.disconnect?.()
    observedSubbarHost = subbarHost
    ribbonObserver = new MutationObserver(() => {
      if (!destroyed && !ribbonRightHasBtn()) renderTrigger()
    })
    ribbonObserver.observe(subbarHost, { childList: true, subtree: true })
  }

  function renderTrigger() {
    if (destroyed) return null
    ensureRibbonObserver()
    const d = getDoc()
    const ribbonRight = findRibbonRight()
    const target = resolveCurrentTarget()

    if (!d || !ribbonRight || !target) {
      if (triggerBtnEl) {
        triggerBtnEl.remove?.()
        triggerBtnEl = null
      }
      return null
    }

    const openNow = drawer.isOpen()
    const shortLabel = target.hasHistory ? `对比上一版 · ${target.versionLabel}` : '版本对比'
    const titleText = target.hasHistory
      ? `一键对比《${target.file.filename}》当前版 (${target.versionLabel}) 与上一版的文字与数值改动`
      : `查看《${target.file.filename}》版本对比状态（当前首发版）`
    const cls = `v5-dd-entry-pill${target.hasHistory ? ' has-history' : ''}${openNow ? ' is-open' : ''}`

    const existing = ribbonRight.querySelector?.('#v5-btn-deliverable-diff-entry') || null
    if (existing && existing === triggerBtnEl) {
      existing.className = cls
      existing.setAttribute('aria-expanded', String(openNow))
      existing.title = titleText
      existing.dataset.fileId = target.file.id
      existing.dataset.hasHistory = target.hasHistory ? '1' : '0'
      const lblEl = existing.querySelector?.('.v5-dd-entry-label')
      if (lblEl) lblEl.textContent = shortLabel
      return existing
    }

    if (existing) existing.remove?.()
    const btn = d.createElement('button')
    btn.id = 'v5-btn-deliverable-diff-entry'
    btn.type = 'button'
    btn.className = cls
    btn.setAttribute('aria-expanded', String(openNow))
    btn.setAttribute('aria-haspopup', 'dialog')
    btn.title = titleText
    btn.dataset.testid = 'btn-deliverable-diff-entry'
    btn.dataset.fileId = target.file.id
    btn.dataset.hasHistory = target.hasHistory ? '1' : '0'

    const lbl = d.createElement('span')
    lbl.className = 'v5-dd-entry-label'
    lbl.textContent = shortLabel
    btn.append(makeDiffIcon(d), lbl)

    btn.addEventListener('click', (e) => {
      e.stopPropagation?.()
      const latest = resolveCurrentTarget()
      if (!latest) {
        onShowToast?.('当前工程暂无可对比的交付文档', 'info', 2400)
        return
      }
      void drawer.open({ projectId: latest.projectId, file: latest.file })
    })

    triggerBtnEl = btn
    const anchor =
      ribbonRight.querySelector?.('#v5-btn-doc-governance-entry') ||
      ribbonRight.querySelector?.('#v5-btn-artifacts-entry') ||
      ribbonRight.querySelector?.('#v5-subbar-ver-chip') ||
      null
    if (anchor && anchor.parentNode === ribbonRight) {
      ribbonRight.insertBefore(btn, anchor)
    } else {
      ribbonRight.insertBefore(btn, ribbonRight.firstChild || null)
    }
    return btn
  }

  function openForFile(fileOrRef, { projectId = null, fromVersionId = null, toVersionId = null } = {}) {
    if (destroyed) return Promise.resolve(false)
    const pool = [
      ...(Array.isArray(stateRef.previewFiles) ? stateRef.previewFiles : []),
      ...(Array.isArray(stateRef.activeFiles) ? stateRef.activeFiles : []),
    ]
    let fileObj = null
    if (fileOrRef && typeof fileOrRef === 'object' && fileOrRef.id) {
      fileObj = pool.find((f) => f && f.id === fileOrRef.id) || fileOrRef
    } else if (typeof fileOrRef === 'string') {
      fileObj = pool.find((f) => f && f.id === fileOrRef) || { id: fileOrRef, filename: fileOrRef }
    } else {
      const cur = resolveCurrentTarget()
      if (cur) return drawer.open({ projectId: projectId || cur.projectId, file: cur.file, fromVersionId, toVersionId })
    }
    const pid =
      projectId ||
      stateRef.previewProject?.id ||
      stateRef.activeProject?.id ||
      stateRef.previewProjectId ||
      stateRef.activeProjectId ||
      ''
    if (!pid || !fileObj?.id) {
      onShowToast?.('未找到可对比的目标交付文档', 'info', 2400)
      return Promise.resolve(false)
    }
    return drawer.open({ projectId: pid, file: fileObj, fromVersionId, toVersionId })
  }

  function handleWindowEvent(evt) {
    if (destroyed) return
    const type = evt?.type
    const detail = evt?.detail || {}
    if (type === 'xuzhang:open-file-diff') {
      void openForFile(detail.file || detail.fileId || null, {
        projectId: detail.projectId || null,
        fromVersionId: detail.fromVersionId || null,
        toVersionId: detail.toVersionId || null,
      })
      return
    }
    if (type === 'xuzhang:canvas-tab-change') {
      activeFileOverride = detail.file || null
      renderTrigger()
      return
    }
    if (type === 'xuzhang:v5-file-replaced') {
      if (detail.file && activeFileOverride?.id === detail.file.id) activeFileOverride = detail.file
      renderTrigger()
      return
    }
    if (type === 'xuzhang:preview-space-change' || type === 'xuzhang:v5-state-sync' || type === 'xuzhang:version-restored') {
      if (type === 'xuzhang:preview-space-change') activeFileOverride = null
      renderTrigger()
    }
  }

  const EVENTS = [
    'xuzhang:open-file-diff',
    'xuzhang:canvas-tab-change',
    'xuzhang:preview-space-change',
    'xuzhang:v5-state-sync',
    'xuzhang:v5-file-replaced',
    'xuzhang:version-restored',
  ]

  function mount() {
    if (mounted || destroyed) return api
    mounted = true
    const w = getWin()
    for (const evt of EVENTS) w?.addEventListener?.(evt, handleWindowEvent)
    ensureRibbonObserver()
    renderTrigger()
    return api
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    ribbonObserver?.disconnect?.()
    ribbonObserver = null
    observedSubbarHost = null
    const w = getWin()
    for (const evt of EVENTS) w?.removeEventListener?.(evt, handleWindowEvent)
    drawer.destroy()
    if (triggerBtnEl) {
      triggerBtnEl.remove?.()
      triggerBtnEl = null
    }
  }

  const api = { mount, destroy, sync: () => renderTrigger(), openForFile, close: () => drawer.close(), isOpen: () => drawer.isOpen(), drawer }
  const w = getWin()
  if (w && exposeGlobal) w.__v5DeliverableDiff = api
  return api
}
