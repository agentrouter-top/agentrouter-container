// Page 1: Flat WeChat Conversation List, Space Overview, Mine Profile & 3-Tab Bottom Bar.
// Pixel-faithful to astra-v2-05-mobile-home.png using pure DOM composition (zero innerHTML).

import { createAssistantBadge, formatTimeLabel, h, svgIcon } from './mobile-sheets.js'

const SPACE_GLYPHS = ['package', 'chart', 'notes', 'shield', 'clock']
const HOME_TABS = [
  ['messages', 'chat', '消息'],
  ['spaces', 'grid', '空间'],
  ['mine', 'person', '我的'],
]

function pickProjectGlyph(project, idx) {
  const text = `${project?.title || ''} ${project?.category || ''}`.toLowerCase()
  if (/财|预算|报|表|数据|q[1-4]/.test(text)) return 'chart'
  if (/周报|纪要|会议|文档|方案/.test(text)) return 'notes'
  if (/资质|合规|核验|安全|审核/.test(text)) return 'shield'
  if (/工期|进度|排期|日程|周期/.test(text)) return 'clock'
  return SPACE_GLYPHS[idx % SPACE_GLYPHS.length]
}

function getUserInitial(me) {
  const name = String(me?.displayName || me?.name || me?.email || '').trim()
  return name ? Array.from(name)[0].toUpperCase() : '我'
}

export function createMobileListView({
  doc,
  onSelectThread,
  onSelectSpace,
  onNewChat,
  onChangeTab,
  onOpenVault,
  onOpenBilling,
  onOpenWechatBind,
  onOpenAccount,
}) {
  let searchOpen = false
  let searchQuery = ''
  let lastSnap = null

  const rootEl = h(doc, 'div', { className: 'v6m-page v6m-page-list', dataset: { page: 'list' } })
  const headerEl = h(doc, 'header', { className: 'v6m-header v6m-home-header' })
  const mainEl = h(doc, 'main', { className: 'v6m-list-main' })
  const tabsEl = h(doc, 'nav', { className: 'v6m-tabbar', 'aria-label': '主导航' })
  rootEl.append(headerEl, mainEl, tabsEl)

  function renderHeader(snap) {
    const tab = snap.homeTab || 'messages'
    if (searchOpen && tab !== 'mine') {
      const input = h(doc, 'input', {
        type: 'search',
        className: 'v6m-search-input',
        placeholder: '搜索',
        value: searchQuery,
        'aria-label': '搜索会话',
        on: {
          input: (evt) => {
            searchQuery = String(evt?.target?.value || '')
            renderBody(lastSnap || snap)
          },
        },
      })
      const searchBox = h(doc, 'label', { className: 'v6m-inbox-search' }, [svgIcon(doc, 'search', 18), input])
      const cancelBtn = h(doc, 'button', {
        type: 'button',
        className: 'v6m-search-cancel',
        text: '取消',
        on: {
          click: () => {
            searchOpen = false
            searchQuery = ''
            render(lastSnap || snap)
          },
        },
      })
      headerEl.replaceChildren(searchBox, cancelBtn)
      input.focus?.()
      return
    }

    const brandName = String(snap.brandName || 'AgentRouter')
    const heading = tab === 'spaces' ? '空间' : tab === 'mine' ? '我的' : brandName
    const titleEl = h(doc, 'strong', { className: 'v6m-home-brand', text: heading })
    if (tab === 'mine') {
      headerEl.replaceChildren(titleEl)
      return
    }
    const tools = h(doc, 'div', { className: 'v6m-hub-tools' }, [
      h(doc, 'button', {
        type: 'button',
        className: 'v6m-tool-btn',
        dataset: { action: 'search' },
        'aria-label': '搜索',
        title: '搜索',
        on: {
          click: () => {
            searchOpen = true
            renderHeader(lastSnap || snap)
          },
        },
      }, svgIcon(doc, 'search', 22)),
      h(doc, 'button', {
        type: 'button',
        className: 'v6m-tool-btn',
        dataset: { action: 'new-chat' },
        'aria-label': '新对话',
        title: '新对话',
        on: { click: () => onNewChat?.() },
      }, svgIcon(doc, 'plus', 25)),
    ])
    headerEl.replaceChildren(titleEl, tools)
  }

  function buildPinnedChiefRow(snap) {
    const timeText = formatTimeLabel(snap.chiefUpdatedAt) || ''
    return h(doc, 'button', {
      type: 'button',
      className: 'v6m-inbox-row is-pinned',
      dataset: { threadId: '__chief__' },
      on: { click: () => onSelectThread?.('__chief__') },
    }, [
      createAssistantBadge(doc),
      h(doc, 'span', { className: 'v6m-inbox-text' }, [
        h(doc, 'strong', { text: '主助理' }),
        h(doc, 'small', { text: String(snap.chiefPreview || '随时聊 · 跨空间统筹') }),
      ]),
      h(doc, 'span', { className: 'v6m-inbox-end' }, [
        timeText ? h(doc, 'time', { text: timeText }) : null,
        svgIcon(doc, 'pin', 14),
      ]),
    ])
  }

  function buildProjectRow(project, idx, { overview = false, activeRunningCount = 0, isUnread = false } = {}) {
    const title = String(project.title || '未命名空间')
    const previewText = String(project.latestMessage || project.summary || project.description || '点击进入空间对话')
    const timeText = formatTimeLabel(project.updatedAt || project.lastEventAt || project.createdAt)
    const runCount = Math.max(0, Number(project.runningTasksCount || activeRunningCount || 0))
    const glyph = pickProjectGlyph(project, idx)

    const previewEl = h(doc, 'small', { className: 'v6m-inbox-preview' })
    if (!overview && runCount > 0) {
      previewEl.appendChild(h(doc, 'em', { className: 'v6m-running-tag', text: `[${runCount}项后台运行中] ` }))
    }
    previewEl.appendChild(doc.createTextNode(previewText))

    const endChildren = overview
      ? [svgIcon(doc, 'right', 16)]
      : [
          timeText ? h(doc, 'time', { text: timeText }) : null,
          isUnread ? h(doc, 'i', { className: 'v6m-unread-dot', 'aria-label': '未读' }) : null,
        ]

    return h(doc, 'button', {
      type: 'button',
      className: `v6m-inbox-row${idx === 0 ? ' is-featured' : ''}${isUnread ? ' has-unread' : ''}`,
      dataset: { threadId: String(project.id || `proj-${idx}`) },
      on: { click: () => (overview ? onSelectSpace?.(project) : onSelectThread?.(project.id)) },
    }, [
      h(doc, 'span', { className: 'v6m-thread-icon', 'aria-hidden': 'true' }, svgIcon(doc, glyph, 24)),
      h(doc, 'span', { className: 'v6m-inbox-text' }, [
        h(doc, 'strong', { text: title }),
        previewEl,
      ]),
      h(doc, 'span', { className: 'v6m-inbox-end' }, endChildren),
    ])
  }

  function buildMineBody(snap) {
    const me = snap.me || {}
    const displayName = String(me.displayName || me.name || me.email || (me.authenticated ? '已登录用户' : '访客账户'))
    const subtitle = me.authenticated
      ? String(me.email || `${snap.brandName || 'AgentRouter'} 账户`)
      : '点击登录或绑定账户'
    const balanceText = snap.balanceSummary || '查看月卡、余额与算力额度'
    const wechatStatus = me.wechatBound ? '已绑定 · 实时推送进度' : '扫码绑定，手机微信接收交付通知'
    const vaultCount = (snap.vaultItems?.length || 0) + (snap.personalFiles?.length || 0)

    const makeRow = (glyph, label, sub, action, handler, dataset = {}) => h(doc, 'button', {
      type: 'button',
      className: 'v6m-account-row',
      dataset: { action, ...dataset },
      on: { click: () => handler?.() },
    }, [
      h(doc, 'span', { className: 'v6m-account-icon', 'aria-hidden': 'true' }, svgIcon(doc, glyph, 21)),
      h(doc, 'span', { className: 'v6m-account-copy' }, [
        h(doc, 'strong', { text: label }),
        sub ? h(doc, 'small', { text: sub }) : null,
      ]),
      svgIcon(doc, 'right', 16),
    ])

    const profileRow = h(doc, 'button', {
      type: 'button',
      className: 'v6m-account-row is-profile',
      dataset: { action: 'account' },
      on: { click: () => onOpenAccount?.() },
    }, [
      h(doc, 'span', { className: 'v6m-avatar', text: getUserInitial(me) }),
      h(doc, 'span', { className: 'v6m-account-copy' }, [
        h(doc, 'strong', { text: displayName }),
        h(doc, 'small', { text: subtitle }),
      ]),
      svgIcon(doc, 'right', 16),
    ])

    return [
      profileRow,
      makeRow('layers', '共享记忆与资产库', vaultCount > 0 ? `${vaultCount} 项跨空间共享资产` : '主助理与所有空间共享', 'vault', onOpenVault),
      makeRow('wallet', '额度与账单计费', balanceText, 'billing', onOpenBilling),
      makeRow('chat', '微信绑定与消息通知', wechatStatus, 'wechat-bind', onOpenWechatBind),
    ]
  }

  function renderBody(snap) {
    const tab = snap.homeTab || 'messages'
    if (tab === 'mine') {
      mainEl.replaceChildren(...buildMineBody(snap))
      return
    }
    const q = searchQuery.trim().toLowerCase()
    const overview = tab === 'spaces'
    const projects = Array.isArray(snap.projects) ? snap.projects : []
    const rows = []

    if (!overview) {
      const chiefMatches = !q || '主助理 随时聊 跨空间统筹'.includes(q) || String(snap.chiefPreview || '').toLowerCase().includes(q)
      if (chiefMatches) rows.push(buildPinnedChiefRow(snap))
    }

    projects.forEach((p, idx) => {
      if (!p || p.archivedAt) return
      const haystack = `${p.title || ''} ${p.latestMessage || ''} ${p.summary || ''}`.toLowerCase()
      if (q && !haystack.includes(q)) return
      const isCurrentActive = snap.activeProjectId && p.id === snap.activeProjectId
      const activeRunCount = isCurrentActive ? (snap.runningTasks?.length || 0) : 0
      const isUnread = Boolean(snap.unreadProjectIds?.has?.(p.id) || p.unreadCount > 0 || p.hasUnread)
      rows.push(buildProjectRow(p, idx, { overview, activeRunningCount: activeRunCount, isUnread }))
    })

    if (rows.length === 0) {
      const emptyText = q ? '未找到相关会话' : overview ? '暂无空间，点击右上角「+」开始新对话' : '点击右上角「+」随时开始对话'
      rows.push(h(doc, 'p', { className: 'v6m-empty-state', text: emptyText }))
    }
    mainEl.replaceChildren(...rows)
  }

  function renderTabs(snap) {
    const activeTab = snap.homeTab || 'messages'
    const btns = HOME_TABS.map(([key, glyph, label]) => h(doc, 'button', {
      type: 'button',
      className: `v6m-tab-btn${activeTab === key ? ' is-active' : ''}`,
      dataset: { tab: key },
      'aria-pressed': String(activeTab === key),
      on: {
        click: () => {
          searchOpen = false
          searchQuery = ''
          onChangeTab?.(key)
        },
      },
    }, [svgIcon(doc, glyph, 23), h(doc, 'span', { text: label })]))
    tabsEl.replaceChildren(...btns)
  }

  function render(snap) {
    lastSnap = snap
    renderHeader(snap)
    renderBody(snap)
    renderTabs(snap)
  }

  return {
    el: rootEl,
    render,
    setVisible: (visible) => { rootEl.hidden = !visible },
    closeSearch: () => { searchOpen = false; searchQuery = '' },
    destroy: () => rootEl.remove(),
  }
}
