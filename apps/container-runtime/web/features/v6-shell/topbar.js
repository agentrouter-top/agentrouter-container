// Top 56px Pure-White V6 Header (`v6-shell/topbar.js`).

import { getChatProject, getPreviewProject, state } from '../../modules/state.js'
import { clearEl, h, resolveDoc } from '../v5-shell/dom-utils.js'
import { createV6Icon, v6Btn } from './icons.js'
import { resolvePendingDecisions } from './pending-bell.js'

export function countRunningBackgroundTasks(s = state) {
  const bg = (s.backgroundTasks || []).filter((t) => t && (t.state === 'running' || t.state === 'waiting')).length
  if (bg > 0) return bg
  const sp = (s.studioStatus?.specialists || []).filter((x) => x && (x.state === 'working' || x.state === 'queued')).length
  return sp > 0 ? sp : s.studioStatus?.state === 'running' ? 1 : 0
}

export function createV6TopbarController({
  mountEl = null, doc = null, onToggleSide = null, onView = null, onPending = null, onReload = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  let lastSig = ''

  function render({ activeView = 'chat', mainFocus = false, sidebarCollapsed = false, drawerOpen = false, force = false } = {}) {
    const d = getDoc()
    if (!d || !mountEl) return false
    const proj = getPreviewProject() || getChatProject() || state.activeProject || null
    const projTitle = activeView === 'vault' ? '记忆与资产库' : proj?.title || '主助理'
    const inSpace = Boolean(activeView !== 'vault' && !mainFocus && proj?.id && proj.kind !== 'main')
    const pendingCount = resolvePendingDecisions(state).length
    const hasUpdate = Boolean(state.availableUpdateBuildHash && state.availableUpdateBuildHash !== state.runtimeBuildHash)
    const isSpace = activeView === 'space'

    const sig = `${activeView}|${inSpace}|${sidebarCollapsed}|${drawerOpen}|${projTitle}|${pendingCount}|${hasUpdate}`
    if (!force && sig === lastSig && mountEl.childNodes?.length > 0) return false
    lastSig = sig
    clearEl(mountEl)

    const seg = (id, key, icon, label, active) => v6Btn({
      id, role: 'tab', class: 'v6-seg-btn', 'aria-pressed': String(active), 'aria-selected': String(active),
      dataset: { v6View: key }, on: { click: () => onView?.(key) },
    }, [createV6Icon(icon, 15, '', d), h('span', { text: label }, [], d)], d)

    const end = []
    if (hasUpdate) end.push(v6Btn({ id: 'v6-btn-update-reload', class: 'v6-update-chip', text: '更新可用', on: { click: onReload } }, [], d))
    const bellBtn = v6Btn({
      id: 'v6-btn-pending-bell',
      class: `v6-header-action-btn v6-pending-bell-btn${pendingCount > 0 ? ' has-pending' : ''}`,
      'aria-label': pendingCount > 0 ? `待你确认（${pendingCount} 项）` : '待你确认',
      dataset: { pendingCount: String(pendingCount) },
      on: { click: (e) => { e?.stopPropagation?.(); onPending?.(bellBtn) } },
    }, [
      createV6Icon('bell', 18, '', d),
      pendingCount > 0
        ? h('span', { id: 'v6-pending-bell-badge', class: 'v6-pending-badge', text: String(pendingCount) }, [], d)
        : null,
    ], d)
    end.push(bellBtn)

    mountEl.appendChild(h('header', { id: 'v6-header', class: 'v6-header', role: 'banner' }, [
      h('div', { class: 'v6-header-start' }, [
        v6Btn({
          id: 'v6-btn-toggle-sidebar', class: 'v6-icon-btn',
          'aria-label': sidebarCollapsed ? '展开侧栏' : '收起侧栏', 'aria-expanded': String(!sidebarCollapsed),
          on: { click: onToggleSide },
        }, [createV6Icon('sidebar', 19, '', d)], d),
        h('strong', { id: 'v6-place-title', class: 'v6-place-title', text: projTitle }, [], d),
      ], d),
      h('div', {
        id: 'v6-view-segments', role: 'tablist', hidden: !inSpace,
        class: inSpace ? `v6-segments${isSpace ? ' is-second' : ''}` : 'v6-segments hidden',
      }, [
        seg('v6-seg-chat', 'chat', 'chat', '对话', !isSpace),
        seg('v6-seg-space', 'space', 'grid', '空间', isSpace),
      ], d),
      h('div', { class: 'v6-header-end' }, end, d),
    ], d))
    return true
  }

  return { render, destroy: () => { lastSig = ''; if (mountEl) clearEl(mountEl) } }
}
