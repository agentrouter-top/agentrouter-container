// XuZhang V5 Hybrid Swarm Board — Pure Safe DOM Renderer.
// Strictly document.createElement / createElementNS / createTextNode / textContent ONLY.
// ZERO raw HTML string sinks, ZERO hardcoded fake posts.

import { selectVisiblePosts, tokenizeSwarmText } from './model.js'

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function createEmptyMotifSvg() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('class', 'v5-swarm-empty-svg')
  svg.setAttribute('viewBox', '0 0 96 52')
  svg.setAttribute('aria-hidden', 'true')

  const lineA = document.createElementNS(ns, 'line')
  lineA.setAttribute('x1', '22')
  lineA.setAttribute('y1', '34')
  lineA.setAttribute('x2', '48')
  lineA.setAttribute('y2', '16')
  lineA.setAttribute('stroke', '#DCD6EE')
  lineA.setAttribute('stroke-width', '1.35')
  lineA.setAttribute('stroke-dasharray', '3 3')

  const lineB = document.createElementNS(ns, 'line')
  lineB.setAttribute('x1', '48')
  lineB.setAttribute('y1', '16')
  lineB.setAttribute('x2', '74')
  lineB.setAttribute('y2', '34')
  lineB.setAttribute('stroke', '#DCD6EE')
  lineB.setAttribute('stroke-width', '1.35')
  lineB.setAttribute('stroke-dasharray', '3 3')

  const lineC = document.createElementNS(ns, 'line')
  lineC.setAttribute('x1', '22')
  lineC.setAttribute('y1', '34')
  lineC.setAttribute('x2', '74')
  lineC.setAttribute('y2', '34')
  lineC.setAttribute('stroke', '#EAE7F3')
  lineC.setAttribute('stroke-width', '1.25')

  const makeCircle = (cx, cy, r, fill, stroke) => {
    const c = document.createElementNS(ns, 'circle')
    c.setAttribute('cx', String(cx))
    c.setAttribute('cy', String(cy))
    c.setAttribute('r', String(r))
    c.setAttribute('fill', fill)
    c.setAttribute('stroke', stroke)
    c.setAttribute('stroke-width', '1.5')
    return c
  }

  svg.append(
    lineA,
    lineB,
    lineC,
    makeCircle(48, 16, 6, '#F5F3FA', '#5B4D96'),
    makeCircle(22, 34, 4.5, '#FFFFFF', '#9893AA'),
    makeCircle(74, 34, 4.5, '#FFFFFF', '#9893AA'),
  )
  return svg
}

function appendTokens(container, tokens, { onJumpDoc } = {}) {
  for (const tk of tokens) {
    if (!tk || !tk.text) continue
    if (tk.type === 'mention') {
      container.appendChild(el('span', 'v5-sw-tk-at', tk.text))
    } else if (tk.type === 'pass') {
      container.appendChild(el('span', 'v5-sw-tk-pass', tk.text))
    } else if (tk.type === 'done') {
      container.appendChild(el('span', 'v5-sw-tk-done', tk.text))
    } else if (tk.type === 'warn') {
      container.appendChild(el('span', 'v5-sw-tk-warn', tk.text))
    } else if (tk.type === 'doc_link' && tk.jump) {
      const btn = el('button', 'v5-sw-tk-link', tk.text)
      btn.type = 'button'
      btn.dataset.v5SwarmJump = 'true'
      if (tk.jump.basename) btn.dataset.jumpBasename = tk.jump.basename
      if (tk.jump.section) btn.dataset.jumpSection = tk.jump.section
      if (tk.jump.page) btn.dataset.jumpPage = String(tk.jump.page)
      btn.addEventListener('click', (evt) => {
        evt.stopPropagation()
        onJumpDoc?.(tk.jump)
      })
      container.appendChild(btn)
    } else {
      container.appendChild(document.createTextNode(tk.text))
    }
  }
}

function buildMessageTagBadge(tag) {
  if (tag === 'done') return el('span', 'v5-sw-tk-done', '✓ done')
  if (tag === 'pass') return el('span', 'v5-sw-tk-pass', '**PASS**')
  if (tag === 'stall') return el('span', 'v5-sw-tk-warn', '[stall]')
  if (tag === 'challenge') return el('span', 'v5-sw-tk-warn', '[challenge]')
  if (tag === 'fix') return el('span', 'v5-sw-tk-done', '[fix]')
  if (tag === 'handoff') return el('span', 'v5-sw-tk-at', '[handoff]')
  return null
}

function rosterStatusVisual(status) {
  if (status === 'working') {
    return { glyphClass: 'is-work', stateClass: 'is-work', label: '● working' }
  }
  if (status === 'done') {
    return { glyphClass: 'is-done', stateClass: 'is-done', label: '✓ done' }
  }
  if (status === 'error') {
    return { glyphClass: 'is-error', stateClass: 'is-error', label: '✕ error' }
  }
  if (status === 'stopped') {
    return { glyphClass: 'is-stopped', stateClass: 'is-wait', label: '○ stopped' }
  }
  return { glyphClass: 'is-wait', stateClass: 'is-wait', label: '○ waiting' }
}

function buildEmptyStateSheet() {
  const desk = el('div', 'v5-swarm-desk')
  const sheet = el('article', 'v5-swarm-paper v5-swarm-empty-sheet')
  sheet.setAttribute('aria-label', '专家白板空闲状态')
  sheet.dataset.v5SwarmEmpty = 'true'

  const inner = el('div', 'v5-swarm-empty-inner')
  const kicker = el('div', 'v5-swarm-empty-kicker', 'SWARM BOARD · STANDBY')
  const heading = el('h2', 'v5-swarm-empty-title', '当前工程尚未启动专家团协作')
  const copy = el(
    'p',
    'v5-swarm-empty-copy',
    '当多专才专家团（Swarm）开始协同执行时，实时里程碑进度、成员席位与帖子瀑布流将自动在此同步呈现。',
  )

  inner.append(createEmptyMotifSvg(), kicker, heading, copy)
  sheet.appendChild(inner)
  desk.appendChild(sheet)
  return desk
}

/**
 * Render the XuZhang V5 Hybrid Swarm Board (Magazine Editorial Top × Paper-CLI Lower Body)
 * into `containerEl` strictly using safe DOM APIs.
 */
export function renderV5SwarmHybridBoard(
  containerEl,
  model,
  {
    follow = true,
    selectedSeq = null,
    filterMember = null,
    hideMessage = false,
    zoomed = false,
    freshSeq = null,
    projectFiles = [],
    onToggleFollow,
    onSelectSeq,
    onToggleFilterMember,
    onClearFilter,
    onCycleFilter,
    onToggleZoom,
    onToggleMessage,
    onJumpDoc,
  } = {},
) {
  if (!containerEl) return null

  if (!model || model.isEmpty) {
    containerEl.replaceChildren(buildEmptyStateSheet())
    return { isEmpty: true, selectedSeq: null, visibleCount: 0 }
  }

  const view = selectVisiblePosts(model, {
    filterMember,
    selectedSeq,
    follow,
    zoomed,
  })
  const sel = view.selectedPost

  const desk = el('div', 'v5-swarm-desk')
  const paper = el('article', `v5-swarm-paper${zoomed ? ' is-zoomed' : ''}`)
  paper.setAttribute('tabindex', '0')
  paper.setAttribute('role', 'region')
  paper.setAttribute('aria-label', '专家白板 · 杂志顶与 Paper-CLI 混合视图')
  paper.dataset.v5SwarmBoard = 'true'
  paper.dataset.v5SwarmZoomed = String(Boolean(zoomed))
  paper.dataset.v5SwarmFollow = String(Boolean(follow))

  // =========================================================================
  // UPPER SECTION: EXACT MAGAZINE EDITORIAL TOP
  // =========================================================================
  const magTop = el('section', 'v5-swarm-mag-top v5-sw-hide-on-zoom')

  const ovRow = el('div', 'v5-swarm-ov-row')
  const hero = el('div', 'v5-swarm-hero')

  const pctEl = el('div', 'v5-swarm-pct')
  pctEl.dataset.v5SwarmPct = 'true'
  if (typeof model.percent === 'number' && Number.isFinite(model.percent)) {
    pctEl.appendChild(document.createTextNode(String(model.percent)))
    pctEl.appendChild(el('span', 'v5-swarm-pct-unit', '%'))
  } else {
    pctEl.classList.add('is-idle-dash')
    pctEl.textContent = '—'
  }

  const titleCol = el('div', 'v5-swarm-title-col')
  const kickerText =
    model.totalMilestones > 0
      ? `协同推进 · 已完成 ${model.doneMilestones} / ${model.totalMilestones} 项里程碑`
      : model.active
        ? `专家团实时协同中 · ${model.workingCount} 位活跃`
        : `专家团已同步 · 共 ${model.postCount} 条帖子`
  titleCol.append(
    el('div', 'v5-swarm-kicker', kickerText),
    el('h1', 'v5-swarm-title', model.title),
  )
  hero.append(pctEl, titleCol)

  const controls = el('div', 'v5-swarm-controls')
  const followBtn = el('button', `v5-swarm-follow-btn${follow ? ' is-following' : ' is-paused'}`)
  followBtn.type = 'button'
  followBtn.dataset.v5SwarmAction = 'toggle-follow'
  followBtn.setAttribute('aria-pressed', String(Boolean(follow)))
  followBtn.title = follow ? '点击暂停自动跟随最新帖子 (f)' : '点击开启实时跟随最新帖子 (f)'

  const liveDot = el('span', `v5-swarm-live-dot${follow ? '' : ' is-paused'}`)
  liveDot.setAttribute('aria-hidden', 'true')
  const followLabel = el('span', 'v5-swarm-follow-label', follow ? '实时跟随' : '已暂停')
  followBtn.append(liveDot, followLabel)
  followBtn.addEventListener('click', () => onToggleFollow?.())
  controls.appendChild(followBtn)

  ovRow.append(hero, controls)
  magTop.appendChild(ovRow)

  // Responsive N-column 2px smooth hairline progress strips
  if (model.streams.length > 0) {
    const colCount = Math.min(3, Math.max(1, model.streams.length))
    const streamsGrid = el('div', 'v5-swarm-streams')
    streamsGrid.style.setProperty('--v5-swarm-stream-cols', String(colCount))
    streamsGrid.dataset.v5SwarmStreams = String(model.streams.length)

    for (const stream of model.streams) {
      const col = el('div', 'v5-swarm-stream-col')
      const top = el('div', 'v5-swarm-st-top')
      const nameEl = el('span', 'v5-swarm-st-name', stream.name)
      const countStr = stream.hasCounts
        ? stream.isDone
          ? `${stream.done}/${stream.total} 已完成`
          : `${stream.done}/${stream.total}`
        : stream.isDone
          ? '100% 已完成'
          : `${stream.percent}%`
      const numEl = el('span', `v5-swarm-st-num${stream.isDone ? ' is-done' : ''}`, countStr)
      top.append(nameEl, numEl)

      const track = el('div', 'v5-swarm-bar-bg')
      const fill = el('div', `v5-swarm-bar-fill${stream.isDone ? ' is-done' : ''}`)
      fill.style.width = `${stream.percent}%`
      track.appendChild(fill)

      col.append(top, track)
      streamsGrid.appendChild(col)
    }
    magTop.appendChild(streamsGrid)
  }

  paper.appendChild(magTop)

  // Crisp 1px solid #EAE7F3 Major Hairline Divider
  paper.appendChild(el('div', 'v5-swarm-divider-major v5-sw-hide-on-zoom'))

  // =========================================================================
  // LOWER SECTION: FAITHFUL PAPER-CLI BODY
  // =========================================================================

  // 1. Roster
  const rosterSection = el('section', 'v5-sw-roster-sec v5-sw-hide-on-zoom')
  rosterSection.setAttribute('aria-label', '专家团成员席位')

  const rosHead = el('div', 'v5-sw-sec-head')
  const rosHeadL = el('span', 'v5-sw-sec-l')
  rosHeadL.appendChild(el('span', 'v5-sw-sec-name', 'Roster'))
  const rosSummaryParts = [`${model.totalMembers} members`]
  if (model.workingCount > 0 || model.roster.length > 0) {
    rosSummaryParts.push(`${model.workingCount} working`)
    rosSummaryParts.push(`${model.waitingCount} waiting`)
  }
  if (model.doneRosterCount > 0) {
    rosSummaryParts.push(`${model.doneRosterCount} done`)
  }
  rosHeadL.appendChild(el('span', 'v5-sw-sec-meta', `· ${rosSummaryParts.join(', ')}`))
  rosHead.appendChild(rosHeadL)
  rosterSection.appendChild(rosHead)

  if (model.roster.length > 0) {
    const rosList = el('div', 'v5-sw-ros-list')
    for (const member of model.roster) {
      const vis = rosterStatusVisual(member.status)
      const isFiltered =
        Boolean(view.filterMember) &&
        String(view.filterMember).toLowerCase() === member.name.toLowerCase()
      const row = el('button', `v5-sw-ros-row${isFiltered ? ' is-filtered' : ''}`)
      row.type = 'button'
      row.dataset.v5SwarmMember = member.name
      row.dataset.memberStatus = member.status
      row.setAttribute('aria-pressed', String(isFiltered))
      row.title = isFiltered ? `取消筛选 ${member.name}` : `仅看 ${member.name} 相关帖子`

      const glyph = el('span', `v5-sw-ros-glyph ${vis.glyphClass}`)
      glyph.setAttribute('aria-hidden', 'true')
      const nameEl = el('span', 'v5-sw-ros-name', member.name)
      const modelEl = el('span', 'v5-sw-ros-model', member.model)
      const stEl = el('span', `v5-sw-ros-st ${vis.stateClass}`, vis.label)
      const agoEl = el(
        'span',
        'v5-sw-ros-ago',
        member.lastPostAgo ? `posted ${member.lastPostAgo}` : '—',
      )

      row.append(glyph, nameEl, modelEl, stEl, agoEl)
      row.addEventListener('click', () => onToggleFilterMember?.(member.name))
      rosList.appendChild(row)
    }
    rosterSection.appendChild(rosList)
  }

  if (model.completedFolded.length > 0) {
    const folded = el(
      'p',
      'v5-sw-ros-folded',
      `• completed (${model.completedFolded.length}): ${model.completedFolded.join(', ')}`,
    )
    folded.dataset.v5SwarmFolded = String(model.completedFolded.length)
    rosterSection.appendChild(folded)
  }

  paper.appendChild(rosterSection)
  paper.appendChild(el('div', 'v5-sw-rule v5-sw-hide-on-zoom'))

  // 2. Posts Waterfall
  const postsSection = el('section', 'v5-sw-posts-sec')
  postsSection.setAttribute('aria-label', '协同帖子流')

  const postsHead = el('div', 'v5-sw-sec-head')
  const postsHeadL = el('span', 'v5-sw-sec-l')
  postsHeadL.appendChild(el('span', 'v5-sw-sec-name is-active-pane', 'Posts'))
  const postsMetaText =
    view.list.length > 0
      ? view.isFiltered
        ? `· ${view.list.length} of ${view.poolTotal} matched · rows ${view.rowStart}–${view.rowEnd} of ${view.poolTotal}`
        : `· latest ${view.list.length} of ${view.totalPosts} · rows ${view.rowStart}–${view.rowEnd} of ${view.poolTotal}`
      : '· 0 posts'
  postsHeadL.appendChild(el('span', 'v5-sw-sec-meta', postsMetaText))
  postsHead.appendChild(postsHeadL)

  if (view.isFiltered && view.filterMember) {
    const filterChip = el('span', 'v5-sw-filter-chip')
    filterChip.appendChild(document.createTextNode('filter: '))
    filterChip.appendChild(el('strong', 'v5-sw-filter-name', view.filterMember))
    const clearBtn = el('button', 'v5-sw-clear-link', '[clear]')
    clearBtn.type = 'button'
    clearBtn.dataset.v5SwarmAction = 'clear-filter'
    clearBtn.addEventListener('click', () => onClearFilter?.())
    filterChip.appendChild(clearBtn)
    postsHead.appendChild(filterChip)
  }
  postsSection.appendChild(postsHead)

  const postsList = el('div', 'v5-sw-posts-list')
  postsList.setAttribute('role', 'listbox')
  postsList.setAttribute('aria-label', '帖子列表')

  if (view.list.length === 0) {
    const emptyLine = el(
      'div',
      'v5-sw-posts-empty',
      view.isFiltered
        ? `暂无与 ${view.filterMember} 相关的帖子。`
        : '专家团已就位，等待首条协作帖子到达…',
    )
    postsList.appendChild(emptyLine)
  } else {
    for (const post of view.list) {
      const isSel = sel && post.seq === sel.seq
      const isFresh = freshSeq !== null && post.seq === freshSeq
      const row = el(
        'button',
        `v5-sw-post-row${isSel ? ' is-sel' : ''}${isFresh ? ' is-fresh' : ''}`,
      )
      row.type = 'button'
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(Boolean(isSel)))
      row.dataset.v5SwarmSeq = String(post.seq)

      const car = el('span', 'v5-sw-p-car', isSel ? '>' : '')
      const seqEl = el('span', 'v5-sw-p-seq', `#${post.seq}`)
      const timeEl = el('span', 'v5-sw-p-time', post.time)
      const whoEl = el('span', 'v5-sw-p-who', post.who)
      const bodyEl = el('span', 'v5-sw-p-body')

      const previewTokens = tokenizeSwarmText(post.preview, {
        tag: post.tag,
        enableDocLinks: false,
      })
      appendTokens(bodyEl, previewTokens)

      row.append(car, seqEl, timeEl, whoEl, bodyEl)
      row.addEventListener('click', () => onSelectSeq?.(post.seq))
      postsList.appendChild(row)
    }
  }
  postsSection.appendChild(postsList)
  paper.appendChild(postsSection)

  // 3. Message Master-Detail Reading Band
  const msgRule = el('div', `v5-sw-rule${hideMessage ? ' is-hidden' : ''}`)
  paper.appendChild(msgRule)

  const msgSec = el('section', `v5-sw-msg-sec${hideMessage ? ' is-collapsed' : ''}`)
  msgSec.setAttribute('aria-label', '帖子详情')
  msgSec.dataset.v5SwarmMessage = 'true'

  const msgHead = el('div', 'v5-sw-sec-head')
  const msgHeadL = el('span', 'v5-sw-sec-l')
  msgHeadL.appendChild(el('span', 'v5-sw-sec-name', 'Message'))

  if (sel) {
    const meta = el('span', 'v5-sw-sec-meta')
    meta.appendChild(document.createTextNode(`· #${sel.seq} `))
    meta.appendChild(el('strong', 'v5-sw-msg-who', sel.who))
    const badge = buildMessageTagBadge(sel.tag)
    if (badge) {
      meta.appendChild(document.createTextNode(' '))
      meta.appendChild(badge)
    }
    if (sel.fullTime) {
      meta.appendChild(document.createTextNode(` · ${sel.fullTime}`))
    }
    msgHeadL.appendChild(meta)
  } else {
    msgHeadL.appendChild(el('span', 'v5-sw-sec-meta', '· 未选中帖子'))
  }
  msgHead.appendChild(msgHeadL)
  msgSec.appendChild(msgHead)

  const msgBody = el('p', 'v5-sw-msg-body')
  if (sel) {
    const detailTokens = tokenizeSwarmText(sel.detail, {
      tag: sel.tag,
      enableDocLinks: true,
      docJump: sel.docJump,
      projectFiles,
    })
    appendTokens(msgBody, detailTokens, { onJumpDoc })
  } else {
    msgBody.textContent = '选择上方任意帖子查看完整协作正文与文档锚点。'
  }
  msgSec.appendChild(msgBody)
  paper.appendChild(msgSec)

  // 4. Subtle CLI Footer & Real Keyboard/Click Controls
  const foot = el('footer', 'v5-sw-foot')
  const footMetaText = sel
    ? `Post ${view.currentRowNum}/${view.poolTotal} (seq #${sel.seq} by ${sel.who}${
        sel.ago ? ` · ${sel.ago}` : ''
      })`
    : `Post 0/${view.poolTotal}`
  foot.appendChild(el('div', 'v5-sw-foot-meta', footMetaText))

  const keysRow = el('div', 'v5-sw-foot-keys')
  const makeKeyBtn = (keyChar, labelText, actionId, handler) => {
    const btn = el('button', 'v5-sw-key-btn')
    btn.type = 'button'
    btn.dataset.v5SwarmKey = actionId
    btn.append(el('strong', '', keyChar), document.createTextNode(labelText))
    btn.addEventListener('click', () => handler?.())
    return btn
  }

  keysRow.append(
    makeKeyBtn('p', ' filter', 'filter', onCycleFilter),
    el('span', 'v5-sw-key-sep', '·'),
    makeKeyBtn('f', follow ? ' follow:on' : ' follow:off', 'follow', onToggleFollow),
    el('span', 'v5-sw-key-sep', '·'),
    makeKeyBtn('z', zoomed ? ' unzoom' : ' zoom', 'zoom', onToggleZoom),
    el('span', 'v5-sw-key-sep', '·'),
    makeKeyBtn('enter', hideMessage ? ' show message' : ' hide message', 'toggle-msg', onToggleMessage),
  )

  foot.appendChild(keysRow)
  paper.appendChild(foot)
  desk.appendChild(paper)

  containerEl.replaceChildren(desk)

  return {
    isEmpty: false,
    selectedSeq: sel ? sel.seq : null,
    visibleCount: view.list.length,
    totalPosts: view.totalPosts,
    currentRowNum: view.currentRowNum,
    poolTotal: view.poolTotal,
  }
}
