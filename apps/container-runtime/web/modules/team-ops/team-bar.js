// L2 Collapsible Teamwork Summary Bar (`#live-team-bar`).

import { SPECIALIST_STATE_LABELS, isTeamRun } from './constants.js'
import { sanitizeCustomerText, sanitizeSpecialistLabel } from './sanitizer.js'

function buildActiveSummaryText(specialists = [], studioStatus = null, opsFeed = []) {
  const active = specialists.filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )
  const count = active.length
  const priorityOrder = { rejected: 0, revising: 1, working: 2, reviewing: 3, queued: 4 }
  const sorted = [...active].sort(
    (a, b) => (priorityOrder[a.state] ?? 9) - (priorityOrder[b.state] ?? 9),
  )
  const lead = sorted[0] || null
  const challengeCount = Array.isArray(opsFeed)
    ? opsFeed.filter((item) => item?.kind === 'agent_challenge').length
    : 0

  let detail = ''
  if (lead) {
    const leadLabel = sanitizeSpecialistLabel(lead.label, '协作专员')
    const cleanSection = sanitizeCustomerText(lead.targetSection || '')
    const actionVerb = lead.state === 'reviewing' ? '复核' : '修订'
    const actionText = cleanSection
      ? `${leadLabel}${actionVerb}${cleanSection}`
      : `${leadLabel}${SPECIALIST_STATE_LABELS[lead.state] || '处理中'}`
    detail = sanitizeCustomerText(actionText)
  } else if (studioStatus?.summary) {
    detail = sanitizeCustomerText(studioStatus.summary)
  }

  const parts = [count > 0 ? `${count} 位专才协同中` : '协作团队处理中']
  if (detail) parts.push(detail)
  if (challengeCount > 0) parts.push(`复核 ${challengeCount} 次`)

  let text = parts.join(' · ')
  if (text.length > 34) {
    text = `${text.slice(0, 33).trimEnd()}…`
  }

  return {
    lead,
    text,
  }
}

function formatCompletedDuration(opsFeed = [], studioStatus = null, specialists = []) {
  const times = []
  for (const item of opsFeed || []) {
    const ms = Date.parse(item?.createdAt)
    if (Number.isFinite(ms)) times.push(ms)
  }
  const waveStart = Date.parse(studioStatus?.activeWave?.startedAt)
  if (Number.isFinite(waveStart)) times.push(waveStart)
  const waveEnd = Date.parse(studioStatus?.activeWave?.completedAt)
  if (Number.isFinite(waveEnd)) times.push(waveEnd)
  if (times.length < 2) {
    for (const sp of specialists || []) {
      const ms = Date.parse(sp?.updatedAt)
      if (Number.isFinite(ms)) times.push(ms)
    }
  }
  if (times.length < 2) return ''
  const minMs = Math.min(...times)
  const maxMs = Math.max(...times)
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs) return ''
  const diffSec = Math.floor((maxMs - minMs) / 1000)
  if (diffSec < 60) return `用时 ${Math.max(1, diffSec)} 秒`
  return `用时 ${Math.max(1, Math.round(diffSec / 60))} 分`
}

export function renderLiveTeamBar(
  barEl,
  {
    specialists = [],
    studioStatus = null,
    opsFeed = [],
    subagentTree = null,
    sseStatus = 'idle',
    opsCount = 0,
    opsExpanded = false,
    onToggleOps,
    onJumpToFile,
  } = {},
) {
  if (!barEl) return { shouldHide: true }
  barEl.textContent = ''
  barEl.classList.remove('is-active', 'is-completed', 'is-reconnecting')

  const activeSpecialists = (specialists || []).filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )
  const doneSpecialists = (specialists || []).filter((s) => s.state === 'done')
  const isActive = isTeamRun(studioStatus) || activeSpecialists.length > 0
  const effectiveOpsCount = Number(opsCount || opsFeed?.length || 0)
  const hasSubagentTree = Boolean(
    subagentTree && Array.isArray(subagentTree.nodes) && subagentTree.nodes.length > 0,
  )
  const hasHistory = effectiveOpsCount > 0 || doneSpecialists.length > 0 || hasSubagentTree
  const showSseBadge = sseStatus === 'reconnecting'

  // Idle with no teamwork history -> completely hidden (0px height, zero idle grid!)
  if (!isActive && !hasHistory && !showSseBadge) {
    barEl.classList.add('hidden')
    barEl.dataset.l2State = 'hidden'
    return { shouldHide: true }
  }

  barEl.classList.remove('hidden')

  const inner = document.createElement('div')
  inner.className = 'live-team-bar-inner l2-summary-bar'

  const main = document.createElement('div')
  main.className = 'l2-summary-main'

  if (isActive) {
    barEl.classList.add('is-active')
    barEl.dataset.l2State = 'active'

    const icon = document.createElement('span')
    icon.className = 'l2-summary-spark'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = '✦'

    const { lead, text } = buildActiveSummaryText(specialists, studioStatus, opsFeed)
    const isClickable = Boolean(lead?.targetFileId && typeof onJumpToFile === 'function')
    const summaryNode = document.createElement(isClickable ? 'button' : 'span')
    summaryNode.className = `l2-summary-text${isClickable ? ' is-clickable' : ''}`
    if (isClickable) {
      summaryNode.type = 'button'
      const cleanLeadLabel = sanitizeSpecialistLabel(lead.label, '协作专员')
      summaryNode.title = `定位到「${cleanLeadLabel}」正在处理的文档`
      summaryNode.addEventListener('click', () => onJumpToFile(lead.targetFileId, lead))
    }
    summaryNode.textContent = text
    main.append(icon, summaryNode)
  } else if (hasHistory) {
    barEl.classList.add('is-completed')
    barEl.dataset.l2State = 'completed'

    const icon = document.createElement('span')
    icon.className = 'l2-summary-check'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = '✓'

    const summaryNode = document.createElement('span')
    summaryNode.className = 'l2-summary-text'
    const durationText = formatCompletedDuration(opsFeed, studioStatus, specialists)
    summaryNode.textContent = durationText
      ? `已完成协同处理 · ${durationText}`
      : '已完成协同处理'
    main.appendChild(icon)
    main.appendChild(summaryNode)
  } else {
    barEl.classList.add('is-reconnecting')
    barEl.dataset.l2State = 'reconnecting'
  }

  inner.appendChild(main)

  const rightControls = document.createElement('div')
  rightControls.className = 'live-team-controls l2-summary-controls'

  if (showSseBadge) {
    const ssePill = document.createElement('span')
    ssePill.className = 'sse-reconnect-pill'
    ssePill.textContent = '实时通道重连中…'
    rightControls.appendChild(ssePill)
  }

  const toggleBadgeCount =
    effectiveOpsCount > 0 ? effectiveOpsCount : hasSubagentTree ? subagentTree.nodes.length : 0
  if (toggleBadgeCount > 0 && typeof onToggleOps === 'function') {
    const opsBtn = document.createElement('button')
    opsBtn.type = 'button'
    opsBtn.id = 'btn-toggle-live-ops'
    opsBtn.className = `live-ops-toggle-btn${opsExpanded ? ' is-expanded' : ''}`
    opsBtn.setAttribute('aria-expanded', String(Boolean(opsExpanded)))
    if (opsExpanded) {
      opsBtn.textContent = `收起轨迹 (${toggleBadgeCount}) ▾`
    } else if (isActive) {
      opsBtn.textContent = `协同轨迹 (${toggleBadgeCount}) ▸`
    } else {
      opsBtn.textContent = `查看轨迹 (${toggleBadgeCount}) ▸`
    }
    opsBtn.addEventListener('click', () => onToggleOps())
    rightControls.appendChild(opsBtn)
  }

  if (rightControls.childNodes.length > 0) {
    inner.appendChild(rightControls)
  }

  barEl.appendChild(inner)
  return { shouldHide: false }
}
