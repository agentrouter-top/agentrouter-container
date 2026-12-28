// XuZhang Studio Document Governance & CI Orchestrator (`web/features/v5-doc-governance/index.js`).
// Coordinates:
//   - Subtle status pill `#v5-btn-doc-governance-entry` inside `#v5-shell-subbar-host` -> `.v5-canvas-ribbon-right`
//     (visible only in active engineering repo; displays `待配置` / `已配置` / `质检通过` / `N 项告警` / `N 项阻断`)
//   - 3-Tab Solid-Porcelain Drawer (`doc-governance-drawer.js`)
//   - Clickable CI finding jump directly into V5 Canvas (`xuzhang:canvas-focus`) & Left File Tree
//   - Automatic hydration when switching active project or receiving file updates

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { dispatchWindowEvent, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import { h } from '../v5-shell/dom-utils.js'
import { fetchProjectDocGovernance } from './api-doc-governance.js'
import { createDocGovernanceDrawerController } from './doc-governance-drawer.js'
import { deriveDocGovernancePillStatus } from './doc-governance-presets.js'

export { createDocGovernanceDrawerController } from './doc-governance-drawer.js'
export { DOC_CI_RULE_CATALOG, DOC_CI_STARTER_PACKS, deriveDocGovernancePillStatus } from './doc-governance-presets.js'
export * as docGovernanceApi from './api-doc-governance.js'

function isRepoContextActive() {
  if (state.activeSpace !== 'repo') return false
  const proj = getPreviewProject(state)
  return Boolean(proj && proj.id)
}

function normalizePathTail(raw) {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .toLowerCase()
}

export function createV5DocGovernanceController(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const fetchImpl = opts.fetchImpl || null
  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  let mounted = false
  let destroyed = false
  let triggerBtnEl = null
  let hydratedProjectId = ''
  let hydrateSeq = 0
  let snapshotByProject = new Map()

  function emitToast(msg, tone = 'info', ms = 3000) {
    if (typeof opts.onShowToast === 'function') opts.onShowToast(msg, tone, ms)
    else if (typeof ctx?.showToast === 'function') ctx.showToast(msg, tone, ms)
  }

  function resolveCurrentProjectId() {
    return getPreviewProjectId(state) || getPreviewProject(state)?.id || ''
  }

  function jumpToFinding(finding, projectId) {
    if (!finding) return
    const pid = String(projectId || resolveCurrentProjectId() || '').trim()
    const files = getPreviewFiles(state) || []
    const needle = normalizePathTail(finding.file)
    const bareNeedle = needle.replace(/^(?:inputs|working|deliverables)\//i, '')
    const matched =
      (finding.fileId ? files.find((f) => f && f.id === finding.fileId) : null) ||
      files.find((f) => {
        if (!f) return false
        const fp = normalizePathTail(f.path || f.filename)
        const full = normalizePathTail(f.area ? `${f.area}/${f.path || f.filename}` : fp)
        return full === needle || fp === needle || fp === bareNeedle
      }) ||
      null

    const detail = {
      focusId: `docci_${Date.now()}`,
      projectId: pid,
      view: 'doc',
      fileId: matched?.id || finding.fileId || null,
      path: matched?.path || finding.file || null,
      basename: matched?.filename || String(finding.file || '').split('/').pop() || null,
      area: matched?.area || null,
      line: Number(finding.line || 1) || 1,
      source: 'doc_governance_ci',
    }
    dispatchWindowEvent('xuzhang:canvas-focus', detail, getWin())
    if (detail.fileId) {
      const shell = ctx.v5Shell || getWin()?.__v5Shell || null
      shell?.dualSpaceRail?.locateFile?.(detail.fileId)
    }
    emitToast(`已定位至 ${finding.file}:${finding.line || 1}`, 'info', 2600)
  }

  const drawer = createDocGovernanceDrawerController({
    doc: docOverride,
    win: winOverride,
    fetchImpl,
    onSnapshotUpdated: (snap) => {
      if (snap?.projectId) {
        snapshotByProject.set(snap.projectId, snap)
        renderTrigger()
      }
    },
    onJumpToFinding: jumpToFinding,
    onShowToast: emitToast,
  })

  function renderTrigger() {
    const d = getDoc()
    if (!d) return null
    const subbarHost = d.getElementById?.('v5-shell-subbar-host')
    const ribbonRight = subbarHost?.querySelector?.('.v5-canvas-ribbon-right') || null
    const activeRepo = isRepoContextActive()

    if (!ribbonRight || !activeRepo) {
      if (triggerBtnEl) {
        triggerBtnEl.remove?.()
        triggerBtnEl = null
      }
      return null
    }

    const pid = resolveCurrentProjectId()
    const snap = pid ? snapshotByProject.get(pid) || null : null
    const status = deriveDocGovernancePillStatus(snap)
    const openNow = drawer.isOpen()

    const existing = ribbonRight.querySelector?.('#v5-btn-doc-governance-entry') || null
    if (existing && existing === triggerBtnEl) {
      existing.className = `v5-dg-entry-pill is-${status.tone}${openNow ? ' is-open' : ''}`
      existing.setAttribute('aria-expanded', String(openNow))
      existing.dataset.dgTone = status.tone
      const dotEl = existing.querySelector?.('.v5-dg-entry-dot')
      if (dotEl) dotEl.className = `v5-dg-entry-dot is-${status.tone}`
      const lblEl = existing.querySelector?.('.v5-dg-entry-label')
      if (lblEl) lblEl.textContent = status.shortLabel
      return existing
    }

    if (existing) existing.remove?.()
    triggerBtnEl = h(
      'button',
      {
        id: 'v5-btn-doc-governance-entry',
        type: 'button',
        class: `v5-dg-entry-pill is-${status.tone}${openNow ? ' is-open' : ''}`,
        'aria-expanded': String(openNow),
        'aria-haspopup': 'dialog',
        title: `文档治理与 CI 质检（${status.label}）`,
        dataset: { dgTone: status.tone },
        on: {
          click: (e) => {
            e.stopPropagation?.()
            const proj = getPreviewProject(state)
            void openDrawer({
              projectId: proj?.id || pid,
              projectTitle: proj?.title || '',
            })
          },
        },
      },
      [
        h('span', { class: `v5-dg-entry-dot is-${status.tone}`, 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5-dg-entry-label', text: status.shortLabel }, [], d),
      ],
      d,
    )

    const anchor =
      ribbonRight.querySelector?.('#v5-btn-artifacts-entry') ||
      ribbonRight.querySelector?.('#v5-subbar-ver-chip') ||
      null
    if (anchor && anchor.parentNode === ribbonRight) {
      ribbonRight.insertBefore(triggerBtnEl, anchor)
    } else {
      ribbonRight.insertBefore(triggerBtnEl, ribbonRight.firstChild || null)
    }
    return triggerBtnEl
  }

  async function refreshGovernance(projectIdOverride = null, { force = false } = {}) {
    const pid = String(projectIdOverride || resolveCurrentProjectId() || '').trim()
    if (!pid || destroyed) return null
    if (!force && hydratedProjectId === pid && snapshotByProject.has(pid)) {
      renderTrigger()
      return snapshotByProject.get(pid)
    }
    const seq = ++hydrateSeq
    try {
      const snap = await fetchProjectDocGovernance(pid, { fetchImpl })
      if (destroyed || seq !== hydrateSeq) return null
      snapshotByProject.set(pid, snap)
      hydratedProjectId = pid
      renderTrigger()
      return snap
    } catch {
      return null
    }
  }

  async function openDrawer({ projectId = null, projectTitle = '', tab = null } = {}) {
    const proj = getPreviewProject(state)
    const pid = String(projectId || proj?.id || resolveCurrentProjectId() || '').trim()
    if (!pid) {
      emitToast('请先进入一个工程后再配置文档治理与 CI 规则', 'info', 2600)
      return false
    }
    const initialSnapshot = snapshotByProject.get(pid) || null
    const opened = await drawer.open({
      projectId: pid,
      projectTitle: projectTitle || proj?.title || '',
      tab,
      initialSnapshot,
    })
    renderTrigger()
    return opened
  }

  function handleWindowEvent(evt) {
    if (destroyed) return
    if (evt?.type === 'xuzhang:open-doc-governance') {
      void openDrawer({
        projectId: evt?.detail?.projectId || null,
        tab: evt?.detail?.tab || null,
      })
      return
    }
    if (evt?.type === 'xuzhang:preview-space-change') {
      renderTrigger()
      if (isRepoContextActive()) {
        void refreshGovernance(evt?.detail?.projectId || null, { force: false })
      }
      return
    }
    if (evt?.type === 'xuzhang:v5-state-sync') {
      const kind = evt?.detail?.kind
      if (kind === 'file_updated') {
        if (isRepoContextActive()) {
          void refreshGovernance(evt?.detail?.projectId || null, { force: true })
        }
        return
      }
      renderTrigger()
    }
  }

  function sync() {
    if (destroyed) return
    renderTrigger()
    if (isRepoContextActive()) {
      const pid = resolveCurrentProjectId()
      if (pid && pid !== hydratedProjectId) {
        void refreshGovernance(pid, { force: false })
      }
    }
  }

  function mount() {
    if (mounted || destroyed) return controller
    mounted = true
    const w = getWin()
    w?.addEventListener?.('xuzhang:preview-space-change', handleWindowEvent)
    w?.addEventListener?.('xuzhang:v5-state-sync', handleWindowEvent)
    w?.addEventListener?.('xuzhang:open-doc-governance', handleWindowEvent)
    sync()
    return controller
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    const w = getWin()
    w?.removeEventListener?.('xuzhang:preview-space-change', handleWindowEvent)
    w?.removeEventListener?.('xuzhang:v5-state-sync', handleWindowEvent)
    w?.removeEventListener?.('xuzhang:open-doc-governance', handleWindowEvent)
    drawer.destroy()
    if (triggerBtnEl) {
      triggerBtnEl.remove?.()
      triggerBtnEl = null
    }
  }

  const controller = {
    mount,
    destroy,
    sync,
    refreshGovernance,
    openDrawer,
    closeDrawer: () => {
      drawer.close()
      renderTrigger()
    },
    getSnapshot: (pid = null) => snapshotByProject.get(pid || resolveCurrentProjectId()) || null,
    drawer,
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) {
    w.__v5DocGovernance = controller
  }

  return controller
}

export function bootstrapV5DocGovernance(ctx = {}, opts = {}) {
  const controller = createV5DocGovernanceController(ctx, opts)
  controller.mount()
  return controller
}
