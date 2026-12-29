// Slide-over live team board drawer renderer (pure DOM createElement + textContent only).

import {
  TEAM_BOARD_ROSTER_STATE_META,
  TEAM_BOARD_TAG_META,
  formatBoardTime,
  makeEl,
} from './constants-and-labels.js'
import { deriveTeamBoardModel } from './model-deriver.js'

function renderPostCard(post) {
  const tagMeta = TEAM_BOARD_TAG_META[post.tag] || TEAM_BOARD_TAG_META.update
  const card = makeEl('article', `tb-post-card is-tag-${tagMeta.tone}`)
  card.dataset.postSeq = String(post.seq || 0)
  card.dataset.postTag = post.tag

  const head = makeEl('div', 'tb-post-head')

  const route = makeEl('div', 'tb-post-route')
  const fromChip = makeEl('span', 'tb-post-sender', post.fromLabel)
  route.appendChild(fromChip)

  if (post.toLabels && post.toLabels.length > 0) {
    const arrow = makeEl('span', 'tb-post-arrow', '→')
    arrow.setAttribute('aria-hidden', 'true')
    route.appendChild(arrow)
    const recipients = makeEl(
      'span',
      'tb-post-recipients',
      post.toLabels.map((lbl) => `@${lbl}`).join(' '),
    )
    route.appendChild(recipients)
  }

  const meta = makeEl('div', 'tb-post-meta')
  meta.appendChild(makeEl('span', `tb-tag-badge is-${tagMeta.tone}`, tagMeta.label))
  const timeStr = formatBoardTime(post.timestamp)
  if (timeStr) {
    meta.appendChild(makeEl('time', 'tb-post-time', timeStr))
  }

  head.append(route, meta)
  const body = makeEl('p', 'tb-post-summary', post.summary)
  card.append(head, body)
  return card
}

export function renderTeamBoardDrawer(
  hostEl,
  model,
  {
    open = false,
    activeFilter = 'all',
    onClose,
    onSelectFilter,
  } = {},
) {
  if (!hostEl) return false
  if (!open) {
    hostEl.classList.add('hidden')
    hostEl.replaceChildren()
    return false
  }

  const safeModel = model || deriveTeamBoardModel()
  hostEl.classList.remove('hidden')
  hostEl.replaceChildren()

  const backdrop = makeEl('div', 'tb-drawer-backdrop')
  backdrop.addEventListener('click', () => onClose?.())

  const panel = makeEl('aside', 'tb-drawer')
  panel.id = 'team-board-drawer'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '实时团队协同看板')

  // Header: Mode badge + Goal + Close button
  const header = makeEl('header', 'tb-drawer-head')
  const headMain = makeEl('div', 'tb-drawer-head-main')
  const badgeRow = makeEl('div', 'tb-drawer-badge-row')

  const modeBadge = makeEl(
    'span',
    `tb-mode-badge${safeModel.mode === 'swarm' ? ' is-swarm' : ' is-teamwork'}`,
    safeModel.mode === 'swarm' ? '专家团作战' : '标准协同',
  )
  const liveBadge = makeEl(
    'span',
    `tb-live-state${safeModel.active ? ' is-active' : ' is-settled'}`,
    safeModel.active ? '实时推进中' : '阶段已同步',
  )
  badgeRow.append(modeBadge, liveBadge)

  const goalTitle = makeEl('h3', 'tb-goal-title', safeModel.goalTitle)
  headMain.append(badgeRow, goalTitle)
  if (safeModel.goalLine) {
    headMain.appendChild(makeEl('p', 'tb-goal-line', safeModel.goalLine))
  }

  const closeBtn = makeEl('button', 'tb-drawer-close', '×')
  closeBtn.type = 'button'
  closeBtn.id = 'btn-team-board-close'
  closeBtn.setAttribute('aria-label', '关闭实时协同看板')
  closeBtn.addEventListener('click', () => onClose?.())

  header.append(headMain, closeBtn)
  panel.appendChild(header)

  // Compact Thread Progress Pills
  if (safeModel.threads.length > 0) {
    const threadsSection = makeEl('section', 'tb-section tb-threads-section')
    threadsSection.setAttribute('aria-label', '并行进度')
    const threadsGrid = makeEl('div', 'tb-threads-grid')

    for (const thread of safeModel.threads) {
      const pill = makeEl(
        'div',
        `tb-thread-pill${thread.progress >= 100 ? ' is-complete' : ''}`,
      )
      pill.dataset.threadId = thread.id
      const top = makeEl('div', 'tb-thread-top')
      top.append(
        makeEl('span', 'tb-thread-title', thread.title),
        makeEl('span', 'tb-thread-pct', `${thread.progress}%`),
      )
      const track = makeEl('div', 'tb-thread-bar-track')
      const fill = makeEl('div', 'tb-thread-bar-fill')
      fill.style.width = `${thread.progress}%`
      track.appendChild(fill)
      pill.append(top, track)
      threadsGrid.appendChild(pill)
    }

    threadsSection.appendChild(threadsGrid)
    panel.appendChild(threadsSection)
  }

  // Live Roster Status Dots
  if (safeModel.roster.length > 0) {
    const rosterSection = makeEl('section', 'tb-section tb-roster-section')
    rosterSection.setAttribute('aria-label', '在线专才状态')
    const rosterHead = makeEl('div', 'tb-section-label', `专才席位 (${safeModel.roster.length})`)
    const rosterList = makeEl('div', 'tb-roster-list')

    for (const member of safeModel.roster) {
      const meta = TEAM_BOARD_ROSTER_STATE_META[member.state] || TEAM_BOARD_ROSTER_STATE_META.waiting
      const chip = makeEl('div', `tb-roster-chip ${meta.className}`)
      chip.dataset.memberName = member.name
      chip.dataset.memberState = member.state

      const dot = makeEl('span', `tb-roster-dot ${meta.className}`)
      dot.setAttribute('aria-hidden', 'true')
      if (member.state === 'done') {
        dot.textContent = '✓'
      }
      chip.append(
        dot,
        makeEl('span', 'tb-roster-name', member.label),
        makeEl('span', 'tb-roster-state', meta.label),
      )
      rosterList.appendChild(chip)
    }

    rosterSection.append(rosterHead, rosterList)
    panel.appendChild(rosterSection)
  }

  // Live Post Conversation Feed
  const feedSection = makeEl('section', 'tb-feed-section')
  feedSection.setAttribute('aria-label', '专才交流动态')

  const feedHead = makeEl('div', 'tb-feed-head')
  feedHead.appendChild(
    makeEl('span', 'tb-section-label', `交流动态 (${safeModel.posts.length})`),
  )

  if (safeModel.posts.length >= 4 && typeof onSelectFilter === 'function') {
    const filters = [
      { id: 'all', label: '全部' },
      { id: 'handoff', label: '交接' },
      { id: 'qa', label: '挑刺与验收' },
    ]
    const filterBar = makeEl('div', 'tb-feed-filters')
    for (const f of filters) {
      const btn = makeEl(
        'button',
        `tb-filter-btn${activeFilter === f.id ? ' is-active' : ''}`,
        f.label,
      )
      btn.type = 'button'
      btn.dataset.filter = f.id
      btn.addEventListener('click', () => onSelectFilter(f.id))
      filterBar.appendChild(btn)
    }
    feedHead.appendChild(filterBar)
  }
  feedSection.appendChild(feedHead)

  const filteredPosts = safeModel.posts.filter((p) => {
    if (activeFilter === 'handoff') return p.tag === 'handoff'
    if (activeFilter === 'qa') {
      return p.tag === 'challenge' || p.tag === 'fix' || p.tag === 'verified'
    }
    return true
  })

  const feedList = makeEl('div', 'tb-feed-list')
  if (filteredPosts.length === 0) {
    feedList.appendChild(
      makeEl(
        'div',
        'tb-feed-empty',
        safeModel.active
          ? '专才正在整理首轮上下文，最新协作交流将实时呈现在此处…'
          : '暂无符合筛选条件的协作交流记录。',
      ),
    )
  } else {
    // Show newest posts at the top so the user sees live momentum immediately without scrolling
    for (let i = filteredPosts.length - 1; i >= 0; i -= 1) {
      feedList.appendChild(renderPostCard(filteredPosts[i]))
    }
  }

  feedSection.appendChild(feedList)
  panel.appendChild(feedSection)

  hostEl.append(backdrop, panel)
  return true
}
