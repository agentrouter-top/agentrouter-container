// Anchored Pure-DOM Popovers for V6 Shell (`v6-shell/popovers.js`).

import { getPreviewFiles, state } from '../../modules/state.js'
import { h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { createV6Icon, listVisibleV6Files, v6Btn } from './icons.js'
import { buildPendingPopoverNodes, resolvePendingDecisions } from './pending-bell.js'

export function createV6PopoversController({
  doc = null, win = null, storageOverride = undefined,
  onFile = null,
  onPendingDecision = null, isPendingLoading = () => false,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let openType = ''
  let scrimEl = null
  let panelEl = null

  function close() {
    openType = ''
    scrimEl?.remove?.()
    panelEl?.remove?.()
    scrimEl = panelEl = null
  }

  function position(anchor) {
    if (!panelEl) return
    const r = anchor?.getBoundingClientRect?.()
    const w = getWin()
    const vw = Number(w?.innerWidth || 1440)
    const vh = Number(w?.innerHeight || 900)
    if (!r) { panelEl.style.top = '62px'; panelEl.style.left = '260px'; return }
    panelEl.style.left = `${Math.round(Math.max(12, Math.min(r.left, vw - Math.max(240, Number(panelEl.offsetWidth || 280)) - 12)))}px`
    if (r.top > vh * 0.6) panelEl.style.bottom = `${Math.max(12, Math.round(vh - r.top + 8))}px`
    else panelEl.style.top = `${Math.round(r.bottom + 8)}px`
  }

  const row = (d, kids, fn) => v6Btn({ class: 'v6-popover-item', on: { click: () => { close(); fn?.() } } }, kids, d)
  const head = (d, title, sub) => h('div', { class: 'v6-popover-head' }, [
    h('h3', { class: 'v6-popover-title', text: title }, [], d),
    h('p', { class: 'v6-popover-sub', text: sub }, [], d),
  ], d)

  function buildNodes(type, d) {
    const nodes = []

    if (type === 'pending') {
      nodes.push(
        ...buildPendingPopoverNodes({
          doc: d,
          items: resolvePendingDecisions(state),
          loading: Boolean(isPendingLoading?.()),
          storageOverride,
          onSelectDecision: (item) => {
            close()
            void onPendingDecision?.(item)
          },
        }),
      )
    } else if (type === 'files') {
      const files = listVisibleV6Files(getPreviewFiles())
      const fid = state.activePreviewFile?.id || state.activeCanvasFileId || ''
      nodes.push(head(d, '空间文件', files.length ? `共 ${files.length} 份` : '暂无文件'))
      for (const f of files.slice(0, 40)) {
        nodes.push(row(d, [
          createV6Icon('files', 16, '', d),
          h('span', { class: 'v6-nav-label', text: f.filename || f.path || f.id }, [], d),
          f.id === fid ? createV6Icon('check', 15, 'v6-popover-item-check', d) : null,
        ], () => onFile?.(f)))
      }
    }

    return nodes
  }

  function open(type, anchor) {
    const d = getDoc()
    if (!d?.body) return false
    if (openType === type) { close(); return false }
    close()
    openType = type
    const nodes = buildNodes(type, d)

    scrimEl = h('div', { class: 'v6-popover-scrim', on: { click: close } }, [], d)
    panelEl = h('section', { id: `v6-popover-${type}`, class: 'v6-popover', role: 'dialog', dataset: { popoverType: type } }, nodes, d)
    d.body.append(scrimEl, panelEl)
    position(anchor)
    return true
  }

  function refresh(onlyType = '') {
    if (!openType || !panelEl || !panelEl.parentNode) return false
    if (onlyType && openType !== onlyType) return false
    const d = getDoc()
    if (!d) return false
    panelEl.replaceChildren(...buildNodes(openType, d))
    return true
  }

  return { open, close, refresh, isOpen: () => Boolean(openType), getOpenType: () => openType, destroy: close }
}
