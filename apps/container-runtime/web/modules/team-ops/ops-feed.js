// L2 Bounded Expandable Teamwork Trace (`#live-ops-feed`).

import { formatTime } from '../state.js'
import {
  CANVAS_ACTION_LABELS,
  CHALLENGE_OUTCOME_LABELS,
  SPECIALIST_STATE_LABELS,
} from './constants.js'
import { sanitizeCustomerText, sanitizeSpecialistLabel } from './sanitizer.js'
import { renderSubagentTreeSection } from './subagent-tree-view.js'

export function renderLiveOpsFeed(
  feedEl,
  {
    opsFeed = [],
    subagentTree = null,
    expanded = false,
    onToggleExpand,
    onJumpToFile,
  } = {},
) {
  if (!feedEl) return
  feedEl.textContent = ''

  const hasOps = Array.isArray(opsFeed) && opsFeed.length > 0
  const hasTree = Boolean(
    subagentTree && Array.isArray(subagentTree.nodes) && subagentTree.nodes.length > 0,
  )

  // Single Source of Truth: L2 summary lives in `#live-team-bar`;
  // `#live-ops-feed` only renders the bounded trace list when explicitly expanded.
  if ((!hasOps && !hasTree) || !expanded) {
    feedEl.classList.add('hidden')
    feedEl.classList.remove('is-expanded')
    return
  }

  feedEl.classList.remove('hidden')
  feedEl.classList.add('is-expanded')

  const drawerHead = document.createElement('div')
  drawerHead.className = 'live-ops-drawer-head'
  const heading = document.createElement('span')
  heading.className = 'live-ops-drawer-title'
  const headerCount = hasOps ? opsFeed.length : subagentTree.nodes.length
  heading.textContent = `协同轨迹 (${headerCount})`
  drawerHead.appendChild(heading)

  if (typeof onToggleExpand === 'function') {
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'live-ops-close-btn'
    closeBtn.textContent = '收起'
    closeBtn.addEventListener('click', () => onToggleExpand())
    drawerHead.appendChild(closeBtn)
  }
  feedEl.appendChild(drawerHead)

  if (hasTree) {
    const treeEl = renderSubagentTreeSection(subagentTree)
    if (treeEl) {
      feedEl.appendChild(treeEl)
    }
  }

  if (!hasOps) {
    return
  }

  const list = document.createElement('div')
  list.className = 'live-ops-list'
  const ordered = [...opsFeed].reverse()
  for (const item of ordered) {
    const row = document.createElement('div')
    const calmOutcome =
      item.outcome === 'rejected'
        ? ' outcome-rejected'
        : item.outcome
          ? ` outcome-${item.outcome}`
          : ''
    row.className = `live-ops-item kind-${item.kind}${calmOutcome}`
    row.dataset.opsSeq = String(item.seq || '')

    const head = document.createElement('div')
    head.className = 'live-ops-item-head'

    const tag = document.createElement('span')
    tag.className = `live-ops-kind-tag kind-${item.kind}${calmOutcome}`
    if (item.kind === 'agent_challenge') {
      tag.textContent = `${CHALLENGE_OUTCOME_LABELS[item.outcome] || '合规复核'} · 第${item.round || 1}轮`
    } else if (item.kind === 'agent_handoff') {
      tag.textContent = '协作交接'
    } else if (item.kind === 'canvas_activity') {
      tag.textContent = CANVAS_ACTION_LABELS[item.action] || '画布联动'
    } else if (item.kind === 'file_updated') {
      tag.textContent = item.version ? `版本更新 · ${item.version}` : '文档更新'
    } else {
      tag.textContent = SPECIALIST_STATE_LABELS[item.status] || '协作动态'
    }

    const actors = document.createElement('span')
    actors.className = 'live-ops-actors'
    if (item.kind === 'agent_challenge') {
      const challenger = sanitizeSpecialistLabel(item.challengerLabel, '')
      const target = sanitizeSpecialistLabel(item.targetLabel, '')
      actors.textContent = `${challenger} → ${target}`
    } else if (item.kind === 'agent_handoff') {
      const from = sanitizeSpecialistLabel(item.fromLabel, '')
      const to = sanitizeSpecialistLabel(item.toLabel, '')
      actors.textContent = `${from} → ${to}`
    } else {
      actors.textContent = sanitizeSpecialistLabel(item.agentLabel, '协作团队')
    }

    const time = document.createElement('span')
    time.className = 'live-ops-time mono'
    time.textContent = formatTime(item.createdAt)

    head.append(tag, actors, time)
    row.appendChild(head)

    const cleanTarget = sanitizeCustomerText(
      [item.filename, item.targetSection || item.sectionTitle].filter(Boolean).join(' · '),
    )
    if (cleanTarget) {
      const targetLine = document.createElement('div')
      targetLine.className = 'live-ops-target'
      targetLine.textContent = cleanTarget
      row.appendChild(targetLine)
    }

    const rawBodyText =
      item.kind === 'agent_challenge'
        ? item.issueSummary
        : item.kind === 'agent_handoff'
          ? item.reason
          : item.summary
    const bodyText = sanitizeCustomerText(rawBodyText)
    if (bodyText) {
      const body = document.createElement('div')
      body.className = 'live-ops-body'
      body.textContent = bodyText
      row.appendChild(body)
    }

    if (item.kind === 'agent_challenge' && item.rewriteInstruction) {
      const cleanRewrite = sanitizeCustomerText(item.rewriteInstruction)
      if (cleanRewrite) {
        const rewrite = document.createElement('div')
        rewrite.className = 'live-ops-rewrite'
        rewrite.textContent = `修改建议：${cleanRewrite}`
        row.appendChild(rewrite)
      }
    }

    const jumpTargetId = item.targetFileId || item.targetId || item.fileId
    if (jumpTargetId && typeof onJumpToFile === 'function') {
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'live-ops-jump-btn'
      jumpBtn.textContent =
        item.kind === 'file_updated' && item.previousFileId ? '查看新版对比' : '定位到原文'
      jumpBtn.addEventListener('click', () =>
        onJumpToFile(jumpTargetId, item, {
          diff: item.kind === 'file_updated' && Boolean(item.previousFileId),
        }),
      )
      row.appendChild(jumpBtn)
    }

    list.appendChild(row)
  }

  feedEl.appendChild(list)
}
