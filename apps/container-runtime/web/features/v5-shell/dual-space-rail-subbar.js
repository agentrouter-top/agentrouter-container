// Whisper 38px Subbar, Zero-Match Rail Notice & Rail Footer (Batch Bar / Trash / U1 Quota Bar).
// Safe DOM builders only — preserves all #v5-left-subbar, #v5-rail-footer & #v5-rail-quota-u1 hooks.

import {
  clearEl, createSearchSvg, createSidebarToggleSvg, createTreeActionSvg, h,
} from './dom-utils.js'
import { filterPersonalSpaceData, normalizeSearchQuery } from './space-filter.js'

export function buildDualSpaceSubbarSignature({ state, previewProj }) {
  const isPersonal = state.activeSpace === 'personal'
  const hasRepoActive = !isPersonal && Boolean(previewProj && previewProj.id)
  const isCollapsed = Boolean(state.railCollapsed)
  const swarmPosts = Number(state.swarmBoardState?.postCount || 0) || 0
  const verLabel = hasRepoActive
    ? (state.activeReadme?.projectId === previewProj.id && state.activeReadme?.version) || previewProj.latestVersion || 'v0.1'
    : ''
  const personalCount = Array.isArray(state.personalSpaceFiles) ? state.personalSpaceFiles.length : 0
  const errCount = Array.isArray(state.personalSpaceUploadErrors) ? state.personalSpaceUploadErrors.length : 0
  return {
    isPersonal,
    hasRepoActive,
    isCollapsed,
    swarmPosts,
    verLabel,
    errCount,
    sig: `${isPersonal ? 1 : 0}|${previewProj?.id || ''}|${isCollapsed ? 1 : 0}|${state.activeLeftTab || ''}|${swarmPosts}|${verLabel}|${isPersonal ? String(state.railSearchQuery || '') : ''}|${personalCount}|${errCount}`,
  }
}

export function renderDualSpaceSubbarDom({
  doc: d, subbarMountEl, state, meta,
  onToggleRail = null, onSwitchSpace = null, onSelectLeftTab = null,
}) {
  const { isPersonal, hasRepoActive, isCollapsed, swarmPosts, verLabel, errCount } = meta
  clearEl(subbarMountEl)

  const toggleBtn = h('button', {
    id: 'v5-btn-toggle-rail', type: 'button', class: `v5-tree-toggle${isCollapsed ? ' is-collapsed' : ''}`,
    'aria-expanded': String(!isCollapsed), on: { click: () => onToggleRail?.(!state.railCollapsed) },
  }, [createSidebarToggleSvg(d), h('span', { id: 'v5-rail-toggle-label', text: isCollapsed ? '展开导航栏' : '收起导航栏' }, [], d)], d)

  const spacePill = isCollapsed ? h('div', { id: 'v5-subbar-space-pill', class: 'v5-subbar-space-pill', role: 'tablist', 'aria-label': '工程仓库与个人空间切换' }, [
    h('button', { id: 'v5-subbar-space-repo', type: 'button', role: 'tab', class: `v5-subbar-sp-btn${!isPersonal ? ' is-active' : ''}`, 'aria-selected': String(!isPersonal), dataset: { spaceMode: 'repo' }, text: '工程仓库', on: { click: () => onSwitchSpace?.('repo') } }, [], d),
    h('span', { class: 'v5-subbar-sp-slash', 'aria-hidden': 'true', text: '/' }, [], d),
    h('button', { id: 'v5-subbar-space-personal', type: 'button', role: 'tab', class: `v5-subbar-sp-btn${isPersonal ? ' is-active' : ''}`, 'aria-selected': String(isPersonal), dataset: { spaceMode: 'personal' }, text: '个人空间', on: { click: () => onSwitchSpace?.('personal') } }, [], d),
  ], d) : null

  let viewSlot
  let rightSlotContent = []
  if (isPersonal) {
    viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人资料空间' }, [], d)
    const q = normalizeSearchQuery(state.railSearchQuery)
    const filtered = filterPersonalSpaceData(q)
    const infoText = q
      ? `命中 ${filtered.matchedCount} / ${filtered.totalCount} 份`
      : errCount > 0 ? `${filtered.totalCount} 已入库 · ${errCount} 失败` : `${filtered.totalCount} 份原件 · 跨项目通用`
    rightSlotContent = [h('span', { text: infoText }, [], d)]
  } else if (!hasRepoActive) {
    viewSlot = h('span', { class: 'v5-ribbon-view-label', text: '个人工作台' }, [], d)
  } else {
    const tab = state.activeLeftTab || 'brief'
    const makeTabBtn = (key, label, countBadge = null) => h('button', {
      type: 'button', role: 'tab', class: `v5-canvas-tab${tab === key ? ' is-active' : ''}`,
      'aria-selected': String(tab === key), dataset: { leftTab: key }, on: { click: () => onSelectLeftTab?.(key) },
    }, [h('span', { text: label }, [], d), countBadge ? h('span', { class: 'v5-canvas-tab-cnt', text: String(countBadge) }, [], d) : null], d)
    viewSlot = h('div', { class: 'v5-canvas-tabs', role: 'tablist', 'aria-label': '工程画布视图' }, [
      makeTabBtn('brief', '项目简报'), makeTabBtn('doc', '主文档'), makeTabBtn('swarm', '专家白板', swarmPosts > 0 ? swarmPosts : null),
    ], d)
    rightSlotContent = [h('button', {
      id: 'v5-subbar-ver-chip', type: 'button', class: `v5-subbar-ver-chip${tab === 'versions' ? ' is-active' : ''}`,
      text: `${verLabel} · 版本记录`, on: { click: () => onSelectLeftTab?.('versions') },
    }, [], d)]
  }

  subbarMountEl.appendChild(h('div', { id: 'v5-left-subbar', class: 'v5-pane-ribbon' }, [
    h('div', { class: 'v5-canvas-ribbon-left' }, [toggleBtn, spacePill, h('span', { class: 'v5-rib-sep', 'aria-hidden': 'true' }, [], d), viewSlot], d),
    h('div', { class: 'v5-canvas-ribbon-right' }, rightSlotContent, d),
  ], d))
}

export function renderZeroMatchRail(d, rawQuery, inPersonal, { onSwitchSpace = null, onSearchChange = null } = {}) {
  return h('div', { class: 'v5-rail-empty-search', id: 'v5-rail-empty-search' }, [
    createSearchSvg('v5-rail-empty-ico', d),
    h('p', { class: 'v5-rail-empty-title', text: `未找到「${rawQuery}」` }, [], d),
    h('p', { class: 'v5-rail-empty-sub', text: inPersonal ? '当前在「个人空间」中检索' : '当前在「工程仓库」中检索' }, [], d),
    h('div', { class: 'v5-rail-empty-links' }, [
      h('button', { type: 'button', class: 'v5-rail-empty-link', text: inPersonal ? '在工程仓库中检索 →' : '在个人空间中检索 →', on: { click: () => onSwitchSpace?.(inPersonal ? 'repo' : 'personal') } }, [], d),
      h('button', { type: 'button', class: 'v5-rail-empty-link is-muted', text: '清空筛选条件', on: { click: () => onSearchChange?.('') } }, [], d),
    ], d),
  ], d)
}

export function renderRailFooterParts(d, {
  state, u1, isPersonal, hasActiveRepo, dndSelection, treeCrud = null, onOpenBillingModal = null,
}) {
  const selectedSet = state.treeSelectedIds instanceof Set ? state.treeSelectedIds : new Set()
  const selCount = !isPersonal && hasActiveRepo ? selectedSet.size : 0
  const trashCount = Math.max(0, Number(state.previewTrashCount || 0) || 0)
  const toneClass = u1.tone === 'zero' ? ' is-zero' : u1.tone === 'low' ? ' is-low' : ''

  const quotaMicroBarEl = h('button', {
    id: 'v5-rail-quota-u1', type: 'button', class: 'v5-rail-quota-u1', dataset: { quotaTone: u1.tone },
    title: '点击打开套餐与透明用量弹窗', 'aria-label': `${u1.label} ${u1.valText}，点击查看套餐与透明用量`,
    on: { click: () => onOpenBillingModal?.() },
  }, [
    h('div', { class: 'v5-rq-top' }, [h('span', { class: 'v5-rq-lbl', text: u1.label }, [], d), h('span', { id: 'v5-rail-u1-val', class: `v5-rq-val${toneClass}`, text: u1.valText }, [], d)], d),
    h('div', { class: 'v5-rq-track', 'aria-hidden': 'true' }, [h('div', { id: 'v5-rail-u1-fill', class: `v5-rq-fill${toneClass}`, style: { width: `${Math.max(0, Math.min(100, u1.fillPct))}%` } }, [], d)], d),
  ], d)

  let crudFooterRow = null
  if (!isPersonal && hasActiveRepo) {
    crudFooterRow = selCount > 0
      ? h('div', { id: 'v5-rail-batch-bar', class: 'v5-batch-bar', dataset: { testid: 'batch-action-bar' } }, [
          h('div', { class: 'v5-batch-bar-top' }, [
            h('span', { class: 'v5-batch-count', dataset: { testid: 'batch-selected-count' }, text: `已选 ${selCount} 项` }, [], d),
            h('button', { type: 'button', class: 'v5-batch-select-all', text: '全选可见', on: { click: () => dndSelection.selectAllVisible() } }, [], d),
          ], d),
          h('div', { class: 'v5-batch-actions' }, [
            h('button', { type: 'button', class: 'v5-batch-btn', dataset: { testid: 'batch-move-btn' }, on: { click: () => treeCrud?.openMoveDialogForKeys?.(Array.from(selectedSet)) } }, [createTreeActionSvg('move', 12, d), h('span', { text: '移动' }, [], d)], d),
            h('button', { type: 'button', class: 'v5-batch-btn is-danger', dataset: { testid: 'batch-delete-btn' }, on: { click: () => treeCrud?.requestSoftDelete?.(Array.from(selectedSet)) } }, [createTreeActionSvg('trash', 12, d), h('span', { text: '移至回收站' }, [], d)], d),
            h('button', { type: 'button', class: 'v5-batch-btn', dataset: { testid: 'batch-cancel-btn' }, text: '取消', on: { click: () => dndSelection.clearSelection() } }, [], d),
          ], d),
        ], d)
      : h('button', {
          id: 'v5-rail-trash-trigger', type: 'button', class: `v5-trash-trigger${trashCount > 0 ? ' has-items' : ''}`,
          dataset: { testid: 'trash-trigger' }, on: { click: () => treeCrud?.openTrashModal?.() },
        }, [
          h('span', { class: 'v5-trash-trigger-left' }, [createTreeActionSvg('trash', 13, d), h('span', { text: '最近删除' }, [], d)], d),
          h('span', { class: 'v5-trash-badge', dataset: { testid: 'trash-count' }, text: String(trashCount) }, [], d),
        ], d)
  }

  const crudFooterEl = crudFooterRow ? h('div', { id: 'v5-rail-footer', class: 'v5-rail-footer' }, [h('div', { dataset: { role: 'rail-drag-stack-slot' } }, [], d), crudFooterRow], d) : null
  return { crudFooterEl, quotaMicroBarEl }
}
