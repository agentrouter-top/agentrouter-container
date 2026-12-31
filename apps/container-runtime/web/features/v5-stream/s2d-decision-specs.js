// S2-D Decision & Quick-Option Spec Extraction
// Pure data normalization for card decision strips, quick-reply options, and confirmed-label resolution.

import { sanitizeActivityText } from '../../kit/elements/cli-activity-stream.js'
import { extractDesignComparisonSpec } from './iga-comparison-card.js'
import { extractQaStepperSpec } from './qa-stepper.js'

export const CIRCLED_NUMS = Object.freeze(['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'])

const DECISION_LABEL_ZH = Object.freeze({
  'Request Changes': '提交修改意见',
  'Save Selected to Vault': '写入企业资料库',
  Skip: '暂不保存',
  'Approve & Continue': '确认方案并继续',
  'Request Revision': '调整方案',
  Cancel: '暂不执行',
  Submit: '确认提交',
})

const RESPONSE_ACTION_LABEL_ZH = Object.freeze({
  approve: '已确认方案',
  accept: '已确认阶段交付',
  commit_vault: '已写入企业资料库',
  dismiss: '已跳过归档',
  request_revision: '已提交调整意见',
  request_changes: '已提交修改意见',
  reject: '已暂缓执行',
  submit: '已提交选择',
  acknowledge: '已知悉并继续',
})

function localizeDecisionLabel(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  return Object.prototype.hasOwnProperty.call(DECISION_LABEL_ZH, s) ? DECISION_LABEL_ZH[s] : s
}

function normalizeQuickOptionItem(raw, idx, sanitize) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const label = sanitize(raw).trim()
    if (!label) return null
    return {
      id: `qo_${idx}`,
      label,
      hint: '',
      lead: idx === 0,
      promptText: label,
      actionPayload: null,
    }
  }
  if (typeof raw !== 'object') return null
  const label = sanitize(
    raw.label || raw.title || raw.text || raw.name || (raw.value != null ? String(raw.value) : ''),
  ).trim()
  if (!label) return null
  const hint = sanitize(raw.hint || raw.tag || raw.description || raw.subtitle || '').trim()
  const promptText = String(raw.prompt || raw.promptText || raw.text || raw.value || label).trim()
  return {
    id: String(raw.id || raw.value || `qo_${idx}`),
    label,
    hint,
    lead: Boolean(raw.lead || raw.primary || idx === 0),
    promptText,
    actionPayload: raw.payload && typeof raw.payload === 'object' ? raw.payload : null,
  }
}

export function extractQuickOptionsSpec(evt, sanitize = sanitizeActivityText) {
  const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : evt
  const meta = payload?.meta && typeof payload.meta === 'object' ? payload.meta : null
  if (!meta) return null
  const rawList = Array.isArray(meta.quickOptions)
    ? meta.quickOptions
    : Array.isArray(meta.options)
      ? meta.options
      : null
  if (!rawList || rawList.length === 0) return null
  const items = rawList
    .map((item, idx) => normalizeQuickOptionItem(item, idx, sanitize))
    .filter(Boolean)
  if (items.length === 0) return null
  const title = sanitize(meta.decisionTitle || meta.quickOptionsTitle || '').trim() || '快捷回复'
  const hint = sanitize(meta.decisionHint || '').trim() || '点选一项即可继续推进'
  return {
    source: 'quickOptions',
    cardId: null,
    title,
    hint,
    desc: '',
    items,
  }
}

function resolveCardSemanticHeader(cardType) {
  switch (String(cardType || '').trim()) {
    case 'proposal':
    case 'approval_gate':
      return '方案确认'
    case 'deliverable_bundle':
      return '阶段交付'
    case 'vault_proposal':
      return '存入企业资料库'
    case 'revision_quote':
      return '修订报价确认'
    case 'analysis_report':
      return '分析摘要'
    default:
      return '待确认事项'
  }
}

export function extractCardDecisionSpec(evt, sanitize = sanitizeActivityText, fallbackIdx = 0) {
  const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : evt
  if (!payload || payload.kind !== 'card') return null

  const qaSpec = extractQaStepperSpec(evt, sanitize, fallbackIdx)
  if (qaSpec) return qaSpec

  const cmpSpec = extractDesignComparisonSpec(evt, sanitize, fallbackIdx)
  if (cmpSpec) return cmpSpec

  const card = payload.card && typeof payload.card === 'object' ? payload.card : {}
  const cardId = String(payload.cardId || evt?.id || `card_${evt?.seq ?? fallbackIdx}`)
  const cardType = String(card.type || '').trim()
  const semanticHeader = resolveCardSemanticHeader(cardType)
  const rawTitle = sanitize(card.title || '').trim()
  const title = rawTitle || semanticHeader
  const rawDesc = sanitize(card.summary || card.description || '').trim()
  const desc = rawDesc && rawDesc !== title ? rawDesc : ''
  const items = []

  const pushOption = (opt) => {
    if (!opt || !opt.label) return
    items.push({
      id: String(opt.id || `opt_${items.length}`),
      label: sanitize(opt.label).trim(),
      hint: sanitize(opt.hint || '').trim(),
      lead: Boolean(opt.lead),
      actionPayload: opt.actionPayload || null,
      promptText: opt.promptText || '',
    })
  }

  const rawDirectOptions = Array.isArray(card.options) && card.options.length > 0
    ? card.options
    : Array.isArray(card.actions) && card.actions.length > 0
      ? card.actions
      : null

  if (rawDirectOptions) {
    rawDirectOptions.forEach((raw, idx) => {
      if (typeof raw === 'string') {
        pushOption({
          id: `opt_${idx}`,
          label: raw,
          lead: idx === 0,
          actionPayload: { action: 'submit', values: { selection: raw }, comment: raw },
        })
        return
      }
      if (!raw || typeof raw !== 'object') return
      const label = localizeDecisionLabel(raw.label || raw.title || raw.text || raw.name || raw.value)
      if (!label) return
      const val = raw.value ?? raw.id ?? label
      const defaultAction =
        cardType === 'approval_gate' || cardType === 'proposal' || cardType === 'revision_quote'
          ? idx === 0
            ? 'approve'
            : 'request_revision'
          : 'submit'
      const act = String(raw.action || defaultAction)
      if (cardType === 'deliverable_bundle' && act === 'accept') return
      const actionPayload =
        raw.payload && typeof raw.payload === 'object'
          ? raw.payload
          : { action: act, values: { selection: val }, comment: label }
      pushOption({
        id: raw.id || val || `opt_${idx}`,
        label,
        hint: raw.hint || raw.tag || raw.description || raw.subtitle || '',
        lead: Boolean(raw.lead || raw.primary || idx === 0),
        actionPayload,
      })
    })
  } else if (Array.isArray(card.questions) && card.questions.length > 0) {
    const firstQ = card.questions[0]
    if (firstQ && typeof firstQ === 'object' && Array.isArray(firstQ.options) && firstQ.options.length > 0) {
      const qId = String(firstQ.id || 'answer')
      firstQ.options.forEach((raw, idx) => {
        const label = typeof raw === 'string' ? raw : raw?.label || raw?.title || raw?.value
        const val = typeof raw === 'string' ? raw : raw?.value ?? raw?.id ?? label
        if (!label) return
        pushOption({
          id: val || `qopt_${idx}`,
          label,
          hint: typeof raw === 'object' ? raw.hint || raw.tag || raw.description || '' : '',
          lead: Boolean((typeof raw === 'object' && (raw.lead || raw.primary)) || idx === 0),
          actionPayload: { action: 'submit', values: { [qId]: val }, comment: String(label) },
        })
      })
    } else {
      card.questions.forEach((q, idx) => {
        const label = typeof q === 'string' ? q : q?.label || q?.title || q?.question
        const val = typeof q === 'string' ? q : q?.value ?? q?.id ?? label
        if (!label) return
        pushOption({
          id: val || `q_${idx}`,
          label,
          hint: typeof q === 'object' ? q.hint || q.tag || q.description || '' : '',
          lead: idx === 0,
          actionPayload: { action: 'submit', values: { selection: val }, comment: String(label) },
        })
      })
    }
  } else if (
    cardType === 'clarification_form' ||
    cardType === 'clarification' ||
    cardType === 'option_list' ||
    cardType === 'choice'
  ) {
    const fields = Array.isArray(card.fields) ? card.fields : []
    const selectField = fields.find((f) => f && Array.isArray(f.options) && f.options.length > 0)
    if (selectField) {
      const fieldId = String(selectField.id || 'selection')
      selectField.options.forEach((opt, idx) => {
        const label = typeof opt === 'string' ? opt : opt?.label || opt?.title || opt?.value
        const val = typeof opt === 'string' ? opt : opt?.value ?? opt?.id ?? label
        if (!label) return
        const values = { [fieldId]: selectField.type === 'multiselect' ? [val] : val }
        pushOption({
          id: val || `fld_${idx}`,
          label,
          hint: typeof opt === 'object' ? opt.description || opt.hint || opt.tag || '' : '',
          lead: idx === 0,
          actionPayload: { action: 'submit', values, comment: String(label) },
        })
      })
    } else {
      pushOption({
        id: 'submit_default',
        label: localizeDecisionLabel(card.submitLabel) || '确认并提交',
        hint: fields[0]?.label || '按建议推进',
        lead: true,
        actionPayload: { action: 'submit', values: {} },
      })
    }
  } else if (
    cardType === 'approval_gate' ||
    cardType === 'proposal' ||
    cardType === 'revision_quote'
  ) {
    const credits = Number(card.quote?.credits)
    const approveHint =
      Number.isFinite(credits) && credits > 0
        ? `${credits} 积分`
        : card.scopeItems?.[0]?.label || '推荐推进'
    pushOption({
      id: 'approve',
      label: localizeDecisionLabel(card.approveLabel) || '确认方案并继续',
      hint: approveHint,
      lead: true,
      actionPayload: {
        action: 'approve',
        ...(Number.isFinite(credits) && credits >= 0 ? { expectedCredits: credits } : {}),
      },
    })
    const revLabel = localizeDecisionLabel(card.reviseLabel) || '调整方案'
    pushOption({
      id: 'request_revision',
      label: revLabel,
      hint: '提出修改意见',
      lead: false,
      actionPayload: { action: 'request_revision' },
    })
    if (card.rejectLabel) {
      const rejLabel = localizeDecisionLabel(card.rejectLabel)
      if (rejLabel && rejLabel !== revLabel) {
        pushOption({
          id: 'reject',
          label: rejLabel,
          hint: '暂缓执行',
          lead: false,
          actionPayload: { action: 'reject' },
        })
      }
    }
  } else if (cardType === 'deliverable_bundle') {
    const fileCount = Array.isArray(card.files) ? card.files.length : 0
    const verHint = card.version
      ? `${card.version}${fileCount > 0 ? ` · ${fileCount} 份交付` : ''}`
      : fileCount > 0
        ? `共 ${fileCount} 份交付`
        : '继续修订打磨'
    pushOption({
      id: 'request_changes',
      label: localizeDecisionLabel(card.requestChangesLabel) || '提交修改意见',
      hint: verHint,
      lead: true,
      actionPayload: { action: 'request_changes' },
    })
  } else if (cardType === 'vault_proposal') {
    const itemIds = Array.isArray(card.items)
      ? card.items.map((it) => it?.proposalItemId).filter(Boolean)
      : []
    pushOption({
      id: 'commit_vault',
      label: localizeDecisionLabel(card.approveAllLabel) || '写入企业资料库',
      hint: itemIds.length > 0 ? `共 ${itemIds.length} 项资料` : '沉淀复用',
      lead: true,
      actionPayload: { action: 'commit_vault', approvedItemIds: itemIds },
    })
    pushOption({
      id: 'dismiss',
      label: localizeDecisionLabel(card.dismissLabel) || '暂不保存',
      hint: '跳过归档',
      lead: false,
      actionPayload: { action: 'dismiss' },
    })
  } else if (cardType === 'analysis_report') {
    pushOption({
      id: 'acknowledge',
      label: sanitize(card.nextStepHint || '').trim() || '已知悉分析结果，继续推进',
      hint: '确认继续',
      lead: true,
      actionPayload: { action: 'acknowledge' },
    })
  } else {
    pushOption({
      id: 'acknowledge',
      label: '确认并继续推进',
      hint: '',
      lead: true,
      actionPayload: { action: 'acknowledge' },
    })
  }

  const confirmBeforeSubmit = Boolean(
    card.confirmBeforeSubmit === true ||
      card.requireConfirm === true ||
      (Array.isArray(card.options) &&
        card.options.some((o) => o && typeof o === 'object' && o.requireConfirm === true)),
  )

  return {
    source: 'card',
    cardId,
    cardType,
    semanticHeader,
    status: String(payload.status || 'open'),
    title,
    hint: confirmBeforeSubmit ? '选择后点击确认提交' : '点选一项即可继续推进',
    desc,
    confirmBeforeSubmit,
    items,
    ...(cardType === 'deliverable_bundle'
      ? {
          bundleVersion: String(card.version || '').trim(),
          bundleFiles: Array.isArray(card.files) ? card.files : [],
        }
      : {}),
  }
}

export function resolveConfirmedDecisionLabel(spec, responsePayload, localChosenLabel) {
  if (localChosenLabel) return localChosenLabel
  if (responsePayload && typeof responsePayload === 'object') {
    if (typeof responsePayload.comment === 'string' && responsePayload.comment.trim()) {
      return responsePayload.comment.trim()
    }
    const act = String(responsePayload.action || '')
    if (act && spec?.items?.length) {
      const matched = spec.items.find((it) => it.actionPayload?.action === act)
      if (matched) return matched.label
    }
    if (act && Object.prototype.hasOwnProperty.call(RESPONSE_ACTION_LABEL_ZH, act)) {
      return RESPONSE_ACTION_LABEL_ZH[act]
    }
  }
  return spec?.title || '已处理'
}
