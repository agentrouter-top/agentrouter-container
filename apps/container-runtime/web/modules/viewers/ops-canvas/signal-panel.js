// Security/delegation header bar and failure signal evidence card (`#ops-signal-card`).

import { formatFullTime, formatTime } from '../../state.js'
import { SEVERITY_LABELS, makeEl } from './probes-and-vendors.js'

export function buildStateFlowEl(data) {
  const flow = makeEl('div', 'ops-state-flow')
  const steps = data.approval.isRecoveredUpstream
    ? [
        { id: 'pending', label: '待审批' },
        { id: 'recovered_upstream', label: '已上游恢复' },
      ]
    : [
        { id: 'pending', label: '待审批' },
        {
          id: data.approval.status === 'rejected' ? 'rejected' : 'approved',
          label: data.approval.status === 'rejected' ? '已驳回' : '已批准',
        },
        { id: 'callback_sent', label: '已回执' },
      ]

  steps.forEach((step, idx) => {
    if (idx > 0) {
      flow.appendChild(makeEl('span', 'ops-flow-sep', '→'))
    }
    const isActive =
      data.approval.status === step.id ||
      (data.approval.status === 'callback_failed' && step.id === 'approved')
    const pill = makeEl(
      'span',
      `ops-flow-step${isActive ? ` is-active status-${data.approval.status}` : ''}`,
      step.label,
    )
    flow.appendChild(pill)
  })
  return flow
}

export function renderSecurityBar(data) {
  const secBar = makeEl('section', 'ops-security-bar')
  secBar.setAttribute('aria-label', '安全边界与放权级别')

  const secLeft = makeEl('div', 'ops-security-badges')
  const delBadge = makeEl(
    'span',
    `ops-badge ops-badge-delegation level-${data.security.delegationLevel}`,
    data.security.delegationLabel,
  )
  secLeft.appendChild(delBadge)

  if (data.security.zeroSecretIsolated) {
    secLeft.appendChild(makeEl('span', 'ops-badge ops-badge-secret', '零生产密钥隔离'))
  }

  secBar.append(secLeft, buildStateFlowEl(data))
  return secBar
}

export function renderSignalEvidenceCard(data, getCurrentCtx) {
  const sigCard = makeEl('section', 'ops-panel ops-signal-card')
  sigCard.id = 'ops-signal-card'

  const sigHead = makeEl('div', 'ops-panel-head is-wrap')
  const sigTitleGroup = makeEl('div', 'ops-signal-title-group')
  const sevPill = makeEl(
    'span',
    `ops-severity-pill severity-${data.signal.severity}`,
    SEVERITY_LABELS[data.signal.severity] || data.signal.severity,
  )
  const probePill = makeEl(
    'span',
    `ops-probe-pill tone-${data.signal.probeMeta.tone}`,
    `${data.signal.probeMeta.label} (${data.signal.probeMeta.code})`,
  )
  const occBadge = makeEl('span', 'ops-occurrence-pill', `共 ${data.signal.occurrenceCount} 次告警`)
  occBadge.id = 'ops-occurrence-count'
  occBadge.dataset.count = String(data.signal.occurrenceCount)
  sigTitleGroup.append(sevPill, probePill, occBadge)

  const rawProbeBtn = makeEl('button', 'ops-btn-subtle', '查看原始探针日志')
  rawProbeBtn.type = 'button'
  rawProbeBtn.id = 'btn-ops-raw-probe'
  rawProbeBtn.addEventListener('click', () => {
    const ctx = getCurrentCtx()
    if (data.rawProbeFiles.length > 0 && ctx?.openFile) {
      void ctx.openFile(data.rawProbeFiles[0].id)
    } else {
      ctx?.openSpaceDrawer?.('project')
    }
  })
  sigHead.append(sigTitleGroup, rawProbeBtn)
  sigCard.appendChild(sigHead)

  sigCard.appendChild(makeEl('p', 'ops-signal-summary', data.signal.probeMeta.summaryLabel))

  const sigMetaGrid = makeEl('div', 'ops-meta-strip')
  const metaFields = [
    { label: '事件类型', value: data.signal.eventType, wide: false },
    { label: '告警对象', value: data.signal.subject, wide: false },
    { label: '合单键', value: data.signal.dedupeKey, wide: true },
    { label: 'Trace ID', value: data.signal.traceId, wide: true },
  ]
  for (const field of metaFields) {
    const cell = makeEl('div', `ops-meta-cell${field.wide ? ' is-wide' : ''}`)
    const valEl = makeEl('code', 'ops-meta-val', String(field.value || '-'))
    valEl.title = String(field.value || '-')
    cell.append(makeEl('span', 'ops-meta-label', field.label), valEl)
    sigMetaGrid.appendChild(cell)
  }
  sigCard.appendChild(sigMetaGrid)

  const evGrid = makeEl('div', 'ops-evidence-grid')
  for (const ev of data.signal.evidence) {
    const tile = makeEl('div', `ops-evidence-tile tone-${ev.tone}`)
    tile.append(
      makeEl('div', 'ops-evidence-label', ev.label),
      makeEl('div', 'ops-evidence-value', ev.value),
    )
    evGrid.appendChild(tile)
  }
  sigCard.appendChild(evGrid)

  const tlHead = makeEl('div', 'ops-subhead', `合单发生时间线（共 ${data.signal.occurrenceCount} 次）`)
  const tlList = makeEl('div', 'ops-occurrence-timeline')
  tlList.id = 'ops-occurrence-timeline'
  if (data.signal.timeline.length === 0) {
    tlList.appendChild(makeEl('div', 'ops-empty-muted', '暂无合单时间线明细'))
  } else {
    for (const item of data.signal.timeline) {
      const row = makeEl('div', 'ops-tl-row')
      const badge = makeEl(
        'span',
        `ops-tl-tag${item.coalesced ? ' is-coalesced' : ''}`,
        item.coalesced ? '合单追加' : '首次建单',
      )
      const evTypeEl = makeEl('code', 'ops-tl-code', item.eventType)
      const traceEl = makeEl('code', 'ops-tl-trace', item.traceId)
      const timeEl = makeEl(
        'span',
        'ops-tl-time',
        formatFullTime(item.occurredAt) || formatTime(item.occurredAt) || '-',
      )
      row.append(badge, evTypeEl, traceEl, timeEl)
      if (item.summary) {
        row.appendChild(makeEl('span', 'ops-tl-summary', item.summary))
      }
      tlList.appendChild(row)
    }
  }
  sigCard.append(tlHead, tlList)
  return sigCard
}

const PRESERVED_FOCUS_IDS = new Set(['ops-approval-reason', 'ops-vendor-search'])

export function fileIdentityKey(file) {
  if (!file || file.isVirtualOpsCanvas) return ''
  return `${file.id || ''}:${file.updatedAt || ''}:${file.version || ''}`
}

export function captureEditableFocus(root) {
  const active = typeof document !== 'undefined' ? document.activeElement : null
  if (!active || !active.id || !PRESERVED_FOCUS_IDS.has(active.id)) return null
  const inRoot =
    typeof root.contains === 'function'
      ? root.contains(active)
      : typeof root.querySelector === 'function'
        ? root.querySelector(`#${active.id}`) === active
        : true
  if (!inRoot) return null
  return {
    id: active.id,
    selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
    selectionDirection:
      typeof active.selectionDirection === 'string' ? active.selectionDirection : undefined,
  }
}

export function restoreEditableFocus(root, snapshot) {
  if (!snapshot) return
  const nextEl =
    typeof root.querySelector === 'function' ? root.querySelector(`#${snapshot.id}`) : null
  if (!nextEl || nextEl.disabled || typeof nextEl.focus !== 'function') return
  try {
    nextEl.focus({ preventScroll: true })
  } catch {
    nextEl.focus()
  }
  if (snapshot.selectionStart !== null && typeof nextEl.setSelectionRange === 'function') {
    const len = String(nextEl.value || '').length
    const start = Math.max(0, Math.min(snapshot.selectionStart, len))
    const end = Math.max(start, Math.min(snapshot.selectionEnd ?? start, len))
    try {
      nextEl.setSelectionRange(start, end, snapshot.selectionDirection)
    } catch {
      // Ignore selection restoration errors on stub DOM environments.
    }
  }
}

export function syncOpsToolbarActions(ctx) {
  const actionsEl = ctx?.toolbarActionsEl
  if (!actionsEl) return
  actionsEl.replaceChildren()
  if (ctx?.file && !ctx.file.isVirtualOpsCanvas) {
    const dlLink = makeEl('a', 'canvas-tool-btn ops-download-json-btn', '下载决策 JSON')
    dlLink.id = 'btn-canvas-download'
    dlLink.href = ctx.getDownloadUrl(ctx.file.id)
    dlLink.target = '_blank'
    dlLink.rel = 'noopener noreferrer'
    dlLink.setAttribute('download', '')
    actionsEl.appendChild(dlLink)
  }
}
