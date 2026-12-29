// Renderer for `approval_gate` and `revision_quote` interactive cards.

import {
  formatYuan,
  formatYuanShort,
  isBillingEnabled,
  isPaygContainer,
} from '../state.js'
import { buildApprovalPaySheet } from './approval-checkout.js'
import {
  APPROVAL_STATUS_LABELS,
  DELEGATION_LEVEL_LABELS,
  localizeLabel,
  resolveOpsApprovalSummary,
  sanitizeCardCopy,
} from './helpers.js'

function resolveApprovalStatus({ cardId, card, locked, project, events }) {
  const list = Array.isArray(events) ? events : []
  const matchingResponse = list.find(
    (e) => e?.payload?.kind === 'card_response' && e.payload.cardId === cardId,
  )
  const callbackEvent = list
    .filter((e) => e?.actor?.role === 'system' && e?.payload?.kind === 'text' && e?.payload?.meta?.callbackStatus)
    .pop()

  if (project?.intakeData?.signalCase?.status === 'recovered_upstream' || card.approvalStatus === 'recovered_upstream') {
    return 'recovered_upstream'
  }
  if (callbackEvent?.payload?.meta?.callbackStatus === 'sent') return 'callback_sent'
  if (callbackEvent?.payload?.meta?.callbackStatus === 'failed') return 'callback_failed'
  if (matchingResponse) return matchingResponse.payload.action === 'reject' ? 'rejected' : 'approved'
  if (locked) return project?.status === 'cancelled' ? 'rejected' : 'approved'
  return card.approvalStatus || 'pending'
}

export function renderApprovalGate(
  box,
  cardId,
  card,
  locked,
  {
    project,
    definition = null,
    events = [],
    credits,
    quotaBlocked = false,
    onRespondCard,
    onDevSimulatedCheckout,
    onEpayPayForCard,
    onOpenCredits,
    onFocusOpsApproval,
  },
) {
  const billingEnabled = isBillingEnabled(definition)
  const isOpsCanvasPlugin = definition?.canvasPluginId === 'ops-canvas'
  const delegationLevel = card.delegationLevel || definition?.gatePolicy?.delegationLevel || null
  const zeroSecretIsolated =
    typeof card.zeroSecretIsolated === 'boolean'
      ? card.zeroSecretIsolated
      : definition?.gatePolicy?.zeroSecretIsolation
  const approvalStatus = resolveApprovalStatus({ cardId, card, locked, project, events })

  if (isOpsCanvasPlugin) {
    const existingSummary = box.querySelector('.studio-card-summary')
    if (existingSummary) {
      const cleanSummary = sanitizeCardCopy(card.summary || card.description, { definition })
      existingSummary.textContent =
        !cleanSummary || /审核.*放行|决定是否放行|取证完成/.test(cleanSummary)
          ? '已完成异常取证，建议禁用异常渠道并切换至高真缓存推荐渠道。'
          : cleanSummary
    }
  } else if (!billingEnabled) {
    const existingSummary = box.querySelector('.studio-card-summary')
    if (existingSummary) {
      existingSummary.textContent = resolveOpsApprovalSummary({
        approvalStatus,
        rawSummary: sanitizeCardCopy(card.summary || card.description, { definition }),
      })
    }
  }

  if (!billingEnabled || card.delegationLevel || card.approvalStatus) {
    const metaStrip = document.createElement('div')
    metaStrip.className = 'approval-gate-meta-strip'
    if (delegationLevel) {
      const delBadge = document.createElement('span')
      delBadge.className = `ops-badge ops-badge-delegation level-${delegationLevel}`
      delBadge.textContent = DELEGATION_LEVEL_LABELS[delegationLevel] || delegationLevel
      metaStrip.appendChild(delBadge)
    }
    if (zeroSecretIsolated) {
      const secBadge = document.createElement('span')
      secBadge.className = 'ops-badge ops-badge-secret'
      secBadge.textContent = '零生产密钥隔离'
      metaStrip.appendChild(secBadge)
    }
    const statusBadge = document.createElement('span')
    statusBadge.className = `ops-badge ops-badge-status status-${approvalStatus}`
    statusBadge.textContent = APPROVAL_STATUS_LABELS[approvalStatus] || approvalStatus
    metaStrip.appendChild(statusBadge)
    box.appendChild(metaStrip)
  }

  if (card.scopeItems?.length) {
    const scopeList = document.createElement('ul')
    scopeList.className = 'scope-check-list'
    for (const item of card.scopeItems) {
      const li = document.createElement('li')
      li.className = item.included === false ? 'is-excluded' : 'is-included'
      const mark = document.createElement('span')
      if (isOpsCanvasPlugin) {
        if (item.included === false || approvalStatus === 'rejected' || approvalStatus === 'recovered_upstream') {
          mark.className = 'scope-mark is-excluded-mark'
          mark.textContent = '—'
        } else if (approvalStatus === 'approved' || approvalStatus === 'callback_sent') {
          mark.className = 'scope-mark is-done-mark'
          mark.textContent = '✓'
        } else {
          mark.className = 'scope-mark is-pending-dot'
          mark.textContent = '•'
        }
      } else {
        mark.className = 'scope-mark'
        mark.textContent = item.included === false ? '—' : '✓'
      }
      const text = document.createElement('span')
      const rawLine = `${item.label}${item.detail ? `：${item.detail}` : ''}`
      text.textContent = rawLine.replace(/\s*->\s*/g, ' → ')
      li.append(mark, text)
      scopeList.appendChild(li)
    }
    box.appendChild(scopeList)
  }

  if (isOpsCanvasPlugin) {
    if (!locked && approvalStatus === 'pending') {
      const actions = document.createElement('div')
      actions.className = 'card-actions-row ops-card-delegate-row'
      const openCanvasBtn = document.createElement('button')
      openCanvasBtn.type = 'button'
      openCanvasBtn.className = 'btn btn-touch ops-open-canvas-gate-btn'
      openCanvasBtn.textContent = '在成果画布中审批 →'
      openCanvasBtn.addEventListener('click', () => {
        onFocusOpsApproval?.()
      })
      actions.appendChild(openCanvasBtn)
      box.appendChild(actions)
    }
    return
  }

  const quoteCredits = billingEnabled ? Number(card.quote?.credits || 0) : 0
  const cpy = card.quote?.creditsPerYuan || 100

  if (billingEnabled && card.quote) {
    const qBox = document.createElement('div')
    qBox.className = 'studio-quote-box'

    const topRow = document.createElement('div')
    topRow.className = 'studio-quote-top'
    const lbl = document.createElement('span')
    lbl.className = 'studio-quote-label'
    lbl.textContent = '服务报价'
    const price = document.createElement('span')
    price.className = 'studio-quote-price'
    price.textContent = formatYuan(quoteCredits, cpy)
    topRow.append(lbl, price)
    qBox.appendChild(topRow)

    const subCredits = document.createElement('div')
    subCredits.className = 'studio-quote-sub'
    subCredits.textContent =
      quoteCredits === 0
        ? isPaygContainer(definition)
          ? '确认后即可上传材料并启动制作（按实际算力计费）'
          : '确认后即可上传材料并启动制作'
        : '托管担保 · 确认验收后结算，取消自动退回'
    qBox.appendChild(subCredits)

    if (card.quote.breakdown?.length) {
      const ul = document.createElement('ul')
      ul.className = 'studio-quote-breakdown'
      for (const b of card.quote.breakdown) {
        const li = document.createElement('li')
        li.textContent = `${b.label}：${formatYuanShort(b.credits, cpy)}${b.note ? `（${b.note}）` : ''}`
        ul.appendChild(li)
      }
      qBox.appendChild(ul)
    }
    if (card.quote.note) {
      const note = document.createElement('div')
      note.className = 'muted small'
      note.style.marginTop = '6px'
      note.textContent = card.quote.note
      qBox.appendChild(note)
    }
    box.appendChild(qBox)
  }

  if (locked || approvalStatus === 'recovered_upstream') return

  const balance = Number(credits?.account?.balanceCredits || 0)
  const needsPayment = billingEnabled && quoteCredits > 0 && balance < quoteCredits
  const topupCfg = credits?.topupConfig || {}
  const allowDevSim = Boolean(topupCfg.allowDevSimulatedPayment)
  const epayEnabled = Boolean(topupCfg.epayEnabled)

  const commentInput = document.createElement('input')
  commentInput.type = 'text'
  commentInput.className = 'card-comment-input'
  commentInput.placeholder = billingEnabled
    ? '可选：补充要求或备注给顾问…'
    : '可选：填写审批理由或执行备注…'

  const actions = document.createElement('div')
  actions.className = 'card-actions-row'
  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  const primaryBtn = document.createElement('button')
  primaryBtn.type = 'button'
  primaryBtn.className = 'btn btn-primary btn-touch'
  const shadowBlocked = delegationLevel === 'shadow'
  if (quotaBlocked || shadowBlocked) primaryBtn.disabled = true
  if (shadowBlocked) {
    primaryBtn.title = 'Shadow 模式（只查不动）下不可批准执行'
  }
  const localizedApprove = !billingEnabled
    ? card.approveLabel && card.approveLabel !== 'Approve & Continue'
      ? localizeLabel(card.approveLabel)
      : '批准执行'
    : quoteCredits === 0 && card.approveLabel === 'Approve & Continue'
      ? '确认并开始'
      : localizeLabel(card.approveLabel)
  primaryBtn.textContent = needsPayment
    ? `确认下单并付款 ${formatYuanShort(quoteCredits, cpy)}`
    : localizedApprove || (billingEnabled ? (quoteCredits === 0 ? '确认并开始' : '确认方案并开始') : '批准执行')

  const paySheet = buildApprovalPaySheet({
    project,
    cardId,
    quoteCredits,
    balance,
    cpy,
    needsPayment,
    allowDevSim,
    epayEnabled,
    primaryBtn,
    errEl,
    onDevSimulatedCheckout,
    onEpayPayForCard,
  })

  const showReviseBtn = billingEnabled || (card.reviseLabel && card.reviseLabel !== 'Request Revision')
  const reviseBtn = document.createElement('button')
  reviseBtn.type = 'button'
  reviseBtn.className = 'btn btn-secondary btn-touch'
  reviseBtn.textContent = localizeLabel(card.reviseLabel) || '调整方案'
  if (quotaBlocked) reviseBtn.disabled = true

  const setButtonsDisabled = (disabled) => {
    for (const b of actions.querySelectorAll('button')) {
      if (disabled) {
        b.disabled = true
      } else {
        b.disabled = (b === primaryBtn && (quotaBlocked || shadowBlocked)) || (b === reviseBtn && quotaBlocked)
      }
    }
  }

  primaryBtn.addEventListener('click', async () => {
    errEl.classList.add('hidden')
    if (needsPayment && (allowDevSim || epayEnabled)) {
      paySheet.classList.toggle('hidden')
      return
    }
    setButtonsDisabled(true)
    try {
      await onRespondCard(cardId, {
        action: 'approve',
        comment: commentInput.value.trim() || undefined,
      })
    } catch (err) {
      if (err.status === 402) {
        errEl.textContent = ''
        errEl.append(document.createTextNode(`余额不足（当前 ${formatYuan(balance, cpy)}），`))
        const link = document.createElement('button')
        link.type = 'button'
        link.className = 'link-btn'
        link.textContent = '查看充值方式'
        link.addEventListener('click', () => onOpenCredits?.())
        errEl.appendChild(link)
      } else {
        errEl.textContent = err.message
      }
      errEl.classList.remove('hidden')
      setButtonsDisabled(false)
    }
  })

  reviseBtn.addEventListener('click', async () => {
    setButtonsDisabled(true)
    errEl.classList.add('hidden')
    try {
      await onRespondCard(cardId, {
        action: 'request_revision',
        comment: commentInput.value.trim() || undefined,
      })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      setButtonsDisabled(false)
    }
  })

  const rejectBtn = document.createElement('button')
  rejectBtn.type = 'button'
  rejectBtn.className = 'btn btn-ghost btn-touch'
  rejectBtn.textContent = !billingEnabled
    ? card.rejectLabel && card.rejectLabel !== 'Cancel'
      ? localizeLabel(card.rejectLabel)
      : '驳回/维持现状'
    : localizeLabel(card.rejectLabel) || '暂不委托'
  rejectBtn.addEventListener('click', async () => {
    const comment = commentInput.value.trim()
    if (definition?.gatePolicy?.requireReasonOnReject && !comment) {
      errEl.textContent = '请先填写驳回理由。'
      errEl.classList.remove('hidden')
      commentInput.focus()
      return
    }
    setButtonsDisabled(true)
    errEl.classList.add('hidden')
    try {
      await onRespondCard(cardId, {
        action: 'reject',
        comment: comment || undefined,
      })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      setButtonsDisabled(false)
    }
  })

  if (showReviseBtn) {
    actions.append(primaryBtn, reviseBtn, rejectBtn)
  } else {
    actions.append(primaryBtn, rejectBtn)
  }
  box.append(commentInput, actions, paySheet, errEl)
}
