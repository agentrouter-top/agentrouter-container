// Proposed route/change diff, rollback plan, and human approval gate panel (`#ops-approval-panel`).

import { formatFullTime } from '../../state.js'
import { makeEl } from './probes-and-vendors.js'
import { buildStateFlowEl } from './signal-panel.js'

export function renderPlanGrid(data) {
  const isMp = Boolean(data.isMiniprogramDevops)
  const planGrid = makeEl('div', 'ops-plan-grid')

  const diffPanel = makeEl('section', 'ops-panel ops-diff-panel')
  diffPanel.id = 'ops-route-diff'
  diffPanel.appendChild(makeEl('h3', 'ops-panel-title', isMp ? '拟变更清单与目标版本' : '拟变更路由 Diff 预览'))
  diffPanel.appendChild(makeEl('p', 'ops-panel-sub', data.routeDiff.summary))
  if (isMp && (data.routeDiff.targetService || data.routeDiff.targetVersion)) {
    const tMeta = makeEl('div', 'ops-rollback-meta')
    if (data.routeDiff.targetService) tMeta.appendChild(makeEl('span', 'ops-meta-pill', `目标服务：${data.routeDiff.targetService}`))
    if (data.routeDiff.targetVersion) tMeta.appendChild(makeEl('span', 'ops-meta-pill', `目标版本：${data.routeDiff.targetVersion}`))
    diffPanel.appendChild(tMeta)
  }
  if (data.routeDiff.diffLines.length > 0) {
    const pre = makeEl('div', 'ops-diff-lines')
    for (const line of data.routeDiff.diffLines) {
      const cls = line.startsWith('+')
        ? 'ops-diff-line is-add'
        : line.startsWith('-')
          ? 'ops-diff-line is-del'
          : 'ops-diff-line'
      pre.appendChild(makeEl('div', cls, line))
    }
    diffPanel.appendChild(pre)
  } else {
    diffPanel.appendChild(makeEl('div', 'ops-empty-muted', isMp ? '暂无待审批变更项' : '暂无路由 Diff 条目'))
  }

  const rollbackPanel = makeEl('section', 'ops-panel ops-rollback-panel')
  rollbackPanel.id = 'ops-rollback-plan'
  rollbackPanel.appendChild(makeEl('h3', 'ops-panel-title', isMp ? '强制回滚预案与命令' : '一键回滚预案'))
  rollbackPanel.appendChild(makeEl('p', 'ops-panel-sub', data.rollbackPlan.summary))
  if (data.rollbackPlan.estimatedRtoSeconds !== null || data.rollbackPlan.targetChannelId !== null) {
    const rMeta = makeEl('div', 'ops-rollback-meta')
    if (data.rollbackPlan.targetChannelId !== null) {
      rMeta.appendChild(makeEl('span', 'ops-meta-pill', `回滚目标渠道 #${data.rollbackPlan.targetChannelId}`))
    }
    if (data.rollbackPlan.estimatedRtoSeconds !== null) {
      rMeta.appendChild(makeEl('span', 'ops-meta-pill', `预计恢复时间 ${data.rollbackPlan.estimatedRtoSeconds}s`))
    }
    rollbackPanel.appendChild(rMeta)
  }
  if (isMp && data.rollbackPlan.rollbackCommand) {
    const cmdBox = makeEl('code', 'mp-ops-rollback-cmd', data.rollbackPlan.rollbackCommand)
    cmdBox.id = 'mp-rollback-cmd'
    rollbackPanel.appendChild(cmdBox)
  } else if (isMp && data.approval.isOpenGate) {
    rollbackPanel.appendChild(makeEl('div', 'mp-ops-warn-pill', '尚未提供回滚命令，受控执行将被门禁拦截'))
  }
  if (data.rollbackPlan.steps.length > 0) {
    const ol = makeEl('ol', 'ops-rollback-steps')
    for (const s of data.rollbackPlan.steps) ol.appendChild(makeEl('li', '', s))
    rollbackPanel.appendChild(ol)
  }

  planGrid.append(diffPanel, rollbackPanel)
  return planGrid
}

function buildDecidedReceipt(data) {
  const receipt = makeEl('div', 'ops-approval-receipt')
  receipt.setAttribute('role', 'region')
  receipt.setAttribute('aria-label', '审批审计回执')

  const actionDecision = data.approval.isRecoveredUpstream
    ? { value: '上游恢复自动失效', tone: 'recovered_upstream' }
    : data.approval.status === 'rejected'
      ? { value: '驳回/维持现状', tone: 'rejected' }
      : { value: '批准执行', tone: 'approved' }
  const receiptRows = [
    { label: '审批结果', value: actionDecision.value, tone: actionDecision.tone },
  ]
  if (data.approval.operatorName) receiptRows.push({ label: '操作员', value: data.approval.operatorName })
  if (data.approval.decidedAt) receiptRows.push({ label: '处置时间', value: formatFullTime(data.approval.decidedAt) })
  if (data.approval.reason) {
    const formattedReason = String(data.approval.reason).replace(/([渠道至])\s+#(\d+)/g, '$1\u00A0#$2')
    receiptRows.push({ label: '审批理由', value: formattedReason })
  }
  if (data.approval.status === 'callback_sent') {
    receiptRows.push({ label: '回执状态', value: 'HTTP 200 · Webhook 签名回调已签收', tone: 'callback_sent' })
  } else if (data.approval.status === 'callback_failed') {
    receiptRows.push({ label: '回执状态', value: data.approval.callbackSummary || '回调投递失败', tone: 'callback_failed' })
  } else if (data.approval.isRecoveredUpstream) {
    receiptRows.push({ label: '归档说明', value: '探针自愈触发门禁自动失效', tone: 'recovered_upstream' })
  }

  for (const rowData of receiptRows) {
    const rowEl = makeEl('div', 'ops-receipt-row')
    rowEl.append(
      makeEl('span', 'ops-receipt-label', rowData.label),
      makeEl('span', `ops-receipt-val${rowData.tone ? ` tone-${rowData.tone}` : ''}`, rowData.value),
    )
    receipt.appendChild(rowEl)
  }
  return receipt
}

export function renderApprovalGatePanel({ data, viewState, getCurrentCtx, isDestroyed, renderAll }) {
  const isMp = Boolean(data.isMiniprogramDevops)
  const approvalPanel = makeEl('section', 'ops-panel ops-approval-panel')
  approvalPanel.id = 'ops-approval-panel'

  const isDecided = data.approval.status !== 'pending' || data.approval.isRecoveredUpstream
  const appHead = makeEl('div', 'ops-panel-head')
  appHead.appendChild(makeEl('h3', 'ops-panel-title', data.approval.title))
  if (!isDecided) {
    appHead.appendChild(
      makeEl('span', `ops-badge ops-badge-status status-${data.approval.status}`, data.approval.statusLabel),
    )
  }
  approvalPanel.appendChild(appHead)

  if (data.approval.status !== 'pending') {
    const panelFlow = buildStateFlowEl(data)
    panelFlow.classList.add('ops-approval-flow')
    approvalPanel.appendChild(panelFlow)
  }
  approvalPanel.appendChild(
    makeEl(
      'p',
      'ops-panel-sub',
      isDecided
        ? data.approval.isRecoveredUpstream
          ? '上游探针已恢复正常，原待审批处置方案已自动归档失效。'
          : isMp
            ? '以下为本次小工坊发布/服务器变更审批留痕摘要：'
            : '以下为本次受审计执行与留痕摘要：'
        : isMp
          ? '请核对变更范围、目标版本与强制回滚命令，填写审批备注后决定是否放行。'
          : '请核对候选商家对比矩阵、路由 Diff 与回滚预案，填写审批意见后决定是否放行。',
    ),
  )

  if (isDecided) {
    approvalPanel.appendChild(buildDecidedReceipt(data))
    return approvalPanel
  }

  if (!data.approval.cardId) {
    approvalPanel.appendChild(
      makeEl(
        'div',
        'ops-waiting-notice',
        isMp
          ? '只读巡检、Web/H5 预览与体验版二维码随时可用；当涉及正式上传或服务器变更时，专才将提交审批门禁卡。'
          : '等待协作专才完成取证并提交审批门禁卡后即可执行审批。',
      ),
    )
  }

  const reasonInput = makeEl('textarea', 'ops-approval-reason')
  reasonInput.id = 'ops-approval-reason'
  reasonInput.rows = 2
  reasonInput.placeholder = '输入审批理由或操作备注（审计留痕）…'
  reasonInput.value = viewState.reasonDraft || data.approval.reason || ''
  const controlsDisabled = !data.approval.isOpenGate || Boolean(viewState.submittingAction)
  reasonInput.disabled = controlsDisabled
  reasonInput.addEventListener('input', (e) => { viewState.reasonDraft = e.target.value || '' })
  approvalPanel.appendChild(reasonInput)

  const errEl = makeEl('p', `error-text${viewState.errorMessage ? '' : ' hidden'}`, viewState.errorMessage || '')
  errEl.id = 'ops-approval-error'
  approvalPanel.appendChild(errEl)

  const submitAction = async (action) => {
    const ctx = getCurrentCtx()
    if (isDestroyed() || !data.approval.cardId || !ctx?.respondToCard) return
    const reason = viewState.reasonDraft.trim()
    if (action === 'reject' && data.security.requireReasonOnReject && !reason) {
      viewState.errorMessage = '请先填写驳回理由。'
      renderAll()
      return
    }
    viewState.errorMessage = ''
    viewState.submittingAction = action
    renderAll()
    try {
      await ctx.respondToCard(data.approval.cardId, { action, comment: reason || undefined })
    } catch (err) {
      if (!isDestroyed()) {
        viewState.errorMessage = err?.message || (action === 'approve' ? '批准执行失败' : '驳回操作失败')
      }
    } finally {
      viewState.submittingAction = null
      if (!isDestroyed()) renderAll()
    }
  }

  const btnRow = makeEl('div', 'ops-approval-actions')
  const approveBtn = makeEl('button', 'btn btn-primary btn-touch', viewState.submittingAction === 'approve' ? '正在批准…' : '批准执行')
  approveBtn.type = 'button'
  approveBtn.id = 'btn-ops-approve'
  approveBtn.disabled = controlsDisabled || data.approval.shadowBlocked
  if (data.approval.shadowBlocked) approveBtn.title = 'Shadow 模式（只查不动）下禁止批准执行'
  approveBtn.addEventListener('click', () => void submitAction('approve'))

  const rejectBtn = makeEl('button', 'btn btn-soft-danger btn-touch', viewState.submittingAction === 'reject' ? '正在驳回…' : '驳回/维持现状')
  rejectBtn.type = 'button'
  rejectBtn.id = 'btn-ops-reject'
  rejectBtn.disabled = controlsDisabled
  rejectBtn.addEventListener('click', () => void submitAction('reject'))

  btnRow.append(approveBtn, rejectBtn)
  approvalPanel.appendChild(btnRow)
  return approvalPanel
}
