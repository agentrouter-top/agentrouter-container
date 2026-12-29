// Lightweight Zero-Flash Lazy Proxy for `v5-doc-governance` (`v5-doc-governance.bundle.js`).
// Renders `#v5-btn-doc-governance-entry` with live status hydration and lazy-loads the 3-tab drawer on demand.

import { getPreviewProject, state } from '../modules/state.js'
import { fetchProjectDocGovernance } from './v5-doc-governance/api-doc-governance.js'
import { h, resolveDoc, resolveWin } from './v5-extras/dom-utils.js'
import {
  deriveDocGovernancePillStatusLight,
  ensureV5LazyHostBridge,
  isRepoContextActive,
  resolveCurrentRepoProjectId,
  TELEMETRY_ONLY_KINDS,
} from './v5-lazy-host-bridge.js'

function defaultLoadDocGovernanceModule() {
  return import('./v5-doc-governance/index.js')
}

export function bootstrapLazyV5DocGovernance(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const fetchImpl = opts.fetchImpl || null
  const loadModule = typeof opts.loadModule === 'function' ? opts.loadModule : defaultLoadDocGovernanceModule
  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  let mounted = false
  let destroyed = false
  let realCtrl = null
  let loadingPromise = null
  let triggerBtnEl = null
  let hydratedProjectId = ''
  let hydrateSeq = 0
  const snapshotByProject = new Map()

  ensureV5LazyHostBridge(getWin())

  function emitToast(msg, tone = 'info', ms = 3000) {
    if (typeof opts.onShowToast === 'function') opts.onShowToast(msg, tone, ms)
    else if (typeof ctx?.showToast === 'function') ctx.showToast(msg, tone, ms)
  }

  function removePlaceholderTrigger() {
    if (triggerBtnEl) {
      triggerBtnEl.remove?.()
      triggerBtnEl = null
    }
  }

  function detachProxyListeners() {
    const w = getWin()
    w?.removeEventListener?.('xuzhang:preview-space-change', handleWindowEvent)
    w?.removeEventListener?.('xuzhang:v5-state-sync', handleWindowEvent)
    w?.removeEventListener?.('xuzhang:open-doc-governance', handleWindowEvent)
  }

  function renderTrigger() {
    if (destroyed || realCtrl) return null
    const d = getDoc()
    if (!d) return null
    const subbarHost = d.getElementById?.('v5-shell-subbar-host')
    const ribbonRight = subbarHost?.querySelector?.('.v5-canvas-ribbon-right') || null
    if (!ribbonRight || !isRepoContextActive()) {
      removePlaceholderTrigger()
      return null
    }
    const pid = resolveCurrentRepoProjectId()
    const snap = pid ? snapshotByProject.get(pid) || null : null
    const status = deriveDocGovernancePillStatusLight(snap)
    const busy = Boolean(loadingPromise)
    const labelText = busy ? '加载中…' : status.shortLabel

    const existing = ribbonRight.querySelector?.('#v5-btn-doc-governance-entry') || null
    if (existing && existing === triggerBtnEl) {
      existing.className = `v5-dg-entry-pill is-${status.tone}`
      existing.setAttribute?.('aria-expanded', 'false')
      existing.setAttribute?.('aria-busy', String(busy))
      if (existing.dataset) existing.dataset.dgTone = status.tone
      const dotEl = existing.querySelector?.('.v5-dg-entry-dot')
      if (dotEl) dotEl.className = `v5-dg-entry-dot is-${status.tone}`
      const lblEl = existing.querySelector?.('.v5-dg-entry-label')
      if (lblEl) lblEl.textContent = labelText
      return existing
    }

    if (existing) existing.remove?.()
    triggerBtnEl = h(
      'button',
      {
        id: 'v5-btn-doc-governance-entry',
        type: 'button',
        class: `v5-dg-entry-pill is-${status.tone}`,
        'aria-expanded': 'false',
        'aria-haspopup': 'dialog',
        'aria-busy': String(busy),
        title: `文档合规质检（${status.label}）`,
        dataset: { dgTone: status.tone },
        on: {
          click: (e) => {
            e.stopPropagation?.()
            const proj = getPreviewProject(state)
            void openDrawer({ projectId: proj?.id || pid, projectTitle: proj?.title || '' })
          },
        },
      },
      [
        h('span', { class: `v5-dg-entry-dot is-${status.tone}`, 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5-dg-entry-label', text: labelText }, [], d),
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
    if (realCtrl) return realCtrl.refreshGovernance?.(projectIdOverride, { force }) ?? null
    const pid = String(projectIdOverride || resolveCurrentRepoProjectId() || '').trim()
    if (!pid || destroyed) return null
    if (!force && hydratedProjectId === pid && snapshotByProject.has(pid)) {
      renderTrigger()
      return snapshotByProject.get(pid)
    }
    const seq = ++hydrateSeq
    try {
      const snap = await fetchProjectDocGovernance(pid, { fetchImpl })
      if (destroyed || realCtrl || seq !== hydrateSeq) return null
      snapshotByProject.set(pid, snap)
      hydratedProjectId = pid
      renderTrigger()
      return snap
    } catch {
      return null
    }
  }

  function ensureLoaded() {
    if (realCtrl) return Promise.resolve(realCtrl)
    if (destroyed) return Promise.resolve(null)
    if (loadingPromise) return loadingPromise
    ensureV5LazyHostBridge(getWin())
    let loadProm
    try { loadProm = Promise.resolve(loadModule()) } catch (err) { loadProm = Promise.reject(err) }
    const run = loadProm
      .then((mod) => {
        if (destroyed) return null
        const boot = mod?.bootstrapV5DocGovernance
        if (typeof boot !== 'function') throw new Error('文档合规质检模块入口不可用')
        detachProxyListeners()
        removePlaceholderTrigger()
        const created = boot(ctx, opts)
        realCtrl = created
        if (ctx && typeof ctx === 'object') ctx.v5DocGovernance = created
        return created
      })
      .catch(() => {
        loadingPromise = null
        if (!destroyed) {
          renderTrigger()
          emitToast('文档合规质检模块加载失败，请稍后重试', 'warn', 3200)
        }
        return null
      })
    loadingPromise = run
    renderTrigger()
    return run
  }

  async function openDrawer({ projectId = null, projectTitle = '', tab = null } = {}) {
    const proj = getPreviewProject(state)
    const pid = String(projectId || proj?.id || resolveCurrentRepoProjectId() || '').trim()
    if (!pid) {
      emitToast('请先进入一个工程后再配置项目质检规则', 'info', 2600)
      return false
    }
    const loaded = await ensureLoaded()
    if (!loaded || destroyed) return false
    return loaded.openDrawer({
      projectId: pid,
      projectTitle: projectTitle || proj?.title || '',
      tab,
    })
  }

  function handleWindowEvent(evt) {
    if (destroyed || realCtrl) return
    if (evt?.type === 'xuzhang:open-doc-governance') {
      void openDrawer({
        projectId: evt?.detail?.projectId || null,
        tab: evt?.detail?.tab || null,
      })
      return
    }
    if (evt?.type === 'xuzhang:preview-space-change') {
      renderTrigger()
      if (isRepoContextActive()) void refreshGovernance(evt?.detail?.projectId || null, { force: false })
      return
    }
    if (evt?.type === 'xuzhang:v5-state-sync') {
      const kind = evt?.detail?.kind
      if (kind === 'file_updated') {
        if (isRepoContextActive()) void refreshGovernance(evt?.detail?.projectId || null, { force: true })
        return
      }
      if (TELEMETRY_ONLY_KINDS.has(kind)) return
      renderTrigger()
    }
  }

  function sync() {
    if (destroyed) return
    if (realCtrl) {
      realCtrl.sync?.()
      return
    }
    renderTrigger()
    if (isRepoContextActive()) {
      const pid = resolveCurrentRepoProjectId()
      if (pid && pid !== hydratedProjectId) void refreshGovernance(pid, { force: false })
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
    detachProxyListeners()
    removePlaceholderTrigger()
    realCtrl?.destroy?.()
  }

  const controller = {
    mount,
    destroy,
    sync,
    refreshGovernance,
    openDrawer,
    closeDrawer: () => realCtrl?.closeDrawer?.(),
    load: ensureLoaded,
    isLoaded: () => Boolean(realCtrl),
    getSnapshot: (pid = null) =>
      realCtrl
        ? realCtrl.getSnapshot?.(pid) ?? null
        : snapshotByProject.get(pid || resolveCurrentRepoProjectId()) || null,
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) w.__v5DocGovernance = controller
  return mount()
}
