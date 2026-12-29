// XuZhang Studio Evidence Ledger & Personal Vault Read-Only Links Controller
// (`web/features/v5-evidence-ledger/index.js`).
// Soft, non-intrusive UX: quiet subbar badge when empty; collapsible solid-porcelain
// inspector panel with scannable provenance cards and source-file jump when populated.

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { dispatchWindowEvent, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import { h } from '../v5-shell/dom-utils.js'
import { fetchProjectEvidenceLedger } from './api.js'
import { deriveEvidencePillModel, renderEvidenceLedgerBody, renderEvidenceLedgerPanel } from './renderer.js'

export { fetchProjectEvidenceLedger } from './api.js'
export { deriveEvidencePillModel, renderEvidenceLedgerBody, renderEvidenceLedgerPanel } from './renderer.js'

function isRepoContextActive() {
  if (state.activeSpace !== 'repo') return false
  const proj = getPreviewProject(state)
  return Boolean(proj && proj.id)
}

function normalizeTail(raw) {
  return String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
}

export function createV5EvidenceLedgerController(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const fetchImpl = opts.fetchImpl || null
  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  let mounted = false
  let destroyed = false
  let panelOpen = false
  let activeTab = 'facts'
  let searchQuery = ''
  let loading = false
  let lastError = ''
  let triggerBtnEl = null
  let panelEl = null
  let hydratedProjectId = ''
  let hydrateSeq = 0
  const snapshotByProject = new Map()
  const expandedHistoryKeys = new Set()

  function emitToast(msg, tone = 'info', ms = 2600) {
    if (typeof opts.onShowToast === 'function') opts.onShowToast(msg, tone, ms)
    else if (typeof ctx?.showToast === 'function') ctx.showToast(msg, tone, ms)
  }

  function resolveProjectId() {
    return String(getPreviewProjectId(state) || getPreviewProject(state)?.id || '').trim()
  }

  function matchProjectFile(fileId, relPath) {
    const files = getPreviewFiles(state) || []
    if (fileId) {
      const byId = files.find((f) => f && f.id === fileId)
      if (byId) return byId
    }
    const needle = normalizeTail(relPath)
    if (!needle) return null
    const bare = needle.replace(/^(?:inputs|working|deliverables)\//i, '')
    return files.find((f) => {
      if (!f) return false
      const fp = normalizeTail(f.path || f.filename)
      const full = normalizeTail(f.area ? `${f.area}/${f.path || f.filename}` : fp)
      return full === needle || fp === needle || fp === bare
    }) || null
  }

  function jumpToSource(source, fact = null) {
    if (!source) return
    const pid = resolveProjectId()
    const matched = matchProjectFile(source.fileId, source.path)
    const targetPath = matched?.path || source.path || null
    const targetFileId = matched?.id || source.fileId || null
    const detail = {
      focusId: `ev_${Date.now()}`,
      projectId: pid,
      view: 'doc',
      fileId: targetFileId,
      path: targetPath,
      basename: matched?.filename || String(targetPath || '').split('/').pop() || null,
      area: matched?.area || source.area || null,
      locator: source.locator || null,
      factKey: fact?.key || null,
      source: 'evidence_ledger',
    }
    dispatchWindowEvent('xuzhang:canvas-focus', detail, getWin())
    if (detail.fileId) {
      const shell = ctx.v5Shell || getWin()?.__v5Shell || null
      shell?.dualSpaceRail?.locateFile?.(detail.fileId)
    }
    const hint = source.locator
      ? `${detail.basename || targetPath}（${source.locator}）`
      : detail.basename || targetPath || '出处文件'
    emitToast(`已定位至 ${hint}`, 'info', 2600)
  }

  function jumpToSnapshot(link) {
    if (!link?.localSnapshotPath) return
    jumpToSource({
      fileId: link.snapshotFileId || null,
      path: link.localSnapshotPath,
      locator: link.version || null,
    })
  }

  function removePanel() {
    if (panelEl) {
      panelEl.remove?.()
      panelEl = null
    }
  }

  function handleToggleHistory(key) {
    if (expandedHistoryKeys.has(key)) expandedHistoryKeys.delete(key)
    else expandedHistoryKeys.add(key)
    if (!updatePanelBodyOnly()) renderPanel()
  }

  // Preserves mounted `panelEl` and `<input class="v5-el-search-input">` across keystrokes
  // so Chinese Pinyin IME composition is never aborted mid-typing.
  function updatePanelBodyOnly() {
    const d = getDoc()
    if (!d || !panelEl || !panelOpen || !isRepoContextActive()) return false
    const oldBody = panelEl.querySelector?.('.v5-el-body') || null
    if (!oldBody || oldBody.parentNode !== panelEl) return false
    const pid = resolveProjectId()
    const snapshot = pid ? snapshotByProject.get(pid) || null : null
    const nextBody = renderEvidenceLedgerBody({
      doc: d,
      snapshot,
      loading,
      error: lastError,
      activeTab,
      searchQuery,
      expandedHistoryKeys,
      onToggleHistory: handleToggleHistory,
      onJumpToSource: jumpToSource,
      onJumpToSnapshot: jumpToSnapshot,
    })
    if (!nextBody) return false
    panelEl.insertBefore(nextBody, oldBody)
    panelEl.removeChild(oldBody)
    return true
  }

  function renderPanel() {
    const d = getDoc()
    if (!d || !panelOpen || !isRepoContextActive()) {
      removePanel()
      return null
    }
    const pid = resolveProjectId()
    const snapshot = pid ? snapshotByProject.get(pid) || null : null
    const nextEl = renderEvidenceLedgerPanel({
      doc: d,
      snapshot,
      loading,
      error: lastError,
      activeTab,
      searchQuery,
      expandedHistoryKeys,
      onSelectTab: (tab) => {
        activeTab = tab === 'vault' ? 'vault' : 'facts'
        renderPanel()
      },
      onSearchChange: (val) => {
        searchQuery = String(val || '')
        if (!updatePanelBodyOnly()) renderPanel()
      },
      onRefresh: () => void refreshEvidenceLedger(pid, { force: true }),
      onClose: () => closePanel(),
      onToggleHistory: handleToggleHistory,
      onJumpToSource: jumpToSource,
      onJumpToSnapshot: jumpToSnapshot,
    })
    if (!nextEl) return null

    const mountTarget = d.getElementById?.('v5-shell-viewport-host') || d.body || null
    if (!mountTarget) return null
    removePanel()
    panelEl = nextEl
    mountTarget.appendChild(panelEl)
    return panelEl
  }

  function renderTrigger() {
    const d = getDoc()
    if (!d) return null
    const subbarHost = d.getElementById?.('v5-shell-subbar-host')
    const ribbonRight = subbarHost?.querySelector?.('.v5-canvas-ribbon-right') || null
    if (!ribbonRight || !isRepoContextActive()) {
      if (triggerBtnEl) {
        triggerBtnEl.remove?.()
        triggerBtnEl = null
      }
      removePanel()
      return null
    }

    const pid = resolveProjectId()
    const pill = deriveEvidencePillModel(pid ? snapshotByProject.get(pid) || null : null)
    const existing = ribbonRight.querySelector?.('#v5-btn-evidence-ledger-entry') || null
    if (existing && existing === triggerBtnEl) {
      existing.className = `v5-el-entry-pill is-${pill.tone}${panelOpen ? ' is-open' : ''}`
      existing.setAttribute('aria-expanded', String(panelOpen))
      existing.setAttribute('title', `事实出处与只读引用（${pill.label}）`)
      existing.dataset.elTone = pill.tone
      const dotEl = existing.querySelector?.('.v5-el-entry-dot')
      if (dotEl) dotEl.className = `v5-el-entry-dot is-${pill.tone}`
      const lblEl = existing.querySelector?.('.v5-el-entry-label')
      if (lblEl) lblEl.textContent = pill.shortLabel
      return existing
    }

    if (existing) existing.remove?.()
    triggerBtnEl = h('button', {
      id: 'v5-btn-evidence-ledger-entry',
      type: 'button',
      class: `v5-el-entry-pill is-${pill.tone}${panelOpen ? ' is-open' : ''}`,
      'aria-expanded': String(panelOpen),
      'aria-controls': 'v5-evidence-ledger-panel',
      title: `事实出处与只读引用（${pill.label}）`,
      dataset: { testid: 'v5-evidence-ledger-pill', elTone: pill.tone },
      on: { click: (e) => { e?.stopPropagation?.(); void togglePanel() } },
    }, [
      h('span', { class: `v5-el-entry-dot is-${pill.tone}`, 'aria-hidden': 'true' }, [], d),
      h('span', { class: 'v5-el-entry-label', text: pill.shortLabel }, [], d),
    ], d)

    const anchor =
      ribbonRight.querySelector?.('#v5-btn-doc-governance-entry') ||
      ribbonRight.querySelector?.('#v5-btn-artifacts-entry') ||
      ribbonRight.querySelector?.('#v5-subbar-ver-chip') ||
      null
    if (anchor && anchor.parentNode === ribbonRight) ribbonRight.insertBefore(triggerBtnEl, anchor)
    else ribbonRight.insertBefore(triggerBtnEl, ribbonRight.firstChild || null)
    return triggerBtnEl
  }

  async function refreshEvidenceLedger(projectIdOverride = null, { force = false } = {}) {
    const pid = String(projectIdOverride || resolveProjectId() || '').trim()
    if (!pid || destroyed) return null
    if (!force && hydratedProjectId === pid && snapshotByProject.has(pid)) {
      renderTrigger()
      if (panelOpen) renderPanel()
      return snapshotByProject.get(pid)
    }
    const seq = ++hydrateSeq
    loading = true
    lastError = ''
    if (panelOpen) renderPanel()
    try {
      const snap = await fetchProjectEvidenceLedger(pid, { fetchImpl })
      if (destroyed || seq !== hydrateSeq) return null
      snapshotByProject.set(pid, snap)
      hydratedProjectId = pid
      loading = false
      if (snap?.summary?.factCount === 0 && snap?.summary?.vaultLinkCount > 0 && activeTab === 'facts') {
        activeTab = 'vault'
      }
      renderTrigger()
      if (panelOpen) renderPanel()
      return snap
    } catch (err) {
      if (destroyed || seq !== hydrateSeq) return null
      loading = false
      lastError = err?.message || '读取事实出处失败'
      renderTrigger()
      if (panelOpen) renderPanel()
      return null
    }
  }

  async function openPanel({ tab = null, forceRefresh = false } = {}) {
    const pid = resolveProjectId()
    if (!pid) {
      emitToast('请先进入一个项目后再查看事实出处与只读引用', 'info', 2400)
      return false
    }
    if (tab === 'facts' || tab === 'vault') activeTab = tab
    panelOpen = true
    renderTrigger()
    renderPanel()
    await refreshEvidenceLedger(pid, { force: forceRefresh || !snapshotByProject.has(pid) })
    return true
  }

  function closePanel() {
    if (!panelOpen) return
    panelOpen = false
    removePanel()
    renderTrigger()
  }

  async function togglePanel() {
    if (panelOpen) { closePanel(); return false }
    return openPanel()
  }

  function sync() {
    if (destroyed) return
    renderTrigger()
    const pid = resolveProjectId()
    if (!isRepoContextActive() || !pid) {
      if (panelOpen) closePanel()
      return
    }
    if (pid !== hydratedProjectId) {
      searchQuery = ''
      expandedHistoryKeys.clear()
      void refreshEvidenceLedger(pid)
    } else if (panelOpen) {
      renderPanel()
    }
  }

  function handleWindowEvent(evt) {
    if (destroyed) return
    if (evt?.type === 'xuzhang:open-evidence-ledger') {
      void openPanel({ tab: evt?.detail?.tab || null, forceRefresh: Boolean(evt?.detail?.force) })
      return
    }
    sync()
  }

  function handleKeyDown(evt) {
    if (!destroyed && panelOpen && evt?.key === 'Escape') closePanel()
  }

  function mount() {
    if (mounted || destroyed) return controller
    mounted = true
    const w = getWin()
    const d = getDoc()
    w?.addEventListener?.('xuzhang:preview-space-change', handleWindowEvent)
    w?.addEventListener?.('xuzhang:v5-state-sync', handleWindowEvent)
    w?.addEventListener?.('xuzhang:open-evidence-ledger', handleWindowEvent)
    d?.addEventListener?.('keydown', handleKeyDown)
    sync()
    return controller
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    panelOpen = false
    const w = getWin()
    const d = getDoc()
    w?.removeEventListener?.('xuzhang:preview-space-change', handleWindowEvent)
    w?.removeEventListener?.('xuzhang:v5-state-sync', handleWindowEvent)
    w?.removeEventListener?.('xuzhang:open-evidence-ledger', handleWindowEvent)
    d?.removeEventListener?.('keydown', handleKeyDown)
    removePanel()
    if (triggerBtnEl) { triggerBtnEl.remove?.(); triggerBtnEl = null }
  }

  const controller = {
    mount, destroy, sync, openPanel, closePanel, togglePanel,
    isOpen: () => panelOpen,
    refreshEvidenceLedger,
    getSnapshot: (pid = null) => snapshotByProject.get(pid || resolveProjectId()) || null,
  }
  const w = getWin()
  if (w && opts.exposeGlobal !== false) w.__v5EvidenceLedger = controller
  return controller
}

export function bootstrapV5EvidenceLedger(ctx = {}, opts = {}) {
  const controller = createV5EvidenceLedgerController(ctx, opts)
  controller.mount()
  return controller
}
