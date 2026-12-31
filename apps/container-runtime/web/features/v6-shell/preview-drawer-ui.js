// Pure DOM chrome & archive list builders for Right Slide-Over Drawer (`v6-shell/preview-drawer-ui.js`).

import { clearEl, formatRelativeTimeZh, h } from '../v5-shell/dom-utils.js'
import { createV6Icon, v6Btn } from './icons.js'

export function renderDrawerHeadInto(headEl, d, {
  activeTab, archivedCount, pinned, presentation = 'drawer',
  onSelectTab, onTogglePin, onExpandFull, onClose,
}) {
  clearEl(headEl)
  const isLightModal = presentation === 'light-modal'
  const isFullEditor = presentation === 'full'
  const tab = (id, key, text) => v6Btn({
    id, role: 'tab', class: `v6-drawer-tab${activeTab === key ? ' is-active' : ''}`,
    'aria-selected': String(activeTab === key), text, on: { click: () => onSelectTab(key) },
  }, [], d)
  headEl.append(...[
    isFullEditor
      ? v6Btn({ id: 'v6-drawer-back-space', class: 'v6-drawer-action-btn', on: { click: onClose } }, [
          createV6Icon('back', 16, '', d), h('span', { text: '返回' }, [], d),
        ], d)
      : null,
    h('div', { class: 'v6-drawer-tabs', role: 'tablist' }, [
      tab('v6-drawer-tab-current', 'current', isLightModal ? '轻浮窗预览' : '当前主稿'),
      tab('v6-drawer-tab-history', 'history', archivedCount > 0 ? `历史归档 (${archivedCount})` : '历史归档'),
    ], d),
    isLightModal && onExpandFull
      ? v6Btn({ id: 'v6-drawer-expand-full', class: 'v6-drawer-action-btn', on: { click: onExpandFull } }, [
          createV6Icon('maximize', 15, '', d), h('span', { text: '打开完整版' }, [], d),
        ], d)
      : null,
    !isLightModal
      ? v6Btn({ id: 'v6-drawer-pin', class: `v6-drawer-pin-btn${pinned ? ' is-pinned' : ''}`, 'aria-pressed': String(pinned), on: { click: onTogglePin } }, [
          createV6Icon('pin', 15, '', d), h('span', { text: pinned ? '取消分屏' : '钉住分屏' }, [], d),
        ], d)
      : null,
    v6Btn({ id: 'v6-drawer-close', class: 'v6-icon-btn', 'aria-label': isLightModal ? '关闭预览浮窗' : '关闭预览抽屉', title: '关闭 (Esc)', on: { click: onClose } }, [
      createV6Icon('close', 18, '', d),
    ], d),
  ].filter(Boolean))
}

export function renderDrawerToolsInto(toolsEl, d, { docLabel, viewMode, onOpenFilePicker, onSelectMode }) {
  clearEl(toolsEl)
  const picker = v6Btn({
    id: 'v6-drawer-file-picker', class: 'v6-drawer-file-btn', title: docLabel,
    on: { click: (e) => { e?.stopPropagation?.(); onOpenFilePicker?.(picker) } },
  }, [createV6Icon('files', 16, 'v6-ico-doc', d), h('span', { class: 'v6-drawer-file-name', text: docLabel }, [], d), createV6Icon('down', 14, '', d)], d)
  const modeBtn = (id, key, text) => v6Btn({ id, class: 'v6-seg-btn', 'aria-pressed': String(viewMode === key), text, on: { click: () => onSelectMode(key) } }, [], d)
  toolsEl.append(
    picker,
    h('div', { class: `v6-segments v6-drawer-mode-seg${viewMode === 'compare' ? ' is-second' : ''}`, role: 'group' }, [
      modeBtn('v6-drawer-mode-read', 'read', '阅读'),
      modeBtn('v6-drawer-mode-compare', 'compare', '变更对比'),
    ], d),
  )
}

export function renderDrawerArchivePaneInto(archivePaneEl, d, { archivedFiles, onSelectArchivedFile }) {
  clearEl(archivePaneEl)
  archivePaneEl.append(
    h('h3', { class: 'v6-popover-title', text: '历史归档文件' }, [], d),
    h('p', { class: 'v6-popover-sub', text: `共隔离 ${archivedFiles.length} 份历史归档，点击立即预览` }, [], d),
    ...archivedFiles.map((f) => v6Btn({
      class: 'v6-archive-item', dataset: { drawerArchiveFileId: f.id }, on: { click: () => onSelectArchivedFile(f) },
    }, [
      createV6Icon('files', 15, '', d),
      h('span', { class: 'v6-nav-label', text: f.filename || f.path || f.id }, [], d),
      h('span', { class: 'v6-archive-item-time', text: formatRelativeTimeZh(f.updatedAt || f.createdAt) || '归档' }, [], d),
    ], d)),
  )
}
