// Calm Left-Rail Footer Space Hygiene Trigger & Drawer Orchestrator (`v5-shell`).
// Shows `#v5-rail-hygiene-trigger` right above `#v5-rail-trash-trigger` ONLY when the active
// engineering project has >= 1 duplicate copy or superseded historical version cluster (0 noise when tidy!).
import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { listProjectFiles } from '../../modules/api.js'
import { createTreeActionSvg, h, resolveDoc, resolveWin } from './dom-utils.js'
import { archiveHygieneFiles, getProjectSpaceHygiene, trashHygieneFiles } from './space-hygiene-api.js'
import { createSpaceHygieneModalController } from './space-hygiene-modal.js'

function computeFilesSig(projectId, files) {
  const list = Array.isArray(files) ? files : []
  let latest = ''
  for (const f of list) {
    const ts = String(f?.updatedAt || f?.createdAt || '')
    if (ts > latest) latest = ts
  }
  return `${projectId}|${list.length}|${latest}`
}

function dispatchWindowEvent(win, type, detail) {
  if (!win || typeof win.dispatchEvent !== 'function') return
  try {
    win.dispatchEvent(typeof CustomEvent === 'function' ? new CustomEvent(type, { detail }) : { type, detail })
  } catch {
    // ignore in minimal test shims
  }
}

export function createSpaceHygieneController({
  railHostEl = null,
  doc = null,
  win = null,
  stateRef = state,
  fetchHygiene = getProjectSpaceHygiene,
  refreshProjectFiles = listProjectFiles,
  onTrashFiles = trashHygieneFiles,
  onArchiveFiles = archiveHygieneFiles,
  onShowToast = null,
  exposeGlobal = true,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const getHost = () => railHostEl || getDoc()?.getElementById?.('v5-shell-rail-host') || null

  let mounted = false
  let destroyed = false
  let triggerBtnEl = null
  let railObserver = null
  let observedRailHost = null
  let probeTimer = null
  let probeSeq = 0
  let lastCheckedSig = ''
  const summaryByProject = new Map()

  function resolveActiveProjectId() {
    if (stateRef.activeSpace !== 'repo') return ''
    const proj = getPreviewProject(stateRef) || stateRef.previewProject || stateRef.activeProject
    return proj?.id || getPreviewProjectId(stateRef) || stateRef.previewProjectId || stateRef.activeProjectId || ''
  }

  function resolveCurrentFiles() {
    const files = getPreviewFiles(stateRef)
    return Array.isArray(files) && files.length > 0
      ? files
      : Array.isArray(stateRef.activeFiles)
        ? stateRef.activeFiles
        : []
  }

  async function refreshAfterCleanup(pid) {
    summaryByProject.delete(pid)
    lastCheckedSig = ''
    try {
      if (typeof refreshProjectFiles === 'function') {
        const res = await refreshProjectFiles(pid)
        if (destroyed) return
        if (Array.isArray(res?.files)) {
          stateRef.previewFiles = res.files
          if (stateRef.activeProject?.id === pid) stateRef.activeFiles = res.files
        }
        if (Array.isArray(res?.folders)) stateRef.previewFolders = res.folders
        if (typeof res?.trashCount === 'number') stateRef.previewTrashCount = res.trashCount
      }
    } catch {
      // keep non-fatal if refresh fails offline
    }
    dispatchWindowEvent(getWin(), 'xuzhang:v5-state-sync', { kind: 'file_updated', projectId: pid })
    await probeActiveProject({ force: true })
  }

  const modal = createSpaceHygieneModalController({
    doc,
    win,
    fetchHygiene,
    onTrashFiles,
    onArchiveFiles,
    onShowToast,
    onChanged: refreshAfterCleanup,
  })

  function ensureRailObserver() {
    if (destroyed || !mounted || typeof MutationObserver !== 'function') return
    const host = getHost()
    if (!host) {
      if (railObserver) { railObserver.disconnect(); railObserver = null; observedRailHost = null }
      return
    }
    if (observedRailHost === host && railObserver) return
    railObserver?.disconnect?.()
    observedRailHost = host
    railObserver = new MutationObserver(() => {
      if (destroyed) return
      const footer = host.querySelector?.('#v5-rail-footer')
      const trash = footer?.querySelector?.('#v5-rail-trash-trigger')
      if (footer && trash && (!triggerBtnEl || triggerBtnEl.parentNode !== footer)) renderTrigger()
    })
    railObserver.observe(host, { childList: true, subtree: true })
  }

  function renderTrigger() {
    if (destroyed) return null
    ensureRailObserver()
    const d = getDoc()
    const host = getHost()
    const pid = resolveActiveProjectId()
    const summary = pid ? summaryByProject.get(pid) || null : null
    const actionableCount = Number(summary?.actionableCount ?? 0)
    const footerEl = host?.querySelector?.('#v5-rail-footer') || d?.getElementById?.('v5-rail-footer') || null
    const trashBtn = footerEl?.querySelector?.('#v5-rail-trash-trigger') || null

    if (!d || !footerEl || !trashBtn || !pid || actionableCount <= 0) {
      if (triggerBtnEl) {
        triggerBtnEl.remove?.()
        triggerBtnEl = null
      }
      return null
    }

    const existing = footerEl.querySelector?.('#v5-rail-hygiene-trigger') || null
    if (existing && existing === triggerBtnEl) {
      const badge = existing.querySelector?.('.v5-hygiene-badge')
      if (badge) badge.textContent = String(actionableCount)
      existing.title = `发现 ${actionableCount} 份重复副本或历史旧版本，点击打开整理建议（正本已受保护）`
      return existing
    }

    if (existing) existing.remove?.()
    triggerBtnEl = h('button', {
      id: 'v5-rail-hygiene-trigger',
      type: 'button',
      class: 'v5-hygiene-trigger',
      dataset: { testid: 'space-hygiene-trigger', actionableCount: String(actionableCount) },
      title: `发现 ${actionableCount} 份重复副本或历史旧版本，点击打开整理建议（正本已受保护）`,
      on: {
        click: (e) => {
          e.stopPropagation?.()
          const curPid = resolveActiveProjectId()
          if (curPid) void modal.open(curPid)
        },
      },
    }, [
      h('span', { class: 'v5-hygiene-trigger-left' }, [
        createTreeActionSvg('folder-plus', 13, d),
        h('span', { text: '空间整理建议' }, [], d),
      ], d),
      h('span', { class: 'v5-hygiene-badge', dataset: { testid: 'space-hygiene-count' }, text: String(actionableCount) }, [], d),
    ], d)

    footerEl.insertBefore(triggerBtnEl, trashBtn)
    return triggerBtnEl
  }

  async function probeActiveProject({ force = false } = {}) {
    if (destroyed) return null
    const pid = resolveActiveProjectId()
    if (!pid) {
      renderTrigger()
      return null
    }
    const sig = computeFilesSig(pid, resolveCurrentFiles())
    if (!force && sig === lastCheckedSig && summaryByProject.has(pid)) {
      renderTrigger()
      return summaryByProject.get(pid)
    }
    lastCheckedSig = sig
    const seq = ++probeSeq
    try {
      const res = await fetchHygiene(pid)
      if (destroyed || seq !== probeSeq) return null
      if (res?.summary) summaryByProject.set(pid, res.summary)
      renderTrigger()
      return res?.summary || null
    } catch {
      return null
    }
  }

  function scheduleProbe(delayMs = 120) {
    if (destroyed) return
    if (probeTimer) clearTimeout(probeTimer)
    probeTimer = setTimeout(() => {
      probeTimer = null
      void probeActiveProject({ force: false })
    }, delayMs)
  }

  function handleWindowEvent(evt) {
    if (destroyed) return
    const type = evt?.type
    if (type === 'xuzhang:open-space-hygiene') {
      const pid = evt?.detail?.projectId || resolveActiveProjectId()
      if (pid) void modal.open(pid, { initialTab: evt?.detail?.tab || null })
      return
    }
    if (type === 'xuzhang:preview-space-change') {
      renderTrigger()
      scheduleProbe(80)
      return
    }
    if (type === 'xuzhang:v5-state-sync' || type === 'xuzhang:v5-file-replaced') {
      const kind = evt?.detail?.kind
      if (!kind || kind === 'file_updated' || kind === 'hydrated' || type === 'xuzhang:v5-file-replaced') {
        scheduleProbe(140)
      }
    }
  }

  const EVENTS = [
    'xuzhang:open-space-hygiene',
    'xuzhang:preview-space-change',
    'xuzhang:v5-state-sync',
    'xuzhang:v5-file-replaced',
  ]

  function mount() {
    if (mounted || destroyed) return api
    mounted = true
    const w = getWin()
    for (const evt of EVENTS) w?.addEventListener?.(evt, handleWindowEvent)
    ensureRailObserver()
    renderTrigger()
    if (resolveActiveProjectId()) scheduleProbe(40)
    return api
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null }
    railObserver?.disconnect?.()
    railObserver = null
    observedRailHost = null
    const w = getWin()
    for (const evt of EVENTS) w?.removeEventListener?.(evt, handleWindowEvent)
    modal.destroy()
    if (triggerBtnEl) { triggerBtnEl.remove?.(); triggerBtnEl = null }
  }

  const api = {
    mount,
    destroy,
    sync: () => { renderTrigger(); return probeActiveProject({ force: false }) },
    probeActiveProject,
    openModal: (pid = null, opts = {}) => modal.open(pid || resolveActiveProjectId(), opts),
    closeModal: () => modal.close(),
    isOpen: () => modal.isOpen(),
    modal,
  }
  const w = getWin()
  if (w && exposeGlobal) w.__v5SpaceHygiene = api
  return api
}
