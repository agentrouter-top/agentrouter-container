// Pure Porcelain Cross-Project Notification Popover (328px) for V5 Topbar.
// Safe DOM builders only (h / textContent), pure solid porcelain surface.

import {
  markAllCrossProjectNotificationsRead,
  markCrossProjectNotificationRead,
  state,
} from '../../modules/state.js'
import { clearEl, formatRelativeTimeZh, h, resolveDoc } from './dom-utils.js'

export function renderNotifyPopoverInto(
  hostEl,
  {
    doc = null,
    onClose = null,
    onRefresh = null,
    onSwitchPreviewProject = null,
  } = {},
) {
  const d = resolveDoc(doc)
  if (!d || !hostEl) return null
  clearEl(hostEl)

  const list = Array.isArray(state.crossProjectNotifications) ? state.crossProjectNotifications : []
  const hasUnread = list.some((n) => n && !n.read)

  const headEl = h('div', { class: 'v5-np-head' }, [
    h('span', { class: 'v5-np-title', text: '跨项目动态' }, [], d),
    hasUnread
      ? h('button', {
          id: 'v5-btn-notify-mark-all',
          type: 'button',
          class: 'v5-np-mark-read',
          text: '全部已读',
          on: {
            click: () => {
              markAllCrossProjectNotificationsRead()
              onRefresh?.()
            },
          },
        }, [], d)
      : null,
  ], d)

  const listBody = list.length === 0
    ? h('div', { class: 'v5-np-empty' }, [
        h('p', { class: 'v5-np-empty-title', text: '暂无后台完成动态' }, [], d),
        h('p', { class: 'v5-np-empty-sub', text: '当你浏览其他工程仓库或个人空间时，后台完成的任务会在此静默汇总。' }, [], d),
      ], d)
    : h('div', { class: 'v5-np-list' }, list.slice(0, 12).map((item) => h('div', {
        class: `v5-np-item${item.read ? '' : ' is-unread'}`,
        dataset: { notifId: item.id, unread: item.read ? '0' : '1' },
      }, [
        h('span', { class: 'v5-np-ind', 'aria-hidden': 'true' }, [], d),
        h('div', { class: 'v5-np-content' }, [
          h('div', { class: 'v5-np-row-top' }, [
            h('span', { class: 'v5-np-proj', text: item.projectTitle || '后台工程' }, [], d),
            h('span', { class: 'v5-np-time', text: formatRelativeTimeZh(item.createdAt) || '刚刚' }, [], d),
          ], d),
          h('p', { class: 'v5-np-msg', text: item.summary || '后台任务已完成' }, [], d),
          h('div', { class: 'v5-np-link-row' }, [
            h('button', {
              type: 'button',
              class: 'v5-np-link',
              text: item.targetView === 'doc' ? '查看成稿 →' : '查看工程 →',
              on: {
                click: () => {
                  markCrossProjectNotificationRead(item.id)
                  onClose?.()
                  onSwitchPreviewProject?.(item.projectId, {
                    tab: item.targetView || 'brief',
                    fileId: item.targetFileId || null,
                  })
                },
              },
            }, [], d),
          ], d),
        ], d),
      ], d)), d)

  const popover = h('aside', {
    id: 'v5-notify-popover',
    class: 'v5-notify-popover',
    role: 'dialog',
    'aria-label': '跨项目后台通知',
    on: { click: (e) => e.stopPropagation?.() },
  }, [
    headEl,
    listBody,
    h('div', { class: 'v5-np-foot', text: '仅在后台长任务完成或需确认时静默提醒，不打断当前输入' }, [], d),
  ], d)

  hostEl.appendChild(popover)
  return popover
}
