// Lightweight Zero-Flash Lazy Proxy for `v5-meetings` (`v5-meetings.bundle.js`).
// Renders the initial `#v5-btn-meeting-entry` pill without eagerly downloading PCM audio engine or IDB spool.

import { clearEl, h, resolveDoc, resolveWin } from './v5-extras/dom-utils.js'
import {
  createMeetingMicIconSvg,
  ensureV5LazyHostBridge,
  isRepoContextActive,
  TELEMETRY_ONLY_KINDS,
} from './v5-lazy-host-bridge.js'

function defaultLoadMeetingsModule() {
  return import('./v5-meetings/index.js')
}

export function bootstrapLazyV5Meetings(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const loadModule = typeof opts.loadModule === 'function' ? opts.loadModule : defaultLoadMeetingsModule
  const getDoc = () => resolveDoc(docOverride)
  const getWin = () => resolveWin(winOverride)

  let mounted = false
  let destroyed = false
  let realCtrl = null
  let loadingPromise = null
  let triggerBtnEl = null
  const pendingSseEvents = []

  ensureV5LazyHostBridge(getWin())

  function emitToast(msg, tone = 'info') {
    if (typeof opts.onShowToast === 'function') opts.onShowToast(msg, tone)
    else if (typeof ctx?.showToast === 'function') ctx.showToast(msg, tone)
  }

  function removePlaceholderTrigger() {
    if (triggerBtnEl) {
      triggerBtnEl.remove?.()
      triggerBtnEl = null
    }
  }

  function detachProxyListeners() {
    const w = getWin()
    w?.removeEventListener?.('xuzhang:meeting-session-updated', onSseEvent)
    w?.removeEventListener?.('xuzhang:meeting-chunk-transcribed', onSseEvent)
    w?.removeEventListener?.('xuzhang:meeting-session-finalized', onSseEvent)
    w?.removeEventListener?.('xuzhang:preview-space-change', onWorkspaceSync)
    w?.removeEventListener?.('xuzhang:v5-state-sync', onWorkspaceSync)
    w?.removeEventListener?.('resize', renderTrigger)
  }

  function renderTrigger() {
    if (destroyed || realCtrl) return null
    const d = getDoc()
    if (!d) return null
    const w = getWin()
    const narrow = Number(w?.innerWidth || 1280) < 900
    const centerIsland = d.getElementById?.('v5-shell-center-island') || null
    const streamHeadRight = d.getElementById?.('v5-stream-island-head')?.querySelector?.('.v5-stream-head-r') || null
    const subbarRight = d.getElementById?.('v5-shell-subbar-host')?.querySelector?.('.v5-canvas-ribbon-right') || null
    const mountHost = narrow ? (centerIsland || d.body || null) : (streamHeadRight || subbarRight)
    if (!mountHost || !isRepoContextActive()) {
      removePlaceholderTrigger()
      return null
    }
    if (triggerBtnEl && triggerBtnEl.parentNode !== mountHost) removePlaceholderTrigger()
    const stale = d.getElementById?.('v5-btn-meeting-entry')
    if (stale && stale !== triggerBtnEl) stale.remove?.()

    if (!triggerBtnEl) {
      triggerBtnEl = h(
        'button',
        {
          id: 'v5-btn-meeting-entry',
          type: 'button',
          class: 'v5-m3b-entry-pill',
          title: '会议录音与手机录音导入',
          on: {
            click: (e) => {
              e.stopPropagation?.()
              void openLauncher('live')
            },
          },
        },
        [],
        d,
      )
      if (narrow) {
        mountHost.appendChild(triggerBtnEl)
      } else {
        const mountingInSubbar = mountHost === subbarRight
        const anchor = mountingInSubbar
          ? subbarRight?.querySelector?.('#v5-btn-artifacts-entry') ||
            subbarRight?.querySelector?.('#v5-subbar-ver-chip') ||
            subbarRight?.firstChild ||
            null
          : mountHost.firstChild || null
        mountHost.insertBefore(triggerBtnEl, anchor?.parentNode === mountHost ? anchor : null)
      }
    }

    const busy = Boolean(loadingPromise)
    triggerBtnEl.classList?.toggle?.('is-mobile-fab', narrow)
    triggerBtnEl.classList?.toggle?.('is-open', false)
    triggerBtnEl.classList?.toggle?.('is-live', false)
    triggerBtnEl.setAttribute?.('aria-expanded', 'false')
    triggerBtnEl.setAttribute?.('aria-busy', String(busy))
    clearEl(triggerBtnEl)
    triggerBtnEl.appendChild(createMeetingMicIconSvg(d))
    triggerBtnEl.appendChild(
      h('span', { class: 'v5-m3b-entry-label', text: busy ? '加载中…' : '会议录音' }, [], d),
    )
    return triggerBtnEl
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
        const boot = mod?.bootstrapV5Meetings
        if (typeof boot !== 'function') throw new Error('会议录音模块入口不可用')
        detachProxyListeners()
        removePlaceholderTrigger()
        const created = boot(ctx, opts)
        realCtrl = created
        if (ctx && typeof ctx === 'object') ctx.v5Meetings = created
        for (const item of pendingSseEvents.splice(0)) {
          if (item.type === 'xuzhang:meeting-session-updated') {
            created?.sessionCtrl?.handleSseSessionUpdated?.(item.detail)
          } else if (item.type === 'xuzhang:meeting-chunk-transcribed') {
            created?.sessionCtrl?.handleSseChunkTranscribed?.(item.detail)
          } else if (item.type === 'xuzhang:meeting-session-finalized') {
            created?.sessionCtrl?.handleSseSessionFinalized?.(item.detail)
          }
        }
        return created
      })
      .catch(() => {
        loadingPromise = null
        if (!destroyed) {
          renderTrigger()
          emitToast('会议录音模块加载失败，请稍后重试', 'warn')
        }
        return null
      })
    loadingPromise = run
    renderTrigger()
    return run
  }

  async function openLauncher(tab = 'live') {
    const loaded = await ensureLoaded()
    if (!loaded || destroyed) return false
    return loaded.openLauncher?.(tab) ?? true
  }

  function onSseEvent(evt) {
    if (destroyed || !evt?.detail) return
    pendingSseEvents.push({ type: evt.type, detail: evt.detail })
    void ensureLoaded()
  }

  function onWorkspaceSync(evt) {
    if (destroyed || realCtrl) return
    if (evt?.type === 'xuzhang:v5-state-sync' && TELEMETRY_ONLY_KINDS.has(evt?.detail?.kind)) return
    renderTrigger()
  }

  function sync() {
    if (destroyed) return
    if (realCtrl) {
      realCtrl.sync?.()
      return
    }
    renderTrigger()
  }

  function mount() {
    if (mounted || destroyed) return controller
    mounted = true
    const w = getWin()
    w?.addEventListener?.('xuzhang:meeting-session-updated', onSseEvent)
    w?.addEventListener?.('xuzhang:meeting-chunk-transcribed', onSseEvent)
    w?.addEventListener?.('xuzhang:meeting-session-finalized', onSseEvent)
    w?.addEventListener?.('xuzhang:preview-space-change', onWorkspaceSync)
    w?.addEventListener?.('xuzhang:v5-state-sync', onWorkspaceSync)
    w?.addEventListener?.('resize', renderTrigger)
    sync()
    return controller
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    pendingSseEvents.length = 0
    detachProxyListeners()
    removePlaceholderTrigger()
    realCtrl?.destroy?.()
  }

  const controller = {
    mount,
    destroy,
    sync,
    openLauncher,
    load: ensureLoaded,
    isLoaded: () => Boolean(realCtrl),
    getSnapshot: () =>
      realCtrl?.getSnapshot?.() || {
        enabled: true,
        phase: 'idle',
        collapsed: false,
        sheetOpen: false,
        segments: [],
        bookmarks: [],
        syncState: { online: true, pendingCount: 0, retryingCount: 0 },
      },
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) w.__v5Meetings = controller
  return mount()
}
