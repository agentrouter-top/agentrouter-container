// Warm mobile-first renderers for Interactive Cards (Website 2).
// Covers all 5 protocol card types (analysis_report, clarification_form, approval_gate,
// deliverable_bundle, vault_proposal) + graceful fallbacks.

import { buildFileDownloadUrl, buildFileExportUrl } from './api.js'
import {
  downloadLatestDeliverablesBundle,
  isArchivedOrSupersededDeliverablePath,
  isLatestDeliverableBundleEvent,
} from '../features/v5-shell/latest-bundle-helper.js'
import {
  createInitialIgaState,
  normalizeDesignComparisonSpec,
  renderIgaComparisonCard,
} from '../features/v5-stream/iga-comparison-card.js'
import {
  computeNextRevisionInfo,
  formatBytes,
  formatCredits,
  formatYuan,
  formatYuanShort,
  isBillingEnabled,
  isPaygContainer,
  isProjectClosed,
  isProjectQuotaBlocked,
} from './state.js'
import { sanitizeCustomerText } from './team-ops.js'
import {
  getFileExtension,
  isCanvasPreviewableFile,
  showPreExportGuardDialog,
} from './workspace-canvas.js'

export function sanitizeCardCopy(raw, { stripMdExt = true, definition = null } = {}) {
  let text = sanitizeCustomerText(raw, { stripMdExt, definition })
  if (!text) return ''
  text = text.replace(/1\s*键/g, '一键')
  text = text.replace(/槽位/g, '待完善项')
  return text
}

export function resolveDeliverablePlaceholderCount(card, file = null) {
  const direct = Number(file?.placeholderCount ?? card?.placeholderCount)
  if (Number.isFinite(direct) && direct > 0) return Math.floor(direct)
  if (Array.isArray(card?.metrics)) {
    for (const m of card.metrics) {
      const lbl = String(m?.label || '')
      if (/待替换|待完善|占位/.test(lbl)) {
        const val = Number(m?.value)
        if (Number.isFinite(val) && val > 0) return Math.floor(val)
      }
    }
  }
  return 0
}

const CARD_LABEL_ZH = {
  'Request Changes': '提交修改意见',
  'Save Selected to Vault': '写入企业资料库',
  Skip: '暂不保存',
  'Approve & Continue': '确认下单并付款',
  'Request Revision': '调整方案',
  Cancel: '暂不委托',
  Submit: '提交信息',
}

export const DELEGATION_LEVEL_LABELS = {
  shadow: 'Shadow · 只查不动',
  approval_always: 'Approval-Always · 默认锁定常开',
  single_rule_whitelist: 'Single-Rule Whitelist · 单条白名单',
}

export const APPROVAL_STATUS_LABELS = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已驳回',
  callback_sent: '已回执',
  callback_failed: '回执失败',
  recovered_upstream: '已上游恢复',
}

export function resolveOpsApprovalSummary({ approvalStatus = 'pending', rawSummary = '' } = {}) {
  switch (approvalStatus) {
    case 'approved':
      return '审批已通过，正在向受审计执行端发送变更回执…'
    case 'callback_sent':
      return '渠道切换提案已批准，变更审计记录已归档。'
    case 'rejected':
      return '已驳回本次切换提案，维持当前渠道与路由配置不变。'
    case 'recovered_upstream':
      return '上游探针已恢复正常，原待审批处置方案已自动归档失效。'
    case 'callback_failed':
      return '审批已通过，但受审计执行端回执发送失败，请核查运维通道。'
    case 'pending':
    default:
      return rawSummary || '所有拟执行变更须经人工审批放行，默认开启 Approval-Always 门禁。'
  }
}

function localizeLabel(label) {
  if (typeof label !== 'string' || !label) return label
  if (Object.prototype.hasOwnProperty.call(CARD_LABEL_ZH, label)) {
    return CARD_LABEL_ZH[label]
  }
  return label
}

export function resolveCardContributors({
  card,
  actor = null,
  eventSeq = null,
  events = [],
  definition = null,
} = {}) {
  const specMap = new Map()
  for (const s of definition?.agentProfile?.specialists || []) {
    if (s?.id) specMap.set(s.id, s)
  }

  const out = []
  const seen = new Set()
  const pushRole = (role, explicitLabel, summary) => {
    const key = role || explicitLabel
    if (!key || seen.has(key)) return
    seen.add(key)
    const spec = role ? specMap.get(role) : null
    const rawTone = spec?.tone || 'neutral'
    const calmTone = rawTone === 'reject' || spec?.canChallenge ? 'twilight' : rawTone
    out.push({
      role: role || explicitLabel,
      label: explicitLabel || spec?.label || role,
      tone: calmTone,
      summary: sanitizeCardCopy(summary || '', { definition }),
    })
  }

  if (Array.isArray(card?.contributors) && card.contributors.length > 0) {
    for (const c of card.contributors) {
      pushRole(c?.role, c?.label, c?.summary)
    }
    return out
  }

  const targetWaveId = actor?.waveId || null
  const upperSeq = Number.isFinite(Number(eventSeq)) ? Number(eventSeq) : Infinity
  const priorEvents = (Array.isArray(events) ? events : []).filter(
    (e) => e && (e.seq === undefined || Number(e.seq) < upperSeq),
  )

  for (const evt of priorEvents) {
    const p = evt?.payload
    if (!p) continue
    if (targetWaveId) {
      const evtWave = evt.actor?.waveId || p.waveId
      if (evtWave && evtWave !== targetWaveId) continue
    }
    if (p.kind === 'team_activity') {
      pushRole(p.agentRole, p.agentLabel)
    } else if (p.kind === 'agent_challenge') {
      pushRole(p.challengerRole, p.challengerLabel)
      pushRole(p.targetRole, p.targetLabel)
    }
  }

  if (actor?.agentRole || actor?.agentLabel) {
    pushRole(actor.agentRole, actor.agentLabel)
  }

  return out
}

export function renderInteractiveCard({
  cardId,
  card,
  isResponded,
  actor = null,
  eventSeq = null,
  project,
  definition,
  events,
  credits,
  onRespondCard,
  onDevSimulatedCheckout,
  onEpayPayForCard,
  onOpenCredits,
  onUploadFile,
  onOpenFileInCanvas,
  onFocusOpsApproval,
}) {
  const isOpsCanvasPlugin = definition?.canvasPluginId === 'ops-canvas'
  const box = document.createElement('div')
  const sevClass = card.type === 'analysis_report' && card.severity ? ` severity-${card.severity}` : ''
  box.className = `studio-card card-type-${card.type}${sevClass}${isOpsCanvasPlugin ? ' is-ops-canvas-card' : ''}`
  box.dataset.cardId = cardId
  box.dataset.cardType = card.type
  box.dataset.billingEnabled = String(isBillingEnabled(definition))

  const header = document.createElement('div')
  header.className = 'studio-card-header'
  const title = document.createElement('h3')
  title.className = 'studio-card-title'
  const isOpsGateCard =
    isOpsCanvasPlugin && (card.type === 'approval_gate' || card.type === 'revision_quote')
  title.textContent = isOpsGateCard
    ? '拟变更提案摘要'
    : sanitizeCardCopy(card.title, { definition }) || '服务卡片'
  header.appendChild(title)

  if (isResponded && card.type !== 'analysis_report' && !(card.type === 'approval_gate' && isOpsCanvasPlugin)) {
    const doneNote = document.createElement('span')
    doneNote.className = 'studio-card-done-pill'
    doneNote.textContent = '已确认'
    header.appendChild(doneNote)
  }
  box.appendChild(header)

  const contributors = resolveCardContributors({
    card,
    actor,
    eventSeq,
    events,
    definition,
  })
  if (contributors.length > 0) {
    const details = document.createElement('details')
    details.className = 'card-contributors-details'
    const summary = document.createElement('summary')
    summary.className = 'card-contributors-summary'
    summary.textContent = `协作详情（${contributors.length} 位专才参与）`
    details.appendChild(summary)

    const contribRow = document.createElement('div')
    contribRow.className = 'card-contributors-row'
    const prefix = document.createElement('span')
    prefix.className = 'card-contributors-prefix'
    prefix.textContent = '协同产出：'
    contribRow.appendChild(prefix)
    for (const c of contributors) {
      const pill = document.createElement('span')
      pill.className = `card-contributor-pill tone-${c.tone || 'neutral'}`
      pill.textContent = c.label
      if (c.summary) pill.title = c.summary
      contribRow.appendChild(pill)
    }
    details.appendChild(contribRow)
    box.appendChild(details)
  }

  if (card.summary || card.description) {
    const p = document.createElement('p')
    p.className = 'studio-card-summary'
    p.textContent = sanitizeCardCopy(card.summary || card.description, { definition })
    box.appendChild(p)
  }

  const locked = Boolean(isResponded || isProjectClosed(project))
  const quotaBlocked = !locked && isProjectQuotaBlocked(project)

  if (card.type === 'analysis_report' || card.type === 'result_review') {
    renderAnalysisReport(box, card, definition)
  } else if (card.type === 'clarification_form') {
    renderClarificationForm(box, cardId, card, locked || quotaBlocked, {
      onRespondCard,
      onUploadFile,
      project,
      quotaBlocked,
    })
  } else if (card.type === 'approval_gate' || card.type === 'revision_quote') {
    renderApprovalGate(box, cardId, card, locked, {
      project,
      definition,
      events,
      credits,
      quotaBlocked,
      onRespondCard,
      onDevSimulatedCheckout,
      onEpayPayForCard,
      onOpenCredits,
      onFocusOpsApproval,
    })
  } else if (card.type === 'deliverable_bundle') {
    renderDeliverableBundle(box, cardId, card, locked, {
      eventSeq,
      project,
      definition,
      events,
      quotaBlocked,
      onRespondCard,
      onOpenCredits,
      onUploadFile,
      onOpenFileInCanvas,
    })
  } else if (card.type === 'design_comparison') {
    renderDesignComparisonCard(box, cardId, card, locked, {
      definition,
      onRespondCard,
    })
  } else if (card.type === 'vault_proposal') {
    renderVaultProposal(box, cardId, card, locked, { onRespondCard })
  } else {
    const pre = document.createElement('pre')
    pre.className = 'small muted'
    pre.textContent = JSON.stringify(card, null, 2)
    box.appendChild(pre)
  }

  return box
}

function renderAnalysisReport(box, card, definition = null) {
  if (card.metrics?.length) {
    const grid = document.createElement('div')
    grid.className = 'card-metrics-grid'
    for (const m of card.metrics) {
      const cell = document.createElement('div')
      cell.className = 'card-metric-tile'
      const lbl = document.createElement('div')
      lbl.className = 'card-metric-label'
      lbl.textContent = m.label
      const val = document.createElement('div')
      val.className = 'card-metric-value'
      val.textContent = `${m.value}${m.unit ? ` ${m.unit}` : ''}`
      cell.append(lbl, val)
      grid.appendChild(cell)
    }
    box.appendChild(grid)
  }

  for (const sec of card.sections || []) {
    const div = document.createElement('div')
    div.className = 'studio-card-section'
    const h = document.createElement('h4')
    h.textContent = sanitizeCardCopy(sec.heading, { definition })
    div.appendChild(h)

    if (sec.body) {
      const p = document.createElement('p')
      p.textContent = sanitizeCardCopy(sec.body, { definition })
      div.appendChild(p)
    }
    if (sec.bullets?.length) {
      const ul = document.createElement('ul')
      ul.className = 'studio-list'
      for (const b of sec.bullets) {
        const li = document.createElement('li')
        li.textContent = sanitizeCardCopy(b, { definition })
        ul.appendChild(li)
      }
      div.appendChild(ul)
    }
    if (sec.items?.length) {
      const list = document.createElement('div')
      list.className = 'kv-card-list'
      for (const item of sec.items) {
        const row = document.createElement('div')
        row.className = `kv-card-item status-${item.status || 'neutral'}`
        const top = document.createElement('div')
        top.className = 'kv-card-top'
        const k = document.createElement('span')
        k.className = 'kv-card-key'
        k.textContent = item.key
        const v = document.createElement('span')
        v.className = 'kv-card-val'
        v.textContent = item.value
        top.append(k, v)
        row.appendChild(top)
        if (item.note) {
          const note = document.createElement('div')
          note.className = 'kv-card-note'
          note.textContent = item.note
          row.appendChild(note)
        }
        list.appendChild(row)
      }
      div.appendChild(list)
    }
    box.appendChild(div)
  }

  if (card.risks?.length) {
    const div = document.createElement('div')
    div.className = 'studio-card-section'
    const h = document.createElement('h4')
    h.textContent = '重点注意事项'
    div.appendChild(h)
    const list = document.createElement('div')
    list.className = 'risk-card-list'
    for (const r of card.risks) {
      const item = document.createElement('div')
      item.className = `risk-card risk-${r.level}`
      const t = document.createElement('div')
      t.className = 'risk-card-title'
      t.textContent = r.title
      const d = document.createElement('div')
      d.className = 'risk-card-detail'
      d.textContent = `${r.detail}${r.mitigation ? `（建议：${r.mitigation}）` : ''}`
      item.append(t, d)
      list.appendChild(item)
    }
    div.appendChild(list)
    box.appendChild(div)
  }

  if (card.nextStepHint) {
    const hint = document.createElement('p')
    hint.className = 'muted small'
    hint.style.marginTop = '10px'
    hint.textContent = card.nextStepHint
    box.appendChild(hint)
  }
}

function renderClarificationForm(box, cardId, card, locked, { onRespondCard, onUploadFile, project }) {
  const form = document.createElement('form')
  form.className = 'stack-sm'

  for (const field of card.fields || []) {
    const wrap = document.createElement('label')
    wrap.className = 'field'
    const span = document.createElement('span')
    span.textContent = field.label + (field.required ? ' *' : '')
    wrap.appendChild(span)

    let input
    if (field.type === 'textarea') {
      input = document.createElement('textarea')
      input.rows = 3
    } else if (field.type === 'select' || field.type === 'multiselect') {
      input = document.createElement('select')
      if (field.type === 'multiselect') input.multiple = true
      if (field.type === 'select') {
        const opt = document.createElement('option')
        opt.value = ''
        opt.textContent = '请选择'
        input.appendChild(opt)
      }
      for (const o of field.options || []) {
        const opt = document.createElement('option')
        opt.value = o.value
        opt.textContent = o.label
        input.appendChild(opt)
      }
    } else if (field.type === 'boolean') {
      input = document.createElement('input')
      input.type = 'checkbox'
    } else if (field.type === 'file') {
      input = document.createElement('input')
      input.type = 'file'
      input.multiple = true
    } else {
      input = document.createElement('input')
      input.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'
    }

    input.dataset.cardFieldId = field.id
    input.dataset.cardFieldType = field.type
    if (field.placeholder && 'placeholder' in input) input.placeholder = field.placeholder
    if (field.required && field.type !== 'boolean') input.required = true
    if (locked) input.disabled = true

    wrap.appendChild(input)
    if (field.helpText) {
      const h = document.createElement('span')
      h.className = 'muted small'
      h.textContent = field.helpText
      wrap.appendChild(h)
    }
    form.appendChild(wrap)
  }

  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  if (!locked) {
    const btn = document.createElement('button')
    btn.type = 'submit'
    btn.className = 'btn btn-primary btn-touch full-width'
    btn.textContent = localizeLabel(card.submitLabel) || '提交补充信息'
    form.append(btn, errEl)

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      btn.disabled = true
      errEl.classList.add('hidden')
      try {
        const values = {}
        const attachmentFileIds = []
        for (const input of form.querySelectorAll('[data-card-field-id]')) {
          const id = input.dataset.cardFieldId
          const type = input.dataset.cardFieldType
          if (type === 'file') {
            const picked = Array.from(input.files || [])
            const uploadedIds = []
            for (const f of picked) {
              const up = await onUploadFile(project.id, f, `clarification/${id}`)
              uploadedIds.push(up.file.id)
              attachmentFileIds.push(up.file.id)
            }
            values[id] = uploadedIds
          } else if (type === 'boolean') {
            values[id] = input.checked
          } else if (type === 'multiselect') {
            values[id] = Array.from(input.selectedOptions).map((o) => o.value)
          } else if (type === 'number') {
            values[id] = input.value === '' ? null : Number(input.value)
          } else {
            values[id] = input.value
          }
        }
        await onRespondCard(cardId, {
          action: 'submit',
          values,
          attachmentFileIds: attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
        })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        btn.disabled = false
      }
    })
  }

  box.appendChild(form)
}

function renderApprovalGate(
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
  const matchingResponse = (Array.isArray(events) ? events : []).find(
    (e) => e?.payload?.kind === 'card_response' && e.payload.cardId === cardId,
  )
  const callbackEvent = (Array.isArray(events) ? events : [])
    .filter((e) => e?.actor?.role === 'system' && e?.payload?.kind === 'text' && e?.payload?.meta?.callbackStatus)
    .pop()
  let approvalStatus = card.approvalStatus || 'pending'
  if (project?.intakeData?.signalCase?.status === 'recovered_upstream' || card.approvalStatus === 'recovered_upstream') {
    approvalStatus = 'recovered_upstream'
  } else if (callbackEvent?.payload?.meta?.callbackStatus === 'sent') {
    approvalStatus = 'callback_sent'
  } else if (callbackEvent?.payload?.meta?.callbackStatus === 'failed') {
    approvalStatus = 'callback_failed'
  } else if (matchingResponse) {
    approvalStatus = matchingResponse.payload.action === 'reject' ? 'rejected' : 'approved'
  } else if (locked) {
    approvalStatus = project?.status === 'cancelled' ? 'rejected' : 'approved'
  }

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

  // Inline payment drawer for Path (b) Dev Simulated or Path (c) Epay
  const paySheet = document.createElement('div')
  paySheet.className = 'checkout-sheet hidden'

  if (needsPayment && (allowDevSim || epayEnabled)) {
    const sheetTitle = document.createElement('div')
    sheetTitle.className = 'checkout-sheet-title'
    sheetTitle.textContent = '确认订单与付款'

    const sheetMeta = document.createElement('div')
    sheetMeta.className = 'checkout-sheet-meta'
    sheetMeta.textContent = `应付金额 ${formatYuan(quoteCredits, cpy)}（当前余额 ${formatYuan(balance, cpy)}）`

    const methodRow = document.createElement('div')
    methodRow.className = 'checkout-methods'

    let selectedMethod = 'wxpay'
    const methods = [
      { id: 'wxpay', label: '微信支付' },
      { id: 'alipay', label: '支付宝' },
    ]
    const methodBtns = []
    for (const m of methods) {
      const mb = document.createElement('button')
      mb.type = 'button'
      mb.className = `method-pill${m.id === selectedMethod ? ' active' : ''}`
      mb.textContent = m.label
      mb.addEventListener('click', () => {
        selectedMethod = m.id
        for (const other of methodBtns) {
          other.classList.toggle('active', other === mb)
        }
      })
      methodBtns.push(mb)
      methodRow.appendChild(mb)
    }

    const confirmPayBtn = document.createElement('button')
    confirmPayBtn.type = 'button'
    confirmPayBtn.className = 'btn btn-primary btn-touch full-width'
    confirmPayBtn.textContent = allowDevSim
      ? `确认付款 ${formatYuan(quoteCredits, cpy)}（Dev 模拟支付）`
      : `前往支付 ${formatYuan(quoteCredits, cpy)}`

    confirmPayBtn.addEventListener('click', async () => {
      confirmPayBtn.disabled = true
      primaryBtn.disabled = true
      errEl.classList.add('hidden')
      try {
        if (allowDevSim) {
          await onDevSimulatedCheckout({
            projectId: project.id,
            cardId,
            paymentMethod: selectedMethod,
          })
        } else if (epayEnabled) {
          const shortfallCredits = Math.max(100, quoteCredits - balance)
          const amountYuan = Math.ceil(shortfallCredits / cpy)
          await onEpayPayForCard({
            projectId: project.id,
            cardId,
            amountYuan,
            paymentType: selectedMethod,
          })
        }
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        confirmPayBtn.disabled = false
        primaryBtn.disabled = false
      }
    })

    paySheet.append(sheetTitle, sheetMeta, methodRow, confirmPayBtn)
  }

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

  const showReviseBtn = billingEnabled || (card.reviseLabel && card.reviseLabel !== 'Request Revision')
  const reviseBtn = document.createElement('button')
  reviseBtn.type = 'button'
  reviseBtn.className = 'btn btn-secondary btn-touch'
  reviseBtn.textContent = localizeLabel(card.reviseLabel) || '调整方案'
  if (quotaBlocked) reviseBtn.disabled = true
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

function renderDeliverableBundle(
  box,
  cardId,
  card,
  locked,
  {
    eventSeq = null,
    project,
    definition,
    events,
    quotaBlocked = false,
    onRespondCard,
    onOpenCredits,
    onUploadFile,
    onOpenFileInCanvas,
  },
) {
  const revInfo = computeNextRevisionInfo(card, definition, events, project)
  const upperSeq = Number.isFinite(Number(eventSeq)) ? Number(eventSeq) : Infinity
  const hasPriorVersion =
    Number(card?.revisionNumber || 0) > 0 ||
    Boolean(project?.intakeData?.starterTemplateFileId && card?.version && card.version !== 'v0.1') ||
    (Array.isArray(events) &&
      events.some((evt) => {
        if (!evt || (evt.seq !== undefined && Number(evt.seq) >= upperSeq)) return false
        if (evt.payload?.kind === 'file_updated' && evt.payload.previousFileId) return true
        if (
          evt.payload?.kind === 'card' &&
          evt.payload.cardId !== cardId &&
          evt.payload.card?.type === 'deliverable_bundle'
        ) {
          return true
        }
        return false
      }))

  const isLatestBundle = isLatestDeliverableBundleEvent(events, cardId, eventSeq)
  if (isLatestBundle) {
    box.classList.add('is-latest-deliverable-bundle')
    box.dataset.latestBundle = 'true'
  } else {
    box.classList.add('is-superseded-deliverable-bundle')
    box.dataset.supersededBundle = 'true'
  }

  const summaryBar = document.createElement('div')
  summaryBar.className = 'deliverable-summary-strip'

  const verGroup = document.createElement('div')
  verGroup.className = 'deliverable-version-group'

  const ver = document.createElement('span')
  ver.className = 'deliverable-version'
  ver.textContent = `版本 ${card.version}`
  verGroup.appendChild(ver)

  if (isLatestBundle) {
    const latestPill = document.createElement('span')
    latestPill.className = 'deliverable-latest-pill'
    latestPill.dataset.latestOfficial = 'true'
    latestPill.textContent = '最新定稿'
    verGroup.appendChild(latestPill)
  } else {
    const oldPill = document.createElement('span')
    oldPill.className = 'deliverable-superseded-pill'
    oldPill.textContent = '历史版本 · 已有更新定稿'
    verGroup.appendChild(oldPill)
  }
  summaryBar.appendChild(verGroup)

  const revHint = document.createElement('span')
  revHint.className = 'muted small'
  const isPayg = isPaygContainer(definition)
  revHint.textContent = revInfo.flatRevisionFeeWaived
    ? '按量计费阶段 · 免收固定修改费'
    : revInfo.remainingFree > 0
      ? `含免费修改剩余 ${revInfo.remainingFree} 次`
      : revInfo.nextFeeCredits === 0
        ? isPayg
          ? '按实际算力计费 · 无固定修改费'
          : '本次不另收修改费'
        : `下轮修改费 ${formatYuanShort(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}`
  summaryBar.appendChild(revHint)
  box.appendChild(summaryBar)

  if (project?.id && isLatestBundle) {
    const packRow = document.createElement('div')
    packRow.className = 'deliverable-pack-row'
    const packFeedback = document.createElement('span')
    packFeedback.className = 'deliverable-pack-feedback hidden'
    const packBtn = document.createElement('button')
    packBtn.type = 'button'
    packBtn.className = 'btn btn-primary btn-touch deliverable-latest-bundle-btn'
    packBtn.dataset.action = 'download-latest-bundle'
    packBtn.textContent = '一键打包下载最新送审包'
    let packing = false
    packBtn.addEventListener('click', () => {
      if (packing) return
      packing = true
      packBtn.disabled = true
      packBtn.textContent = '正在打包最新送审包…'
      packFeedback.classList.add('hidden')
      packFeedback.classList.remove('is-error')
      void downloadLatestDeliverablesBundle(project.id, {
        fallbackFilename: `${project.title || '项目交付'}-最新正式送审包.zip`,
        onShowToast: (msg, tone) => {
          packFeedback.textContent = msg
          packFeedback.classList.toggle('is-error', tone === 'warn')
          packFeedback.classList.remove('hidden')
        },
      })
        .catch(() => {})
        .finally(() => {
          packing = false
          packBtn.disabled = false
          packBtn.textContent = '一键打包下载最新送审包'
        })
    })
    packRow.append(packBtn, packFeedback)
    box.appendChild(packRow)
  }

  const cardPlaceholderCount = resolveDeliverablePlaceholderCount(card)
  if (cardPlaceholderCount > 0) {
    const notice = document.createElement('div')
    notice.className = 'deliverable-placeholder-notice'
    notice.textContent = `温馨提示：当前文稿仍有 ${cardPlaceholderCount} 处待完善项，建议在画布中补充完整后再导出正式稿。`
    box.appendChild(notice)
  }

  // Tactile mobile-first file cards with 1-click Workspace Canvas review + Word export + Download
  if (card.files?.length) {
    const fileCards = document.createElement('div')
    fileCards.className = 'deliverable-file-cards'
    for (const f of card.files) {
      const cardEl = document.createElement('div')
      const ext = getFileExtension(f.filename)
      const canPreview =
        typeof onOpenFileInCanvas === 'function' &&
        isCanvasPreviewableFile({ filename: f.filename, mimeType: f.mimeType || '' })
      const canExportDocx = ext === '.md' || ext === '.markdown' || ext === '.txt'
      const filePlaceholders = resolveDeliverablePlaceholderCount(card, f)

      cardEl.className = `deliverable-file-card${canPreview ? ' is-previewable' : ''}`

      const info = document.createElement('div')
      info.className = 'deliverable-file-info'
      if (canPreview) {
        info.setAttribute('role', 'button')
        info.setAttribute('tabindex', '0')
        info.title = `在线审阅 ${sanitizeCardCopy(f.filename, { definition })}`
        const openHandler = () => {
          onOpenFileInCanvas({
            fileId: f.fileId,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.bytes,
            area: 'deliverables',
            version: card.version,
            sha256: f.sha256,
          })
        }
        info.addEventListener('click', openHandler)
        info.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            openHandler()
          }
        })
      }

      const name = document.createElement('div')
      name.className = 'deliverable-file-name'
      const fileTitleSpan = document.createElement('span')
      fileTitleSpan.textContent = sanitizeCardCopy(f.filename, { stripMdExt: true, definition }) || f.filename
      name.appendChild(fileTitleSpan)
      const isFileArchived = isArchivedOrSupersededDeliverablePath(f.path || '', f.filename || '')
      if (isLatestBundle && !isFileArchived) {
        const fileLatestBadge = document.createElement('span')
        fileLatestBadge.className = 'deliverable-latest-pill is-compact'
        fileLatestBadge.textContent = '最新定稿'
        name.appendChild(fileLatestBadge)
      }
      const sub = document.createElement('div')
      sub.className = 'deliverable-file-sub'
      sub.textContent = [
        sanitizeCardCopy(f.role || f.description, { definition }),
        filePlaceholders > 0 ? `${filePlaceholders} 处待完善项` : null,
        formatBytes(f.bytes),
      ]
        .filter(Boolean)
        .join(' · ')
      info.append(name, sub)

      const btns = document.createElement('div')
      btns.className = 'deliverable-file-actions'

      if (canPreview) {
        const previewBtn = document.createElement('button')
        previewBtn.type = 'button'
        previewBtn.className = 'btn btn-primary btn-touch deliverable-review-btn'
        previewBtn.textContent = '在线审阅'
        previewBtn.addEventListener('click', () => {
          onOpenFileInCanvas({
            fileId: f.fileId,
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: f.bytes,
            area: 'deliverables',
            version: card.version,
            sha256: f.sha256,
          })
        })
        btns.appendChild(previewBtn)

        if (hasPriorVersion) {
          const diffBtn = document.createElement('button')
          diffBtn.type = 'button'
          diffBtn.className = 'btn btn-secondary btn-touch deliverable-diff-btn'
          diffBtn.textContent = '查看改动对比'
          diffBtn.addEventListener('click', () => {
            onOpenFileInCanvas(
              {
                fileId: f.fileId,
                filename: f.filename,
                mimeType: f.mimeType,
                bytes: f.bytes,
                area: 'deliverables',
                version: card.version,
                sha256: f.sha256,
              },
              { diff: true },
            )
          })
          btns.appendChild(diffBtn)
        }
      }

      if (canExportDocx) {
        const exportBtn = document.createElement('a')
        exportBtn.className = 'btn btn-secondary btn-touch deliverable-dl-btn'
        exportBtn.href = buildFileExportUrl(project.id, f.fileId, 'docx')
        exportBtn.target = '_blank'
        exportBtn.rel = 'noopener'
        exportBtn.setAttribute('download', '')
        exportBtn.textContent = '导出 Word'
        if (filePlaceholders > 0) {
          exportBtn.dataset.placeholderCount = String(filePlaceholders)
          exportBtn.addEventListener('click', (e) => {
            if (typeof document === 'undefined') return
            e.preventDefault()
            showPreExportGuardDialog({
              placeholderCount: filePlaceholders,
              filename: f.filename,
              onConfirm: () => {
                window.open(exportBtn.href, '_blank', 'noopener')
              },
            })
          })
        }
        btns.appendChild(exportBtn)
      }

      const dl = document.createElement('a')
      dl.className = canPreview
        ? 'btn btn-ghost btn-touch deliverable-dl-btn'
        : 'btn btn-secondary btn-touch deliverable-dl-btn'
      dl.href = buildFileDownloadUrl(project.id, f.fileId)
      dl.target = '_blank'
      dl.rel = 'noopener'
      dl.textContent = canPreview ? '下载原文件' : '下载查看'
      btns.appendChild(dl)

      cardEl.append(info, btns)
      fileCards.appendChild(cardEl)
    }
    box.appendChild(fileCards)
  }

  // Collapsible audit & matrix details
  if ((card.files?.some((f) => f.sha256)) || card.matrix?.columns?.length) {
    const details = document.createElement('details')
    details.className = 'deliverable-details'
    const summary = document.createElement('summary')
    summary.textContent = card.matrix?.title
      ? `查看「${card.matrix.title}」与文件校验详情`
      : '查看文件校验详情 (SHA-256)'
    details.appendChild(summary)

    if (card.matrix?.columns?.length) {
      const list = document.createElement('div')
      list.className = 'kv-card-list'
      for (const r of card.matrix.rows || []) {
        const rowEl = document.createElement('div')
        rowEl.className = 'kv-card-item'
        for (const col of card.matrix.columns) {
          const line = document.createElement('div')
          line.className = 'small'
          const val = r[col.key]
          line.textContent = `${col.label}：${val === null || val === undefined ? '-' : String(val)}`
          rowEl.appendChild(line)
        }
        list.appendChild(rowEl)
      }
      details.appendChild(list)
    }

    for (const f of card.files || []) {
      if (!f.sha256) continue
      const p = document.createElement('div')
      p.className = 'mono small muted'
      p.style.marginTop = '6px'
      p.style.wordBreak = 'break-all'
      p.textContent = `${f.filename}: ${f.sha256}`
      details.appendChild(p)
    }
    box.appendChild(details)
  }

  if (locked) return

  const actions = document.createElement('div')
  actions.className = 'card-actions-row'
  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  const reviseToggleBtn = document.createElement('button')
  reviseToggleBtn.type = 'button'
  reviseToggleBtn.className = 'btn btn-secondary btn-touch'
  reviseToggleBtn.textContent = localizeLabel(card.requestChangesLabel) || '提出修改意见'
  if (quotaBlocked) {
    reviseToggleBtn.disabled = true
    reviseToggleBtn.title = '额度暂停期间暂无法发起新修改，但可随时下载当前交付文件'
  }

  const revPanel = document.createElement('form')
  revPanel.className = 'revision-panel stack-sm hidden'

  const feePreview = document.createElement('div')
  feePreview.className = 'revision-fee-preview'
  feePreview.textContent = revInfo.flatRevisionFeeWaived
    ? '当前处于按量计费阶段，免收固定修改费（按实际处理算力计费）'
    : revInfo.nextFeeCredits === 0
      ? revInfo.remainingFree > 0
        ? `本次在免费修改额度内（当前剩余 ${revInfo.remainingFree} 次）`
        : isPayg
          ? '按实际处理算力计费，不另收固定修改费'
          : '本次修改不另收费'
      : `本次修改费用：${formatCredits(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}`
  revPanel.appendChild(feePreview)

  const commentField = document.createElement('label')
  commentField.className = 'field'
  const commentLbl = document.createElement('span')
  commentLbl.textContent = '需要修改的内容 *'
  const commentArea = document.createElement('textarea')
  commentArea.rows = 3
  commentArea.required = true
  commentArea.placeholder = '请直接告诉我们需要调整哪些部分…'
  commentField.append(commentLbl, commentArea)

  const fileField = document.createElement('label')
  fileField.className = 'field'
  const fileLbl = document.createElement('span')
  fileLbl.textContent = '补充参考附件（可选）'
  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileField.append(fileLbl, fileInput)

  const revErr = document.createElement('p')
  revErr.className = 'error-text hidden'

  const revActions = document.createElement('div')
  revActions.className = 'card-actions-row'
  const submitRevBtn = document.createElement('button')
  submitRevBtn.type = 'submit'
  submitRevBtn.className = 'btn btn-primary btn-touch'
  submitRevBtn.textContent =
    revInfo.nextFeeCredits === 0
      ? '确认提交修改意见'
      : `确认提交（${formatYuanShort(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}）`

  const cancelRevBtn = document.createElement('button')
  cancelRevBtn.type = 'button'
  cancelRevBtn.className = 'btn btn-ghost btn-touch'
  cancelRevBtn.textContent = '取消'
  revActions.append(submitRevBtn, cancelRevBtn)

  revPanel.append(commentField, fileField, revActions, revErr)

  reviseToggleBtn.addEventListener('click', () => {
    revPanel.classList.toggle('hidden')
    if (!revPanel.classList.contains('hidden')) {
      commentArea.focus()
    }
  })

  cancelRevBtn.addEventListener('click', () => {
    revPanel.classList.add('hidden')
    revErr.classList.add('hidden')
  })

  revPanel.addEventListener('submit', async (e) => {
    e.preventDefault()
    const comment = commentArea.value.trim()
    if (!comment) {
      revErr.textContent = '请先填写具体修改意见。'
      revErr.classList.remove('hidden')
      return
    }
    submitRevBtn.disabled = true
    revErr.classList.add('hidden')
    try {
      const attachmentFileIds = []
      const picked = Array.from(fileInput.files || [])
      for (const f of picked) {
        const up = await onUploadFile(project.id, f, `revision/${card.version}`)
        attachmentFileIds.push(up.file.id)
      }
      await onRespondCard(cardId, {
        action: 'request_changes',
        comment,
        attachmentFileIds: attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
        expectedCredits: revInfo.nextFeeCredits,
      })
    } catch (err) {
      if (err.status === 402) {
        revErr.textContent = ''
        revErr.append(document.createTextNode('余额不足，'))
        const link = document.createElement('button')
        link.type = 'button'
        link.className = 'link-btn'
        link.textContent = '前往充值'
        link.addEventListener('click', () => onOpenCredits?.())
        revErr.appendChild(link)
      } else {
        revErr.textContent = err.message
      }
      revErr.classList.remove('hidden')
      submitRevBtn.disabled = false
    }
  })

  actions.append(reviseToggleBtn)
  box.append(actions, errEl, revPanel)
}

function renderDesignComparisonCard(box, cardId, card, locked, { definition = null, onRespondCard }) {
  const spec = normalizeDesignComparisonSpec(card, {
    source: 'card',
    cardId,
    status: locked ? 'responded' : 'open',
    sanitize: (raw) => sanitizeCardCopy(raw, { definition }),
  })
  if (!spec) return
  const cardState = createInitialIgaState(spec)
  const host = document.createElement('div')
  host.className = 'studio-card-iga-host'
  let renderedEl = null

  const rerender = () => {
    renderedEl = renderIgaComparisonCard({
      doc: document,
      existingEl: renderedEl,
      spec,
      cardState,
      isResponded: locked || cardState.settled,
      onSubmitSelection: async (selection) => {
        await onRespondCard?.(cardId, selection.cardPayload)
      },
      onRerender: rerender,
    })
    if (renderedEl && renderedEl.parentNode !== host) {
      host.replaceChildren(renderedEl)
    }
  }
  rerender()
  box.appendChild(host)
}

function renderVaultProposal(box, cardId, card, locked, { onRespondCard }) {
  const list = document.createElement('div')
  list.className = 'stack-sm'

  const checkboxes = []
  for (const item of card.items || []) {
    const row = document.createElement('label')
    row.className = 'checkbox-card-row'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = true
    cb.value = item.proposalItemId
    if (locked) cb.disabled = true
    checkboxes.push(cb)

    const body = document.createElement('div')
    body.className = 'checkbox-card-body'
    const title = document.createElement('div')
    title.className = 'checkbox-card-title'
    title.textContent = item.title
    body.appendChild(title)

    if (item.summary) {
      const s = document.createElement('div')
      s.className = 'muted small'
      s.textContent = item.summary
      body.appendChild(s)
    }

    row.append(cb, body)
    list.appendChild(row)
  }
  box.appendChild(list)

  if (locked) return

  const actions = document.createElement('div')
  actions.className = 'card-actions-row'
  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  const commitBtn = document.createElement('button')
  commitBtn.type = 'button'
  commitBtn.className = 'btn btn-primary btn-touch'
  commitBtn.textContent = localizeLabel(card.approveAllLabel) || '存入企业资料库'

  const dismissBtn = document.createElement('button')
  dismissBtn.type = 'button'
  dismissBtn.className = 'btn btn-secondary btn-touch'
  dismissBtn.textContent = localizeLabel(card.dismissLabel) || '暂不保存'

  commitBtn.addEventListener('click', async () => {
    const selected = checkboxes.filter((c) => c.checked).map((c) => c.value)
    if (selected.length === 0) {
      errEl.textContent = '请至少勾选一项，或点击“暂不保存”。'
      errEl.classList.remove('hidden')
      return
    }
    commitBtn.disabled = true
    dismissBtn.disabled = true
    errEl.classList.add('hidden')
    try {
      await onRespondCard(cardId, { action: 'commit_vault', approvedItemIds: selected })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      commitBtn.disabled = false
      dismissBtn.disabled = false
    }
  })

  dismissBtn.addEventListener('click', async () => {
    commitBtn.disabled = true
    dismissBtn.disabled = true
    try {
      await onRespondCard(cardId, { action: 'dismiss' })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      commitBtn.disabled = false
      dismissBtn.disabled = false
    }
  })

  actions.append(commitBtn, dismissBtn)
  box.append(actions, errEl)
}
