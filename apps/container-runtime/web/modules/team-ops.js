// Generic Multi-Agent Workroom UX Components:
//   - Coordinator Receipt Card (`#coordinator-receipt-card`)
//   - Live Team Bar (`#live-team-bar`)
//   - Expandable Live Ops Feed (`#live-ops-feed`)
// 100% domain-agnostic: reads specialist definitions exclusively from `definition?.agentProfile?.specialists`.

import { formatTime } from './state.js'

export const COORDINATOR_STAGES = [
  { id: 'received', label: '已接收' },
  { id: 'triaging', label: '分诊中' },
  { id: 'dispatching', label: '调度专才协同' },
  { id: 'replying', label: '组织回复' },
]

export const SPECIALIST_STATE_LABELS = {
  idle: '待命',
  queued: '排队',
  working: '工作中',
  reviewing: '质检复核',
  rejected: '打回重写',
  revising: '打回重写',
  done: '已完成',
  error: '异常',
}

export const CANVAS_ACTION_LABELS = {
  reading: '查阅中',
  editing: '正在修订',
  reviewing: '质检复核中',
  diff_ready: '新版可对比',
  idle: '已就绪',
}

export const CHALLENGE_OUTCOME_LABELS = {
  rejected: '质检打回',
  rewrite_requested: '要求重写',
  verified: '复核通过',
  resolved: '问题已闭环',
}

export function formatElapsedCompact(startedAtIso, nowMs = Date.now()) {
  if (!startedAtIso) return '0s'
  const startMs = Date.parse(startedAtIso)
  if (!Number.isFinite(startMs)) return '0s'
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  const m = Math.floor(diffSec / 60)
  const s = diffSec % 60
  return `${m}m ${String(s).padStart(2, '0')}s`
}

export function resolveSpecialistDirectory(definition, studioStatus, events = []) {
  const configured = Array.isArray(definition?.agentProfile?.specialists)
    ? definition.agentProfile.specialists
    : []
  const byId = new Map()

  for (const spec of configured) {
    if (!spec?.id) continue
    byId.set(spec.id, {
      id: spec.id,
      role: spec.id,
      label: spec.label || spec.shortRole || spec.id,
      shortRole: spec.shortRole || spec.label || spec.id,
      description: spec.description || '',
      tone: spec.tone || 'neutral',
      canChallenge: Boolean(spec.canChallenge),
    })
  }

  const ensureEntry = (role, fallbackLabel) => {
    if (!role) return null
    if (byId.has(role)) {
      const existing = byId.get(role)
      if (!existing.label && fallbackLabel) existing.label = fallbackLabel
      return existing
    }
    const created = {
      id: role,
      role,
      label: fallbackLabel || `专才 (${role})`,
      shortRole: fallbackLabel || role,
      description: '',
      tone: 'neutral',
      canChallenge: false,
    }
    byId.set(role, created)
    return created
  }

  if (Array.isArray(studioStatus?.specialists)) {
    for (const s of studioStatus.specialists) {
      ensureEntry(s?.role, s?.label)
    }
  }

  for (const evt of events || []) {
    const p = evt?.payload
    if (!p) continue
    if (evt.actor?.agentRole) {
      ensureEntry(evt.actor.agentRole, evt.actor.agentLabel)
    }
    if (p.kind === 'team_activity' || p.kind === 'canvas_activity' || p.kind === 'file_updated') {
      ensureEntry(p.agentRole, p.agentLabel)
    } else if (p.kind === 'agent_handoff') {
      ensureEntry(p.fromRole, p.fromLabel)
      ensureEntry(p.toRole, p.toLabel)
    } else if (p.kind === 'agent_challenge') {
      ensureEntry(p.challengerRole, p.challengerLabel)
      ensureEntry(p.targetRole, p.targetLabel)
    }
  }

  return byId
}

export function deriveTeamState({
  definition = null,
  studioStatus = null,
  events = [],
  awaitingFrontdesk = false,
  coordinatorReceiptState = null,
} = {}) {
  const directory = resolveSpecialistDirectory(definition, studioStatus, events)
  const runtimeByRole = new Map()

  for (const [role, spec] of directory.entries()) {
    runtimeByRole.set(role, {
      ...spec,
      state: 'idle',
      targetFileId: null,
      targetSection: '',
      annotationIds: [],
      summary: '',
      round: null,
      updatedAt: null,
    })
  }

  // Fold historical events in order so live team bar reflects latest activity per specialist
  const opsFeed = []
  const canvasActivityByAgent = new Map()
  let latestCustomerTurnSeq = 0
  let latestCustomerTurnAt = null
  let latestSubstantiveAgentSeq = 0
  let latestReceiptEvent = null

  for (const evt of events || []) {
    if (!evt) continue
    const p = evt.payload
    if (!p) continue

    if (evt.actor?.role === 'customer' && !(p.kind === 'annotation' && p.intent === 'approve')) {
      latestCustomerTurnSeq = evt.seq
      latestCustomerTurnAt = evt.createdAt
    }

    if (
      evt.actor?.role === 'agent' &&
      (p.kind === 'text' || p.kind === 'card' || p.kind === 'annotation_resolution')
    ) {
      latestSubstantiveAgentSeq = evt.seq
    }

    if (p.kind === 'coordinator_receipt') {
      latestReceiptEvent = evt
    } else if (p.kind === 'team_activity') {
      const entry = runtimeByRole.get(p.agentRole) || {
        id: p.agentRole,
        role: p.agentRole,
        label: p.agentLabel || p.agentRole,
        shortRole: p.agentLabel || p.agentRole,
        tone: 'neutral',
        canChallenge: false,
      }
      runtimeByRole.set(p.agentRole, {
        ...entry,
        label: p.agentLabel || entry.label,
        state: p.status || 'working',
        targetFileId: p.targetFileId || entry.targetFileId || null,
        targetSection: p.targetSection || p.targetScope || entry.targetSection || '',
        annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds : entry.annotationIds || [],
        summary: p.summary || entry.summary || '',
        updatedAt: evt.createdAt,
      })
      if (p.status === 'done' || p.status === 'error') {
        canvasActivityByAgent.delete(p.agentRole)
      }
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'team_activity',
        createdAt: evt.createdAt,
        agentRole: p.agentRole,
        agentLabel: p.agentLabel || entry.label,
        tone: entry.tone || 'neutral',
        status: p.status,
        targetFileId: p.targetFileId || null,
        targetSection: p.targetSection || p.targetScope || '',
        annotationIds: p.annotationIds || [],
        summary: p.summary,
      })
    } else if (p.kind === 'agent_handoff') {
      const fromSpec = directory.get(p.fromRole)
      const toSpec = directory.get(p.toRole)
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'agent_handoff',
        createdAt: evt.createdAt,
        fromRole: p.fromRole,
        fromLabel: p.fromLabel || fromSpec?.label || p.fromRole,
        toRole: p.toRole,
        toLabel: p.toLabel || toSpec?.label || p.toRole,
        targetSection: p.targetSection || '',
        targetFileId: Array.isArray(p.artifactIds) && p.artifactIds.length > 0 ? p.artifactIds[0] : null,
        reason: p.reason,
      })
    } else if (p.kind === 'agent_challenge') {
      const challengerSpec = directory.get(p.challengerRole)
      const targetSpec = directory.get(p.targetRole)
      const targetEntry = runtimeByRole.get(p.targetRole)
      if (targetEntry) {
        const nextState =
          p.outcome === 'rejected' || p.outcome === 'rewrite_requested'
            ? 'revising'
            : p.outcome === 'verified' || p.outcome === 'resolved'
              ? 'done'
              : targetEntry.state
        runtimeByRole.set(p.targetRole, {
          ...targetEntry,
          state: nextState,
          targetFileId: p.targetFileId || targetEntry.targetFileId || null,
          targetSection: p.targetSection || targetEntry.targetSection || '',
          summary: p.rewriteInstruction || p.issueSummary || targetEntry.summary,
          round: p.round || targetEntry.round,
          updatedAt: evt.createdAt,
        })
      }
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'agent_challenge',
        createdAt: evt.createdAt,
        challengerRole: p.challengerRole,
        challengerLabel: p.challengerLabel || challengerSpec?.label || p.challengerRole,
        targetRole: p.targetRole,
        targetLabel: p.targetLabel || targetSpec?.label || p.targetRole,
        outcome: p.outcome,
        severity: p.severity || 'major',
        round: p.round || 1,
        targetFileId: p.targetFileId || null,
        targetSection: p.targetSection || '',
        issueSummary: p.issueSummary,
        rewriteInstruction: p.rewriteInstruction || '',
      })
    } else if (p.kind === 'canvas_activity') {
      const spec = directory.get(p.agentRole)
      const item = {
        agentRole: p.agentRole,
        agentLabel: p.agentLabel || spec?.label || p.agentRole,
        tone: spec?.tone || 'neutral',
        action: p.action,
        targetKind: p.targetKind || 'file',
        targetId: p.targetId || null,
        filename: p.filename || '',
        sectionTitle: p.sectionTitle || '',
        annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds : [],
        summary: p.summary || '',
        updatedAt: evt.createdAt,
      }
      if (p.action === 'idle') {
        canvasActivityByAgent.delete(p.agentRole)
      } else {
        canvasActivityByAgent.set(p.agentRole, item)
      }
      const rt = runtimeByRole.get(p.agentRole)
      if (rt) {
        runtimeByRole.set(p.agentRole, {
          ...rt,
          targetFileId: p.targetId || rt.targetFileId || null,
          targetSection: p.sectionTitle || rt.targetSection || '',
          updatedAt: evt.createdAt,
        })
      }
      if (p.action !== 'idle') {
        opsFeed.push({
          id: evt.id || `seq_${evt.seq}`,
          seq: evt.seq,
          kind: 'canvas_activity',
          createdAt: evt.createdAt,
          ...item,
        })
      }
    } else if (p.kind === 'file_updated') {
      const spec = p.agentRole ? directory.get(p.agentRole) : null
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'file_updated',
        createdAt: evt.createdAt,
        fileId: p.fileId,
        filename: p.filename,
        area: p.area || 'deliverables',
        version: p.version || '',
        previousFileId: p.previousFileId || null,
        previousVersion: p.previousVersion || '',
        agentRole: p.agentRole || null,
        agentLabel: p.agentLabel || spec?.label || '',
        summary: p.summary || '',
      })
    }
  }

  // Authoritative overlay from studioStatus.specialists (structured server status)
  if (Array.isArray(studioStatus?.specialists)) {
    for (const s of studioStatus.specialists) {
      if (!s?.role) continue
      const base = runtimeByRole.get(s.role) || {
        id: s.role,
        role: s.role,
        label: s.label || s.role,
        shortRole: s.label || s.role,
        tone: 'neutral',
        canChallenge: false,
      }
      runtimeByRole.set(s.role, {
        ...base,
        label: s.label || base.label,
        state: s.state || base.state || 'idle',
        targetFileId: s.targetFileId ?? base.targetFileId ?? null,
        targetSection: s.targetSection ?? base.targetSection ?? '',
        annotationIds: Array.isArray(s.annotationIds) ? s.annotationIds : base.annotationIds || [],
        summary: s.summary ?? base.summary ?? '',
        round: s.round ?? base.round ?? null,
        updatedAt: s.updatedAt || base.updatedAt || null,
      })

      if (s.state === 'idle' || s.state === 'done' || s.state === 'error') {
        canvasActivityByAgent.delete(s.role)
      } else if (
        s.targetFileId &&
        (s.state === 'working' || s.state === 'reviewing' || s.state === 'revising')
      ) {
        if (!canvasActivityByAgent.has(s.role)) {
          canvasActivityByAgent.set(s.role, {
            agentRole: s.role,
            agentLabel: s.label || base.label,
            tone: base.tone || 'neutral',
            action: s.state === 'reviewing' ? 'reviewing' : 'editing',
            targetKind: 'file',
            targetId: s.targetFileId,
            filename: '',
            sectionTitle: s.targetSection || '',
            annotationIds: Array.isArray(s.annotationIds) ? s.annotationIds : [],
            summary: s.summary || '',
            updatedAt: s.updatedAt || null,
          })
        }
      }
    }
  }

  if (studioStatus?.state === 'idle') {
    canvasActivityByAgent.clear()
  }

  // If studioStatus is idle and activeWave is completed/absent, keep completed state for specialists
  // that finished in this project, otherwise idle.
  const specialists = Array.from(runtimeByRole.values())
  const activeSpecialists = specialists.filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )

  // Determine active coordinator receipt card
  const hasUnansweredCustomerTurn =
    latestCustomerTurnSeq > 0 && latestCustomerTurnSeq > latestSubstantiveAgentSeq
  const receiptEventIsFresh =
    latestReceiptEvent &&
    latestReceiptEvent.seq > latestSubstantiveAgentSeq &&
    (!latestReceiptEvent.payload?.replyToSeq ||
      latestReceiptEvent.payload.replyToSeq >= latestCustomerTurnSeq)

  const liveStage =
    coordinatorReceiptState?.stage ||
    studioStatus?.coordinatorStage ||
    (receiptEventIsFresh ? latestReceiptEvent.payload.stage : null) ||
    (awaitingFrontdesk || hasUnansweredCustomerTurn ? 'received' : null)

  const showReceiptCard =
    Boolean(liveStage) &&
    (awaitingFrontdesk || hasUnansweredCustomerTurn || Boolean(coordinatorReceiptState?.active))

  const coordinatorLabel = definition?.agentProfile?.coordinatorLabel || '专属顾问'
  const coordinatorReceipt = showReceiptCard
    ? {
        stage: liveStage,
        coordinatorLabel,
        summary:
          coordinatorReceiptState?.summary ||
          (receiptEventIsFresh ? latestReceiptEvent.payload.summary : '') ||
          '',
        specialistCount:
          coordinatorReceiptState?.specialistCount ??
          (receiptEventIsFresh ? latestReceiptEvent.payload.specialistCount : undefined) ??
          activeSpecialists.length,
        startedAt:
          coordinatorReceiptState?.startedAt ||
          latestCustomerTurnAt ||
          (receiptEventIsFresh ? latestReceiptEvent.createdAt : null) ||
          new Date().toISOString(),
        activeSpecialists,
      }
    : null

  return {
    coordinatorLabel,
    specialists,
    activeSpecialists,
    coordinatorReceipt,
    opsFeed,
    canvasActivities: Array.from(canvasActivityByAgent.values()),
  }
}

export function renderCoordinatorReceiptCard({ receipt, onJumpToFile }) {
  if (!receipt) return null
  const card = document.createElement('div')
  card.id = 'coordinator-receipt-card'
  card.className = 'coordinator-receipt-card'
  card.dataset.stage = receipt.stage || 'received'
  if (receipt.startedAt) {
    card.dataset.startedAt = receipt.startedAt
  }

  const head = document.createElement('div')
  head.className = 'crc-head'

  const titleWrap = document.createElement('div')
  titleWrap.className = 'crc-title-wrap'
  const pulse = document.createElement('span')
  pulse.className = 'crc-pulse-dot'
  pulse.setAttribute('aria-hidden', 'true')
  const title = document.createElement('span')
  title.className = 'crc-title'
  title.textContent = `${receipt.coordinatorLabel || '专属顾问'} 已接单处理中`
  titleWrap.append(pulse, title)

  const timerEl = document.createElement('span')
  timerEl.className = 'crc-timer mono'
  timerEl.dataset.crcTimer = 'true'
  timerEl.textContent = formatElapsedCompact(receipt.startedAt)

  head.append(titleWrap, timerEl)
  card.appendChild(head)

  // Stage progression stepper
  const stepper = document.createElement('div')
  stepper.className = 'crc-stepper'
  const activeIdx = Math.max(
    0,
    COORDINATOR_STAGES.findIndex((s) => s.id === receipt.stage),
  )
  COORDINATOR_STAGES.forEach((st, idx) => {
    const step = document.createElement('div')
    step.className = `crc-step${idx < activeIdx ? ' is-done' : idx === activeIdx ? ' is-active' : ''}`
    step.dataset.stageId = st.id
    const dot = document.createElement('span')
    dot.className = 'crc-step-dot'
    dot.textContent = idx < activeIdx ? '✓' : String(idx + 1)
    const lbl = document.createElement('span')
    lbl.className = 'crc-step-label'
    lbl.textContent = st.label
    step.append(dot, lbl)
    stepper.appendChild(step)
  })
  card.appendChild(stepper)

  if (receipt.summary) {
    const summaryEl = document.createElement('div')
    summaryEl.className = 'crc-summary'
    summaryEl.textContent = receipt.summary
    card.appendChild(summaryEl)
  }

  if (Array.isArray(receipt.activeSpecialists) && receipt.activeSpecialists.length > 0) {
    const pillsRow = document.createElement('div')
    pillsRow.className = 'crc-specialist-pills'
    for (const sp of receipt.activeSpecialists) {
      const pill = document.createElement(sp.targetFileId ? 'button' : 'span')
      if (sp.targetFileId) {
        pill.type = 'button'
        pill.addEventListener('click', () => onJumpToFile?.(sp.targetFileId, sp))
      }
      pill.className = `crc-specialist-pill tone-${sp.tone || 'neutral'}`
      const stateText = SPECIALIST_STATE_LABELS[sp.state] || sp.state
      pill.textContent = `${sp.label} · ${stateText}`
      pillsRow.appendChild(pill)
    }
    card.appendChild(pillsRow)
  }

  return card
}

export function renderLiveTeamBar(
  barEl,
  {
    specialists = [],
    sseStatus = 'idle',
    opsCount = 0,
    opsExpanded = false,
    onToggleOps,
    onJumpToFile,
  } = {},
) {
  if (!barEl) return
  barEl.textContent = ''

  const showSseBadge = sseStatus === 'reconnecting'
  if ((!specialists || specialists.length === 0) && !showSseBadge && opsCount === 0) {
    barEl.classList.add('hidden')
    return
  }

  barEl.classList.remove('hidden')

  const inner = document.createElement('div')
  inner.className = 'live-team-bar-inner'

  const rosterWrap = document.createElement('div')
  rosterWrap.className = 'live-team-roster'
  rosterWrap.setAttribute('role', 'list')
  rosterWrap.setAttribute('aria-label', '专才协同实时状态')

  for (const sp of specialists) {
    const isClickable = Boolean(sp.targetFileId && typeof onJumpToFile === 'function')
    const chip = document.createElement(isClickable ? 'button' : 'div')
    if (isClickable) {
      chip.type = 'button'
      chip.title = `点击查看「${sp.label}」正在处理的文档`
      chip.addEventListener('click', () => onJumpToFile(sp.targetFileId, sp))
    }
    chip.className = `live-team-chip state-${sp.state || 'idle'} tone-${sp.tone || 'neutral'}${isClickable ? ' is-clickable' : ''}`
    chip.setAttribute('role', 'listitem')
    chip.dataset.specialistRole = sp.role

    const top = document.createElement('div')
    top.className = 'live-team-chip-top'

    const dot = document.createElement('span')
    dot.className = 'live-team-dot'
    dot.setAttribute('aria-hidden', 'true')

    const name = document.createElement('span')
    name.className = 'live-team-name'
    name.textContent = sp.label

    const statePill = document.createElement('span')
    statePill.className = `live-team-state-pill state-${sp.state || 'idle'}`
    statePill.textContent = SPECIALIST_STATE_LABELS[sp.state] || sp.state || '待命'

    top.append(dot, name, statePill)
    chip.appendChild(top)

    const detailText = sp.targetSection || (sp.state !== 'idle' ? sp.summary : '')
    if (detailText) {
      const detail = document.createElement('div')
      detail.className = 'live-team-detail'
      detail.textContent = detailText
      detail.title = detailText
      chip.appendChild(detail)
    }

    rosterWrap.appendChild(chip)
  }

  inner.appendChild(rosterWrap)

  const rightControls = document.createElement('div')
  rightControls.className = 'live-team-controls'

  if (showSseBadge) {
    const ssePill = document.createElement('span')
    ssePill.className = 'sse-reconnect-pill'
    ssePill.textContent = '实时通道重连中…'
    rightControls.appendChild(ssePill)
  }

  if (opsCount > 0 || typeof onToggleOps === 'function') {
    const opsBtn = document.createElement('button')
    opsBtn.type = 'button'
    opsBtn.id = 'btn-toggle-live-ops'
    opsBtn.className = `live-ops-toggle-btn${opsExpanded ? ' is-expanded' : ''}`
    opsBtn.setAttribute('aria-expanded', String(Boolean(opsExpanded)))
    opsBtn.textContent = opsExpanded ? `收起动态 (${opsCount})` : `协同动态 (${opsCount})`
    opsBtn.addEventListener('click', () => onToggleOps?.())
    rightControls.appendChild(opsBtn)
  }

  if (rightControls.childNodes.length > 0) {
    inner.appendChild(rightControls)
  }

  barEl.appendChild(inner)
}

export function renderLiveOpsFeed(
  feedEl,
  {
    opsFeed = [],
    expanded = false,
    onToggleExpand,
    onJumpToFile,
  } = {},
) {
  if (!feedEl) return
  feedEl.textContent = ''

  if (!Array.isArray(opsFeed) || opsFeed.length === 0) {
    feedEl.classList.add('hidden')
    return
  }

  feedEl.classList.remove('hidden')
  feedEl.classList.toggle('is-expanded', Boolean(expanded))

  const latest = opsFeed[opsFeed.length - 1]
  const bar = document.createElement('div')
  bar.className = 'live-ops-summary-bar'

  const left = document.createElement('div')
  left.className = 'live-ops-summary-left'
  const badge = document.createElement('span')
  badge.className = 'live-ops-count-pill'
  badge.textContent = `协同记录 ${opsFeed.length}`

  const preview = document.createElement('span')
  preview.className = 'live-ops-latest-preview'
  preview.textContent = describeOpsItemCompact(latest)
  left.append(badge, preview)

  if (!expanded && typeof onToggleExpand === 'function') {
    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.className = 'live-ops-expand-btn'
    toggleBtn.textContent = '展开实况'
    toggleBtn.addEventListener('click', () => onToggleExpand())
    bar.append(left, toggleBtn)
  } else {
    bar.append(left)
  }
  feedEl.appendChild(bar)

  if (!expanded) return

  const list = document.createElement('div')
  list.className = 'live-ops-list'
  // Show newest items first for quick inspection of QA challenges & handoffs
  const ordered = [...opsFeed].reverse()
  for (const item of ordered) {
    const row = document.createElement('div')
    row.className = `live-ops-item kind-${item.kind}${item.outcome ? ` outcome-${item.outcome}` : ''}`
    row.dataset.opsSeq = String(item.seq || '')

    const head = document.createElement('div')
    head.className = 'live-ops-item-head'

    const tag = document.createElement('span')
    tag.className = `live-ops-kind-tag kind-${item.kind}${item.outcome ? ` outcome-${item.outcome}` : ''}`
    if (item.kind === 'agent_challenge') {
      tag.textContent = `${CHALLENGE_OUTCOME_LABELS[item.outcome] || '质检复核'} · 第${item.round || 1}轮`
    } else if (item.kind === 'agent_handoff') {
      tag.textContent = '专才交接'
    } else if (item.kind === 'canvas_activity') {
      tag.textContent = CANVAS_ACTION_LABELS[item.action] || '画布联动'
    } else if (item.kind === 'file_updated') {
      tag.textContent = item.version ? `新版发布 · ${item.version}` : '文档更新'
    } else {
      tag.textContent = SPECIALIST_STATE_LABELS[item.status] || '协同动态'
    }

    const actors = document.createElement('span')
    actors.className = 'live-ops-actors'
    if (item.kind === 'agent_challenge') {
      actors.textContent = `${item.challengerLabel} → ${item.targetLabel}`
    } else if (item.kind === 'agent_handoff') {
      actors.textContent = `${item.fromLabel} → ${item.toLabel}`
    } else {
      actors.textContent = item.agentLabel || '团队协同'
    }

    const time = document.createElement('span')
    time.className = 'live-ops-time mono'
    time.textContent = formatTime(item.createdAt)

    head.append(tag, actors, time)
    row.appendChild(head)

    if (item.targetSection || item.filename) {
      const targetLine = document.createElement('div')
      targetLine.className = 'live-ops-target'
      targetLine.textContent = [item.filename, item.targetSection || item.sectionTitle]
        .filter(Boolean)
        .join(' · ')
      row.appendChild(targetLine)
    }

    const bodyText =
      item.kind === 'agent_challenge'
        ? item.issueSummary
        : item.kind === 'agent_handoff'
          ? item.reason
          : item.summary
    if (bodyText) {
      const body = document.createElement('div')
      body.className = 'live-ops-body'
      body.textContent = bodyText
      row.appendChild(body)
    }

    if (item.kind === 'agent_challenge' && item.rewriteInstruction) {
      const rewrite = document.createElement('div')
      rewrite.className = 'live-ops-rewrite'
      rewrite.textContent = `重写指令：${item.rewriteInstruction}`
      row.appendChild(rewrite)
    }

    const jumpTargetId = item.targetFileId || item.targetId || item.fileId
    if (jumpTargetId && typeof onJumpToFile === 'function') {
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'live-ops-jump-btn'
      jumpBtn.textContent = item.kind === 'file_updated' ? '查看新版 / 红绿对比 ↗' : '定位到文稿 ↗'
      jumpBtn.addEventListener('click', () =>
        onJumpToFile(jumpTargetId, item, { diff: item.kind === 'file_updated' && Boolean(item.previousFileId) }),
      )
      row.appendChild(jumpBtn)
    }

    list.appendChild(row)
  }

  feedEl.appendChild(list)
}

function describeOpsItemCompact(item) {
  if (!item) return ''
  if (item.kind === 'agent_challenge') {
    const lbl = CHALLENGE_OUTCOME_LABELS[item.outcome] || '质检复核'
    return `${lbl}：${item.challengerLabel} → ${item.targetLabel}（${item.issueSummary}）`
  }
  if (item.kind === 'agent_handoff') {
    return `${item.fromLabel} 交接给 ${item.toLabel}：${item.reason}`
  }
  if (item.kind === 'file_updated') {
    return `${item.agentLabel ? `${item.agentLabel} ` : ''}更新了《${item.filename}》${item.version ? ` (${item.version})` : ''}`
  }
  if (item.kind === 'canvas_activity') {
    const act = CANVAS_ACTION_LABELS[item.action] || '处理中'
    return `${item.agentLabel} ${act} ${item.sectionTitle || item.filename || ''}`.trim()
  }
  return `${item.agentLabel}：${item.summary || SPECIALIST_STATE_LABELS[item.status] || ''}`
}
