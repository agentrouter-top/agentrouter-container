// Component #2: S2-D Pure-White Zero-Box Stream + 7×4 In-Place Lifecycle
// (`polish-13-state-lifecycle-and-tips.html`, `art-swarm-hybrid.png`, `edge-01-resilience-reconnect-stop.png`).
// - Pure #FFFFFF ground top to bottom: ZERO boxes/cards/bubbles around turns, process logs, warnings, or answers!
// - ZERO click-to-expand on process rows, ZERO fake `定位/下载` file cards!
// - Every process row is keyed strictly by `eventId` and updated IN-PLACE across 4 states.

import {
  createS2dProcessRow,
  decodeV5ProcessEvent,
  decodeV5TurnTraceEvent,
  formatEffortStatsSummary,
  formatProcessDuration,
  formatSettledTurnCompactSummary,
  normalizeTurnTraceStats,
  patchS2dProcessRow,
  sanitizeActivityText,
} from '../../kit/elements/cli-activity-stream.js'
import { appendGfmInlineTokens, lexGfmBlocks } from '../../kit/markdown-gfm.js'
import { formatBytes, formatTime } from '../../modules/state.js'
import { appendInlineAudioBars, isInlineAudioAttachment } from '../../modules/inline-audio-bar.js'
import { isVoiceAttachment } from '../../modules/voice-bubble.js'
import { createAttachmentIconSvg, createEl, getDocument } from './dom-svg.js'
import {
  downloadLatestDeliverablesBundle,
  isArchivedOrSupersededDeliverablePath,
  isLatestDeliverableBundleEvent,
} from '../v5-shell/latest-bundle-helper.js'
import {
  createInitialIgaState,
  extractDesignComparisonSpec,
  renderIgaComparisonCard,
  resolveIgaConfirmedLabel,
} from './iga-comparison-card.js'
import {
  createInitialQaState,
  extractQaStepperSpec,
  renderQaStepperElement,
  resolveQaConfirmedLabel,
} from './qa-stepper.js'

export { formatSettledTurnCompactSummary }
export { extractQaStepperSpec, extractDesignComparisonSpec }

const CIRCLED_NUMS = Object.freeze(['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'])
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

  return {
    source: 'card',
    cardId,
    cardType,
    semanticHeader,
    status: String(payload.status || 'open'),
    title,
    hint: '点选一项即可继续推进',
    desc,
    items,
    ...(cardType === 'deliverable_bundle'
      ? {
          bundleVersion: String(card.version || '').trim(),
          bundleFiles: Array.isArray(card.files) ? card.files : [],
        }
      : {}),
  }
}

function resolveConfirmedDecisionLabel(spec, responsePayload, localChosenLabel) {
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

const COLD_WELCOME_COPY =
  '你好，可以直接告诉我你想启动什么项目——不需要先传资料；手头有现成文件也可以随时拖进左侧「个人空间」。'

export const LIVE_ANCHOR_PHASE_MS = 4500
export const LIVE_ANCHOR_PHASES = Object.freeze([
  '正在思考…',
  '正在组织思路…',
  '正在准备回复…',
  '正在处理请求…',
])

function isSafeHref(rawHref) {
  const href = String(rawHref || '').trim()
  if (!href) return false
  if (href.startsWith('/api/container/v1/') || href.startsWith('/api/personal-space/')) return true
  try {
    const parsed = new URL(href)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function appendInlineMarkdown(doc, targetEl, line) {
  appendGfmInlineTokens(targetEl, line, {
    doc,
    renderLink({ href, text: label, raw }) {
      if (isSafeHref(href)) {
        const a = createEl(doc, 'a', 'v5-ans-link', label)
        a.href = href
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        return a
      }
      return doc.createTextNode(raw)
    },
  })
}

function isAmberCalloutQuote(quoteLines) {
  const first = String(quoteLines[0] || '').trim()
  return /^(?:\[!WARNING\]|\[!CAUTION\]|\[!IMPORTANT\]|⚠️|⚠|注意[：:]|待确认|待拍板|尚余|风险[：:]|缺口[：:])/i.test(
    first,
  )
}

/**
 * Pure safe editorial Markdown renderer for open #FFFFFF S2-D AI answers.
 * Powered by `marked.lexer(..., { gfm: true })` — ZERO innerHTML, open hairline tables,
 * 2px amber left-bar callouts (NO amber box fill!).
 */
export function renderEditorialMarkdown(containerEl, rawText, doc) {
  const d = getDocument(doc)
  if (!d || !containerEl || !rawText) return
  const blocks = lexGfmBlocks(rawText, { preserveLines: true })

  for (const b of blocks) {
    if (b.type === 'code') {
      const pre = createEl(d, 'pre', 'v5-ans-code')
      pre.appendChild(createEl(d, 'code', '', (b.lines || []).join('\n')))
      containerEl.appendChild(pre)
      continue
    }

    if (b.type === 'table') {
      const aligns = b.aligns || []
      const cols = Math.max(b.headers.length, ...(b.rows || []).map((r) => r.length))
      const wrap = createEl(d, 'div', 'v5-open-table-wrap')
      const table = createEl(d, 'table', 'v5-open-table')
      const thead = createEl(d, 'thead')
      const htr = createEl(d, 'tr')
      for (let c = 0; c < cols; c += 1) {
        const th = createEl(d, 'th')
        if (aligns[c] && aligns[c] !== 'left') th.style.textAlign = aligns[c]
        appendInlineMarkdown(d, th, b.headers[c] ?? '')
        htr.appendChild(th)
      }
      thead.appendChild(htr)
      table.appendChild(thead)

      const tbody = createEl(d, 'tbody')
      for (const r of b.rows || []) {
        const tr = createEl(d, 'tr')
        for (let c = 0; c < cols; c += 1) {
          const td = createEl(d, 'td')
          if (aligns[c] && aligns[c] !== 'left') td.style.textAlign = aligns[c]
          appendInlineMarkdown(d, td, r[c] ?? '')
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      wrap.appendChild(table)
      containerEl.appendChild(wrap)
      continue
    }

    if (b.type === 'heading') {
      const h = createEl(d, 'div', 'v5-ans-h')
      appendInlineMarkdown(d, h, b.text)
      containerEl.appendChild(h)
      continue
    }

    if (b.type === 'hr') {
      containerEl.appendChild(createEl(d, 'hr', 'v5-ans-hr'))
      continue
    }

    if (b.type === 'blockquote') {
      const qLines = Array.isArray(b.lines) && b.lines.length > 0 ? b.lines : [b.text]
      const isAmber = isAmberCalloutQuote(qLines)
      const qEl = createEl(d, 'div', isAmber ? 'v5-open-pending' : 'v5-open-quote')
      qLines.forEach((ql, idx) => {
        const cleaned =
          idx === 0
            ? ql.replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, '')
            : ql
        if (!cleaned && idx === 0 && qLines.length > 1) return
        const rowDiv = createEl(d, 'div')
        appendInlineMarkdown(d, rowDiv, cleaned)
        qEl.appendChild(rowDiv)
      })
      containerEl.appendChild(qEl)
      continue
    }

    if (b.type === 'list') {
      const listEl = createEl(d, b.ordered ? 'ol' : 'ul', 'v5-ans-list')
      if (b.ordered && Number(b.start) > 1) listEl.setAttribute('start', String(b.start))
      ;(b.items || []).forEach((item, idx) => {
        const li = createEl(d, 'li')
        const depth = Math.max(0, Number(b.depths?.[idx]) || 0)
        if (depth > 0) li.style.marginLeft = `${depth * 18}px`
        appendInlineMarkdown(d, li, item)
        listEl.appendChild(li)
      })
      containerEl.appendChild(listEl)
      continue
    }

    if (b.type === 'paragraph') {
      const p = createEl(d, 'p', 'v5-ans-p')
      const pLines = Array.isArray(b.lines) && b.lines.length > 0 ? b.lines : [b.text]
      pLines.forEach((ln, idx) => {
        if (idx > 0) p.appendChild(createEl(d, 'br'))
        appendInlineMarkdown(d, p, ln)
      })
      containerEl.appendChild(p)
    }
  }
}

const COALESCABLE_PROCESS_KINDS = new Set([
  'thought',
  'read',
  'command',
  'search',
  'write',
  'tool',
  'spawn',
  'message_subagent',
  'wait_subagent',
  'cron',
])

const GENERIC_TOOL_TARGETS = new Set(['推进当前处理步骤', '当前项目资料'])
const GENERIC_TOOL_VERBS = new Set(['执行操作', '执行了操作', '正在执行操作', '专项处理'])

function isPinnedProcessRow(row) {
  if (!row) return false
  return row.status !== 'done' || row.kind === 'canvas_focus' || row.kind === 'feedback'
}

function stripLeadingVerbText(verb, text) {
  const s = String(text || '').trim()
  const v = String(verb || '').trim()
  if (!s) return ''
  if (v && s === v) return ''
  if (v && s.startsWith(v)) {
    return s.slice(v.length).replace(/^[\s·:：-]+/, '').trim()
  }
  return s
}

function extractConciseItemLabel(row) {
  if (!row) return ''
  const target = String(row.target || '').trim()
  const verb = String(row.verb || '').trim()
  const ctx = stripLeadingVerbText(verb, row.summary)
  if (row.kind === 'tool' || row.kind === 'cron') {
    if (target && !GENERIC_TOOL_TARGETS.has(target)) return target
    if (verb && !GENERIC_TOOL_VERBS.has(verb)) return verb
    return ctx || target || verb
  }
  return target || ctx || verb
}

function formatConciseTargetList(labels, maxUnique = 3) {
  const counts = new Map()
  for (const raw of labels) {
    const label = String(raw || '').trim()
    if (!label) continue
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  if (counts.size === 0) return ''
  const formatted = []
  for (const [label, cnt] of counts.entries()) {
    formatted.push(cnt > 1 ? `${label} ×${cnt}` : label)
  }
  if (formatted.length <= maxUnique) {
    return formatted.join(', ')
  }
  return `${formatted.slice(0, maxUnique).join(', ')}, +${formatted.length - maxUnique}`
}

function isRoleLikeLabel(label) {
  const s = String(label || '').trim()
  if (!s) return false
  return (
    /专员|专才|官|师|负责人|主笔|撰稿|总控|顾问|auditor|writer|reviewer|checker|analyst|drafter|verifier|qa|lead|coordinator/i.test(
      s,
    ) || /^[a-z0-9]+-[a-z0-9-]+$/i.test(s)
  )
}

function wrapCompactItem(decoded) {
  const label = extractConciseItemLabel(decoded)
  return {
    ...decoded,
    rawCount: 1,
    rawTargets: label ? [label] : [],
    rawKindCounts: { [decoded.kind]: 1 },
    mergedEventIds: [decoded.eventId],
  }
}

function mergeCompactGroup(group) {
  if (group.length === 1) return group[0]

  const first = group[0]
  const last = group[group.length - 1]
  const kind = first.kind
  let totalRawCount = 0
  const allTargets = []
  const mergedEventIds = []
  const rawKindCounts = {}
  let totalDurationMs = 0
  let hasDuration = false

  for (const item of group) {
    totalRawCount += item.rawCount || 1
    if (Array.isArray(item.rawTargets)) allTargets.push(...item.rawTargets)
    if (Array.isArray(item.mergedEventIds)) mergedEventIds.push(...item.mergedEventIds)
    else if (item.eventId) mergedEventIds.push(item.eventId)
    for (const [k, cnt] of Object.entries(item.rawKindCounts || { [item.kind]: 1 })) {
      rawKindCounts[k] = (rawKindCounts[k] || 0) + cnt
    }
    if (item.durationMs !== null && item.durationMs !== undefined && Number.isFinite(Number(item.durationMs))) {
      totalDurationMs += Number(item.durationMs)
      hasDuration = true
    }
  }

  let verb = first.verb
  let groupedCtx = ''

  if (kind === 'thought') {
    verb = '思考了'
    for (let i = group.length - 1; i >= 0; i -= 1) {
      const candidate = String(group[i]?.summary || '').trim()
      if (candidate) {
        groupedCtx = candidate
        break
      }
    }
  } else {
    groupedCtx = formatConciseTargetList(allTargets, 3)
    if (kind === 'read') {
      verb = `查阅了 ${totalRawCount} 份文件`
    } else if (kind === 'command') {
      verb = `执行了 ${totalRawCount} 条命令`
    } else if (kind === 'search') {
      verb = `检索了 ${totalRawCount} 次资料`
    } else if (kind === 'write') {
      verb = `修订了 ${totalRawCount} 处文稿`
    } else if (kind === 'tool') {
      verb = `执行了 ${totalRawCount} 项操作`
    } else if (kind === 'spawn') {
      const roleLike = allTargets.length === 0 || allTargets.some(isRoleLikeLabel)
      verb = roleLike ? `派出了 ${totalRawCount} 位专才` : `协同了 ${totalRawCount} 项任务`
    } else if (kind === 'message_subagent') {
      verb = `已联络 ${totalRawCount} 位专才`
    } else if (kind === 'wait_subagent') {
      verb = `已收到 ${totalRawCount} 份回执`
    } else if (kind === 'cron') {
      verb = `执行了 ${totalRawCount} 次巡检`
    }
  }

  return {
    ...first,
    eventId: first.eventId,
    turnKey: first.turnKey || last.turnKey || '',
    kind,
    status: 'done',
    verb,
    target: kind === 'thought' ? '' : groupedCtx,
    summary: groupedCtx,
    durationMs: hasDuration ? Math.round(totalDurationMs) : null,
    startedAt: first.startedAt || last.startedAt || '',
    updatedAt: last.updatedAt || first.updatedAt || '',
    seq: last.seq || first.seq || 0,
    rawCount: totalRawCount,
    rawTargets: allTargets,
    rawKindCounts,
    mergedEventIds,
  }
}

function coalesceAdjacentRows(items) {
  const out = []
  let run = []

  const flushRun = () => {
    if (run.length === 0) return
    out.push(mergeCompactGroup(run))
    run = []
  }

  for (const item of items) {
    if (isPinnedProcessRow(item) || !COALESCABLE_PROCESS_KINDS.has(item.kind)) {
      flushRun()
      out.push(item)
      continue
    }
    if (run.length === 0 || run[0].kind === item.kind) {
      run.push(item)
    } else {
      flushRun()
      run = [item]
    }
  }
  flushRun()
  return out
}

/**
 * Pure Antigravity-CLI-grade compaction pipeline for a single S2-D turn rail:
 *   Step 1: Preserve live/pinned rows (`status !== 'done'`, `canvas_focus`, `feedback`).
 *   Step 2: Coalesce consecutive settled same-kind rows with concise `×k` / `+N` targets.
 *   Step 3: Consolidate scattered settled `thought` rows into the opening rail thought, then re-coalesce.
 *   Step 4: Fold middle settled rows (> 5 rows total) into one quiet non-expandable elision row (`<= 6` lines).
 */
export function compactS2dProcessRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return []

  const normalized = []
  const seenEventIds = new Set()
  const seenFeedbackSeqs = new Set()
  const seenFeedbackSigs = new Set()
  for (const raw of rows) {
    const decoded = decodeV5ProcessEvent(raw)
    if (!decoded || !decoded.eventId || decoded.elided || decoded.kind === 'elided') continue
    if (seenEventIds.has(decoded.eventId)) continue
    if (decoded.kind === 'feedback') {
      const fSeq = Number(decoded.seq) || 0
      const fSig = `${decoded.verb || ''}|${decoded.summary || ''}`
      if ((fSeq > 0 && seenFeedbackSeqs.has(fSeq)) || seenFeedbackSigs.has(fSig)) continue
      if (fSeq > 0) seenFeedbackSeqs.add(fSeq)
      seenFeedbackSigs.add(fSig)
    }
    seenEventIds.add(decoded.eventId)
    normalized.push(wrapCompactItem(decoded))
  }
  if (normalized.length === 0) return []

  // Step 2: Consecutive same-kind coalescing (preserving pinned rows untouched)
  let items = coalesceAdjacentRows(normalized)

  // Step 3: Turn-level settled thought consolidation
  const settledThoughts = items.filter((r) => r.kind === 'thought' && r.status === 'done')
  const hasActiveThought = items.some((r) => r.kind === 'thought' && r.status !== 'done')
  if (settledThoughts.length >= 2 && (items.length > 3 || !hasActiveThought)) {
    const consolidatedThought = mergeCompactGroup(settledThoughts)
    const remaining = items.filter((r) => !(r.kind === 'thought' && r.status === 'done'))
    const recoalesced = coalesceAdjacentRows(remaining)
    items = [consolidatedThought, ...recoalesced]
  }

  // Step 4: Antigravity middle-elision folding when > 5 rows
  if (items.length > 5) {
    const headCount = items[0]?.kind === 'thought' ? 3 : 2
    const tailStart = items.length - 2
    if (tailStart > headCount) {
      const head = items.slice(0, headCount)
      const middle = items.slice(headCount, tailStart)
      const tail = items.slice(tailStart)

      const middlePinned = []
      const middleFoldable = []
      for (const row of middle) {
        if (isPinnedProcessRow(row)) middlePinned.push(row)
        else middleFoldable.push(row)
      }

      const totalRawActions = middleFoldable.reduce((sum, r) => sum + (r.rawCount || 1), 0)
      if (middleFoldable.length >= 1 && totalRawActions >= 2) {
        const counts = {}
        for (const r of middleFoldable) {
          for (const [k, cnt] of Object.entries(r.rawKindCounts || { [r.kind]: r.rawCount || 1 })) {
            counts[k] = (counts[k] || 0) + cnt
          }
        }
        const readCnt = counts.read || 0
        const cmdCnt = counts.command || 0
        const searchCnt = counts.search || 0
        const writeCnt = counts.write || 0
        const collabCnt =
          (counts.spawn || 0) + (counts.message_subagent || 0) + (counts.wait_subagent || 0)
        const toolCnt = (counts.tool || 0) + (counts.cron || 0)
        const thoughtCnt = counts.thought || 0

        const parts = []
        if (readCnt > 0) parts.push(`查阅 ${readCnt} 份`)
        if (cmdCnt > 0) parts.push(`命令 ${cmdCnt} 条`)
        if (searchCnt > 0) parts.push(`检索 ${searchCnt} 次`)
        if (writeCnt > 0) parts.push(`修订 ${writeCnt} 处`)
        if (collabCnt > 0) parts.push(`协作 ${collabCnt} 项`)
        if (toolCnt > 0) parts.push(`操作 ${toolCnt} 项`)
        if (thoughtCnt > 0) parts.push(`思考 ${thoughtCnt} 次`)

        const elidedText = `省略中间 ${totalRawActions} 项操作（${parts.join(' · ')}）…`
        const elidedRow = {
          eventId: `elided_${head[0]?.eventId || 'rail'}_${totalRawActions}`,
          turnKey: head[0]?.turnKey || '',
          kind: 'elided',
          status: 'elided',
          elided: true,
          elidedCount: totalRawActions,
          elidedGroups: middleFoldable.length,
          verb: '',
          target: '',
          summary: `… ${elidedText}`,
          elidedText,
          durationMs: null,
          startedAt: '',
          updatedAt: '',
          seq: 0,
        }
        items = [...head, elidedRow, ...middlePinned, ...tail]
      }
    }
  }

  return items
}

function sameChildElements(parent, desired) {
  const existing = parent.childNodes || []
  if (existing.length !== desired.length) return false
  for (let i = 0; i < desired.length; i += 1) {
    if (existing[i] !== desired[i]) return false
  }
  return true
}

function reconcileChildren(parent, desired) {
  if (sameChildElements(parent, desired)) return false
  if (typeof parent.insertBefore !== 'function') {
    parent.replaceChildren(...desired)
    return true
  }
  const desiredSet = new Set(desired)
  for (const child of Array.from(parent.childNodes)) {
    if (!desiredSet.has(child)) {
      parent.removeChild(child)
    }
  }
  for (let i = 0; i < desired.length; i += 1) {
    const node = desired[i]
    const cur = parent.childNodes[i] || null
    if (cur !== node) {
      parent.insertBefore(node, cur)
    }
  }
  return true
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function isSyntheticGapEventId(eventId) {
  return /^gap_/i.test(String(eventId || ''))
}

function isGenericAnchorContext(ctx) {
  const s = String(ctx || '').trim()
  if (!s) return true
  return (
    s === '推进当前处理步骤' ||
    s === '当前项目资料' ||
    s === '正在整合分析结果并规划下一步…' ||
    s === '正在推进当前任务…'
  )
}

function canvasFocusRowsMatch(a, b) {
  if (!a || !b || a.kind !== 'canvas_focus' || b.kind !== 'canvas_focus') return false
  const targetA = String(a.basename || a.targetFileId || a.target || a.canvasView || '')
    .trim()
    .toLowerCase()
  const targetB = String(b.basename || b.targetFileId || b.target || b.canvasView || '')
    .trim()
    .toLowerCase()
  if (!targetA || !targetB || targetA !== targetB) return false
  const secA = String(a.section || '').trim().toLowerCase()
  const secB = String(b.section || '').trim().toLowerCase()
  if (secA && secB && secA !== secB) return false
  if (a.page != null && b.page != null && Number(a.page) !== Number(b.page)) return false
  return true
}

function mergeStandaloneRowsIntoTrace(traceRows, standaloneRows) {
  if (!Array.isArray(standaloneRows) || standaloneRows.length === 0) {
    return traceRows
  }
  const hasFeedbackInTrace = traceRows.some((r) => r && r.kind === 'feedback')
  const focusRowsSeen = traceRows.filter((r) => r && r.kind === 'canvas_focus')
  const seenEventIds = new Set(traceRows.map((r) => r?.eventId).filter(Boolean))
  const extras = []
  let addedFeedback = hasFeedbackInTrace
  for (const row of standaloneRows) {
    if (!row || !row.eventId || seenEventIds.has(row.eventId)) continue
    if (row.kind === 'feedback') {
      if (addedFeedback) continue
      addedFeedback = true
    } else if (row.kind === 'canvas_focus') {
      if (focusRowsSeen.some((existing) => canvasFocusRowsMatch(existing, row))) continue
      focusRowsSeen.push(row)
    }
    seenEventIds.add(row.eventId)
    extras.push(row)
  }
  if (extras.length === 0) return traceRows
  return [...traceRows, ...extras]
}

const S2D_TEAM_ACTIVITY_TASK_TYPES = new Set([
  'turn_trace',
  'cli_thought',
  'cli_action',
  'process_event',
  'canvas_focus',
  'feedback',
])

const S2D_DIRECT_PROCESS_KINDS = new Set([
  'cli_thought',
  'cli_action',
  'process_event',
  'canvas_focus',
  'feedback',
])

function isWorkerEventLike(payload, evt) {
  const lane = String(payload?.lane || evt?.lane || '').trim().toLowerCase()
  if (lane === 'worker') return true
  const id = String(
    payload?.dispatchId || payload?.traceId || payload?.eventId || evt?.id || '',
  )
  return /^(?:trace_wk_|wk_)/i.test(id)
}

function isIgnorableByFrontdeskS2d(evt) {
  if (!evt || typeof evt !== 'object') return true
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
  const kind = String(payload.kind || '')
  if (kind === 'text' || kind === 'card' || kind === 'card_response' || kind === 'annotation_batch') return false
  if (kind === 'team_activity') {
    const taskType = String(payload.taskType || '')
    if (!S2D_TEAM_ACTIVITY_TASK_TYPES.has(taskType)) return true
    return isWorkerEventLike(payload, evt)
  }
  if (kind === 'turn_trace' || S2D_DIRECT_PROCESS_KINDS.has(kind)) {
    return isWorkerEventLike(payload, evt)
  }
  return true
}

function settledCompactSignature(compactSummary) {
  const f = compactSummary?.focusRow
  const fSig = f
    ? `${f.eventId || ''}|${f.basename || ''}|${f.canvasView || ''}|${f.targetFileId || ''}|${f.section || ''}|${f.page ?? ''}`
    : ''
  return `${compactSummary?.text || ''}\u0000${fSig}`
}

function processRowRenderSig(row) {
  if (!row) return ''
  if (row.elided || row.kind === 'elided') {
    return `elided|${row.eventId || ''}|${row.elidedCount || 0}|${row.elidedText || row.summary || ''}`
  }
  return [
    row.eventId || '',
    row.kind || '',
    row.status || '',
    row.verb || '',
    row.target || '',
    row.summary || '',
    row.status === 'running' ? (row.startedAt || '') : (row.durationMs ?? ''),
    row.basename || '',
    row.section || '',
    row.page ?? '',
    row.canvasView || '',
    row.targetFileId || '',
  ].join('\u0000')
}

function computeStatsSig(st) {
  if (!st || typeof st !== 'object') return ''
  return `${st.total || 0},${st.read || 0},${st.command || 0},${st.search || 0},${st.write || 0},${st.collab || 0},${st.other || 0}`
}

function computeFrontdeskTracesSig(turnTracesById) {
  if (!turnTracesById || typeof turnTracesById !== 'object') return ''
  let sig = ''
  for (const [k, tr] of Object.entries(turnTracesById)) {
    if (!tr || typeof tr !== 'object') continue
    const tid = String(tr.traceId || k)
    if (String(tr.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(tid)) {
      continue
    }
    const rows = Array.isArray(tr.rows) ? tr.rows : []
    let rowSig = ''
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]
      if (!r) continue
      rowSig += `${r.eventId || r.id || i}:${r.kind || ''}:${r.status || ''}:${r.verb || ''}:${r.summary || ''}:${r.durationMs ?? ''};`
    }
    sig += `${tid}|${tr.seq || 0}|${tr.updatedAt || ''}|${computeStatsSig(tr.stats)}|${rowSig}\u0001`
  }
  return sig
}

function computeFrontdeskProcessRowsSig(processRowsById, processRowOrder) {
  if (!processRowsById || typeof processRowsById !== 'object') return ''
  const order =
    Array.isArray(processRowOrder) && processRowOrder.length > 0
      ? processRowOrder
      : Object.keys(processRowsById)
  let sig = ''
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i]
    const r = processRowsById[id]
    if (!r || typeof r !== 'object') continue
    const eid = String(r.eventId || id)
    if (String(r.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eid)) {
      continue
    }
    sig += `${eid}|${r.kind || ''}|${r.status || ''}|${r.verb || ''}|${r.target || ''}|${r.summary || ''}|${r.durationMs ?? ''}|${r.updatedAt || ''}\u0001`
  }
  return sig
}

function computeFailedMessagesSig(failedMessages) {
  if (!Array.isArray(failedMessages) || failedMessages.length === 0) return ''
  let sig = ''
  for (let i = 0; i < failedMessages.length; i += 1) {
    const f = failedMessages[i]
    if (!f) continue
    sig += `${f.localId || i}|${f.retrying ? '1' : '0'}|${f.errorMessage || ''}|${f.body || ''}\u0001`
  }
  return sig
}

function computeCompactionInputSig(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return ''
  let sig = `${rows.length}\u0001`
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    sig += `${r.eventId || ''}|${r.kind || ''}|${r.status || ''}|${r.verb || ''}|${r.target || ''}|${r.summary || ''}|${r.durationMs ?? ''}|${r.seq || 0}\u0001`
  }
  return sig
}

export function createS2dStream({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  fetchImpl = null,
  onShowToast = null,
  onCanvasFocus = null,
  onRespondCard = null,
  onQuickOptionSelect = null,
  sanitizeAgentText = (raw) => sanitizeActivityText(raw),
  nowFn = () => Date.now(),
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-s2d-stream-host')
  const streamEl = createEl(d, 'div', 'v5-s2d-stream')
  mountEl.replaceChildren(streamEl)

  // Strict in-place registries: DOM nodes keyed by eventId / message key so updates NEVER duplicate rows
  const processNodesById = new Map() // eventId -> HTMLElement (.v5-p-row)
  const processRowSigById = new Map() // eventId -> last rendered signature (prevents no-op replaceChildren!)
  const settledCompactByRailKey = new Map() // railKey -> { lineEl, ringEl, txtEl, sepEl, docBtn, focusPayload, sig }
  const compactedRailCache = new Map() // railKey -> { sig, rows } (memoizes compactS2dProcessRows on historical rails)
  let decodedProcessCache = new WeakMap() // rawObj -> { status, verb, target, summary, updatedAt, durationMs, decoded }
  let decodedTurnTraceCache = new WeakMap() // rawObj -> { seq, updatedAt, rowsLen, tailStatus, summaryStr, statsTotal, decoded }
  const userNodesByKey = new Map() // key -> HTMLElement (.v5-s2d-user)
  const agentNodesByKey = new Map() // key -> HTMLElement (.v5-open-ans)
  const agentBodyByKey = new Map() // key -> rawBody (skips repeated 25-regex sanitize on cached replies)
  const agentQuickOptsByKey = new Map() // key -> extracted quickOptions spec | null
  const agentComparisonByKey = new Map() // key -> extracted design_comparison spec | null
  const cardSpecCacheByKey = new Map() // key -> { evtRef, status, spec }
  const railNodesByKey = new Map() // railKey -> HTMLElement (.v5-s2d-rail-wrap)
  const turnNodesByKey = new Map() // turnKey -> HTMLElement (.v5-s2d-turn)
  const decisionNodesByKey = new Map() // decKey -> HTMLElement (.v5-decision-strip | .v5-qa-stepper | .v5-iga-card | .v5-decision-confirmed)
  const qaStateByCardId = new Map() // cardId -> { currentIdx, answers, submitting, errorText }
  const igaStateByKey = new Map() // decKey -> IGA comparison card state
  const seenOpenCardIds = new Set() // cardId already revealed in viewport
  const collapseTimersByRailKey = new Map() // railKey -> timeoutId
  const localRespondedCards = new Map() // cardId -> chosenLabel
  const localSelectedQuickOpts = new Map() // decKey -> chosenLabel
  const pendingCardSubmissions = new Set() // cardId currently in-flight
  const postReplyAnchoredTraceIds = new Set() // traceIds that started post-reply with concrete running work (sticky placement, 0 teleport on settle!)
  let activeRailEl = null
  let hasAnyContent = false
  let currentProjectId = null
  let timerInterval = null
  // O(delta) dirty-check state: skips redundant full reconciles when only non-Frontdesk/worker events arrived
  let hasSyncedOnce = false
  let lastEventsRef = null
  let lastEventsCount = 0
  let lastEventsTailRef = null
  let lastSyncRunning = false
  let lastSyncTurnStartedAt = ''
  let lastSyncActiveHeadline = ''
  let lastSyncActiveStatsSig = ''
  let lastSyncFailedSig = ''
  let lastSyncTracesSig = ''
  let lastSyncProcessRowsSig = ''
  let localMutationVersion = 0
  let lastSyncMutationVersion = -1
  // Persistent pure-animation live anchor: created ONCE while running, updated strictly IN-PLACE
  // so the spinning Twilight Indigo SVG arc & GPU sheen NEVER flicker or reset!
  let liveAnchor = null

  function invalidateSyncCache() {
    hasSyncedOnce = false
    lastEventsRef = null
    lastEventsCount = 0
    lastEventsTailRef = null
  }

  function decodeProcessCached(raw) {
    if (!raw || typeof raw !== 'object') return null
    const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw
    const status = p.status ?? ''
    const verb = p.verb ?? ''
    const target = p.target ?? p.targetSection ?? ''
    const summary = p.summary ?? ''
    const updatedAt = p.updatedAt ?? raw.createdAt ?? ''
    const durationMs = p.durationMs ?? ''
    const cached = decodedProcessCache.get(raw)
    if (
      cached &&
      cached.status === status &&
      cached.verb === verb &&
      cached.target === target &&
      cached.summary === summary &&
      cached.updatedAt === updatedAt &&
      cached.durationMs === durationMs
    ) {
      return cached.decoded
    }
    const decoded = decodeV5ProcessEvent(raw)
    decodedProcessCache.set(raw, {
      status,
      verb,
      target,
      summary,
      updatedAt,
      durationMs,
      decoded,
    })
    return decoded
  }

  function decodeTurnTraceCached(raw) {
    if (!raw || typeof raw !== 'object') return null
    const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw
    const seq = raw.seq ?? 0
    const updatedAt = raw.updatedAt ?? raw.createdAt ?? p.updatedAt ?? ''
    const rows = Array.isArray(raw.rows) ? raw.rows : Array.isArray(p.rows) ? p.rows : null
    const rowsLen = rows ? rows.length : -1
    const tailRow = rows && rows.length > 0 ? rows[rows.length - 1] : null
    const tailStatus = tailRow ? `${tailRow.status || ''}|${tailRow.verb || ''}|${tailRow.summary || ''}` : ''
    const summaryStr = typeof p.summary === 'string' ? p.summary : ''
    const statsTotal = raw.stats?.total ?? p.stats?.total ?? -1
    const cached = decodedTurnTraceCache.get(raw)
    if (
      cached &&
      cached.seq === seq &&
      cached.updatedAt === updatedAt &&
      cached.rowsLen === rowsLen &&
      cached.tailStatus === tailStatus &&
      cached.summaryStr === summaryStr &&
      cached.statsTotal === statsTotal
    ) {
      return cached.decoded
    }
    const decoded = decodeV5TurnTraceEvent(raw)
    decodedTurnTraceCache.set(raw, {
      seq,
      updatedAt,
      rowsLen,
      tailStatus,
      summaryStr,
      statsTotal,
      decoded,
    })
    return decoded
  }

  function ensureProcessRowElement(row, rowOpts, onBeforeMutate = null) {
    if (!row || !row.eventId) return null
    const nextSig = processRowRenderSig(row)
    let rowEl = processNodesById.get(row.eventId)
    if (rowEl) {
      if (processRowSigById.get(row.eventId) !== nextSig) {
        onBeforeMutate?.()
        patchS2dProcessRow(rowEl, row, rowOpts)
        processRowSigById.set(row.eventId, nextSig)
      }
      return rowEl
    }
    onBeforeMutate?.()
    rowEl = createS2dProcessRow(row, rowOpts)
    if (rowEl) {
      processNodesById.set(row.eventId, rowEl)
      processRowSigById.set(row.eventId, nextSig)
    }
    return rowEl
  }

  function clearCollapseTimers() {
    for (const tid of collapseTimersByRailKey.values()) {
      clearTimeout(tid)
    }
    collapseTimersByRailKey.clear()
  }

  function createPersistentLiveAnchor(startedAtMs) {
    const startIso = new Date(startedAtMs).toISOString()
    const el = createS2dProcessRow(
      {
        eventId: '__v5_live_anchor__',
        kind: 'thought',
        status: 'running',
        verb: '正在推进',
        summary: LIVE_ANCHOR_PHASES[0],
        startedAt: startIso,
      },
      { doc: d, nowMs: nowFn() },
    )
    el.classList.add('v5-p-live-anchor')
    el.dataset.liveAnchor = 'true'
    const verbEl = el.querySelector('.v5-p-verb')
    const durEl = el.querySelector('[data-live-timer="true"]')
    const shimmerTxtEl = el.querySelector('.v5-shimmer-txt')
    return {
      el,
      verbEl,
      durEl,
      shimmerTxtEl,
      startedAtMs,
      phaseIdx: 0,
      carriedEventId: null,
      effortSummary: '',
      shortContext: '',
      hasConcreteStep: false,
    }
  }

  function composeLiveAnchorShimmerText(anchor) {
    const phasePhrase = LIVE_ANCHOR_PHASES[anchor.phaseIdx % LIVE_ANCHOR_PHASES.length]
    if (anchor.effortSummary) {
      if (anchor.hasConcreteStep && anchor.shortContext) {
        return `${anchor.effortSummary} · ${anchor.shortContext}`
      }
      return `${anchor.effortSummary} · ${phasePhrase}`
    }
    if (anchor.hasConcreteStep && anchor.shortContext) {
      return /^\(.*\)$/.test(anchor.shortContext) ? anchor.shortContext : `(${anchor.shortContext})`
    }
    return phasePhrase
  }

  function updateLiveAnchorInPlace({
    startedAtMs,
    activeStep = null,
    activeStats = null,
    activeHeadline = '',
    nowMs = nowFn(),
  }) {
    if (!liveAnchor) {
      liveAnchor = createPersistentLiveAnchor(startedAtMs)
    } else if (Number.isFinite(startedAtMs)) {
      liveAnchor.startedAtMs = startedAtMs
    }

    const startIso = new Date(liveAnchor.startedAtMs).toISOString()
    if (liveAnchor.el.dataset.startedAt !== startIso) {
      liveAnchor.el.dataset.startedAt = startIso
    }

    const isGap = Boolean(activeStep && isSyntheticGapEventId(activeStep.eventId))
    const hasConcreteStep = Boolean(activeStep && !isGap)
    liveAnchor.hasConcreteStep = hasConcreteStep
    liveAnchor.carriedEventId = hasConcreteStep ? activeStep.eventId : null
    const nextEventId = hasConcreteStep ? activeStep.eventId : '__v5_live_anchor__'
    const nextKind = hasConcreteStep ? activeStep.kind : 'thought'
    if (liveAnchor.el.dataset.eventId !== nextEventId) {
      liveAnchor.el.dataset.eventId = nextEventId
    }
    if (liveAnchor.el.dataset.processKind !== nextKind) {
      liveAnchor.el.dataset.processKind = nextKind
    }
    if (liveAnchor.el.dataset.processStatus !== 'running') {
      liveAnchor.el.dataset.processStatus = 'running'
    }

    const verb =
      hasConcreteStep && activeStep.verb ? activeStep.verb : '正在推进'

    let shortContext = ''
    if (hasConcreteStep) {
      const stripped = stripLeadingVerbText(
        activeStep.verb,
        activeStep.summary || activeStep.target || '',
      )
      if (!isGenericAnchorContext(stripped)) {
        shortContext = stripped
      }
    } else if (!activeStats && activeHeadline && !isGenericAnchorContext(activeHeadline)) {
      // Optional non-generic headline when no concrete step or stats yet
      shortContext = ''
    }

    const effortSummary = formatEffortStatsSummary(activeStats)
    const elapsedMs = Math.max(0, nowMs - liveAnchor.startedAtMs)
    const phaseIdx = Math.floor(elapsedMs / LIVE_ANCHOR_PHASE_MS) % LIVE_ANCHOR_PHASES.length

    liveAnchor.effortSummary = effortSummary
    liveAnchor.shortContext = shortContext
    liveAnchor.phaseIdx = phaseIdx

    if (liveAnchor.verbEl && liveAnchor.verbEl.textContent !== verb) {
      liveAnchor.verbEl.textContent = verb
    }
    if (liveAnchor.durEl) {
      liveAnchor.durEl.textContent = formatProcessDuration(elapsedMs, { live: true })
    }
    const nextShimmer = composeLiveAnchorShimmerText(liveAnchor)
    if (liveAnchor.shimmerTxtEl && liveAnchor.shimmerTxtEl.textContent !== nextShimmer) {
      liveAnchor.shimmerTxtEl.textContent = nextShimmer
    }
    return liveAnchor.el
  }

  function removeLiveAnchor() {
    if (!liveAnchor) return
    if (liveAnchor.el.parentNode) {
      liveAnchor.el.parentNode.removeChild(liveAnchor.el)
    }
    liveAnchor = null
  }

  function stopLiveTimer() {
    if (timerInterval) {
      clearInterval(timerInterval)
      timerInterval = null
    }
  }

  function tickRunningTimers() {
    const now = nowFn()
    let anyRunning = false
    if (liveAnchor) {
      anyRunning = true
      const elapsedMs = Math.max(0, now - liveAnchor.startedAtMs)
      if (liveAnchor.durEl) {
        const nextDur = formatProcessDuration(elapsedMs, { live: true })
        if (liveAnchor.durEl.textContent !== nextDur) {
          liveAnchor.durEl.textContent = nextDur
        }
      }
      const nextPhaseIdx = Math.floor(elapsedMs / LIVE_ANCHOR_PHASE_MS) % LIVE_ANCHOR_PHASES.length
      if (nextPhaseIdx !== liveAnchor.phaseIdx) {
        liveAnchor.phaseIdx = nextPhaseIdx
        const nextShimmer = composeLiveAnchorShimmerText(liveAnchor)
        if (liveAnchor.shimmerTxtEl && liveAnchor.shimmerTxtEl.textContent !== nextShimmer) {
          liveAnchor.shimmerTxtEl.textContent = nextShimmer
        }
      }
    }
    for (const rowEl of processNodesById.values()) {
      if (!rowEl.parentNode || rowEl.dataset?.processStatus !== 'running') continue
      anyRunning = true
      const startedAt = rowEl.dataset?.startedAt
      const durEl = rowEl.querySelector?.('[data-live-timer="true"]')
      if (durEl && startedAt && Number.isFinite(Date.parse(startedAt))) {
        const nextDur = formatProcessDuration(Math.max(0, now - Date.parse(startedAt)), {
          live: true,
        })
        if (durEl.textContent !== nextDur) {
          durEl.textContent = nextDur
        }
      }
    }
    if (!anyRunning) stopLiveTimer()
  }

  function ensureLiveTimer() {
    let anyRunning = Boolean(liveAnchor)
    if (!anyRunning) {
      for (const rowEl of processNodesById.values()) {
        if (rowEl.parentNode && rowEl.dataset?.processStatus === 'running') {
          anyRunning = true
          break
        }
      }
    }
    if (anyRunning && !timerInterval) {
      timerInterval = setInterval(tickRunningTimers, 100)
    } else if (!anyRunning && timerInterval) {
      stopLiveTimer()
    }
  }

  function scrollToBottomIfNear() {
    const nearBottom =
      mountEl.scrollHeight - mountEl.scrollTop - mountEl.clientHeight <= 260 ||
      mountEl.scrollHeight <= mountEl.clientHeight
    if (nearBottom && Number.isFinite(mountEl.scrollHeight)) {
      mountEl.scrollTop = mountEl.scrollHeight
    }
  }

  function ensureRail() {
    if (activeRailEl && activeRailEl.parentNode === streamEl) {
      return activeRailEl
    }
    const rail = createEl(d, 'div', 'v5-s2d-rail-wrap')
    streamEl.appendChild(rail)
    activeRailEl = rail
    return rail
  }

  function clearColdPlaceholder() {
    streamEl.classList.remove('is-cold')
    const cold = streamEl.querySelector?.('.v5-s2d-cold')
    if (cold && cold.parentNode) {
      cold.parentNode.removeChild(cold)
    }
  }

  function renderColdState() {
    streamEl.classList.add('is-cold')
    streamEl.replaceChildren(createEl(d, 'div', 'v5-s2d-cold', COLD_WELCOME_COPY))
    activeRailEl = null
    hasAnyContent = false
  }

  function buildUserTurnElement(evt) {
    const payload = evt.payload || evt
    const row = createEl(d, 'div', 'v5-s2d-user')
    if (evt.seq != null) row.dataset.eventSeq = String(evt.seq)

    const col = createEl(d, 'div', 'v5-s2d-user-col')
    const txt = createEl(d, 'p', 'v5-s2d-txt', String(payload.body || '').trim())
    col.appendChild(txt)

    // Render `↳` attachment sub-line ONLY when the turn actually has attachments (ZERO workspace file-count noise!)
    const rawAtts = Array.isArray(payload.attachments) ? payload.attachments : []
    const fileAtts = rawAtts.filter((a) => a && !isVoiceAttachment(a) && !isInlineAudioAttachment(a) && (a.filename || a.name))
    if (fileAtts.length > 0) {
      const tree = createEl(d, 'div', 'v5-s2d-att-tree')
      fileAtts.forEach((att, idx) => {
        const item = createEl(d, 'span', 'v5-s2d-att-item')
        if (idx === 0) {
          const branch = createEl(d, 'span', 'v5-s2d-branch', '↳')
          branch.setAttribute('aria-hidden', 'true')
          item.appendChild(branch)
        }
        const fname = String(att.filename || att.name)
        item.append(
          createAttachmentIconSvg(d, fname, att.mimeType),
          createEl(d, 'span', 'v5-s2d-att-name', fname),
        )
        if (att.bytes !== undefined && att.bytes !== null && Number(att.bytes) > 0) {
          item.appendChild(createEl(d, 'span', 'v5-s2d-size', `· ${formatBytes(att.bytes)}`))
        }
        tree.appendChild(item)
      })
      col.appendChild(tree)
    }
    appendInlineAudioBars(col, rawAtts, { projectId: currentProjectId, doc: d })

    const timeText = formatTime(evt.createdAt)
    const timeEl = createEl(d, 'span', 'v5-s2d-time', timeText)
    row.append(col, timeEl)
    return row
  }

  function buildAgentAnswerElement(evt, cleanBody) {
    // Pure #FFFFFF editorial Markdown prose — ZERO bubble/card wrapper, ZERO fake `定位/下载` file cards!
    const ansEl = createEl(d, 'div', 'v5-open-ans')
    if (evt.seq != null) ansEl.dataset.eventSeq = String(evt.seq)
    if (cleanBody) renderEditorialMarkdown(ansEl, cleanBody, d)
    appendInlineAudioBars(ansEl, (evt.payload || evt)?.attachments, { projectId: currentProjectId, doc: d })
    return ansEl
  }

  function buildSettledCompactChildren(railKey, compactSummary, rowOpts, onBeforeMutate = null) {
    const out = []
    if (compactSummary.text || compactSummary.focusRow) {
      const nextSig = settledCompactSignature(compactSummary)
      let cached = settledCompactByRailKey.get(railKey)
      if (!cached) {
        onBeforeMutate?.()
        const lineEl = createEl(d, 'div', 'v5-p-settled-line')
        const ringEl = createEl(d, 'span', 'v5-g-ring')
        ringEl.setAttribute('aria-hidden', 'true')
        cached = {
          lineEl,
          ringEl,
          txtEl: null,
          sepEl: null,
          docBtn: null,
          focusPayload: null,
          sig: null,
        }
        settledCompactByRailKey.set(railKey, cached)
      }

      if (cached.sig !== nextSig) {
        onBeforeMutate?.()
        cached.sig = nextSig
        const lineKids = [cached.ringEl]

        if (compactSummary.text) {
          if (!cached.txtEl) {
            cached.txtEl = createEl(d, 'span', 'v5-p-settled-txt', compactSummary.text)
          } else if (cached.txtEl.textContent !== compactSummary.text) {
            cached.txtEl.textContent = compactSummary.text
          }
          lineKids.push(cached.txtEl)
        }

        if (compactSummary.focusRow) {
          const fRow = compactSummary.focusRow
          const sepText = compactSummary.text ? '· 已打开' : '已打开'
          if (!cached.sepEl) {
            cached.sepEl = createEl(d, 'span', 'v5-p-settled-sep', sepText)
          } else if (cached.sepEl.textContent !== sepText) {
            cached.sepEl.textContent = sepText
          }
          lineKids.push(cached.sepEl)

          const docLabel = fRow.basename
            ? `《${fRow.basename}》`
            : fRow.canvasView === 'swarm'
              ? '专家白板'
              : fRow.canvasView === 'personal'
                ? '个人资料空间'
                : '项目简报'
          cached.focusPayload = {
            focusId: fRow.eventId,
            view: fRow.canvasView || (fRow.basename ? 'doc' : 'brief'),
            fileId: fRow.targetFileId || null,
            path: fRow.basename || null,
            basename: fRow.basename || null,
            section: fRow.section || null,
            page: fRow.page ?? null,
          }
          if (!cached.docBtn) {
            const docBtn = createEl(d, 'button', 'v5-p-doc-link', docLabel)
            docBtn.type = 'button'
            const entryRef = cached
            docBtn.addEventListener('click', () => {
              if (entryRef.focusPayload) {
                onCanvasFocus?.(entryRef.focusPayload)
              }
            })
            cached.docBtn = docBtn
          } else if (cached.docBtn.textContent !== docLabel) {
            cached.docBtn.textContent = docLabel
          }
          cached.docBtn.dataset.canvasFocusEventId = fRow.eventId
          lineKids.push(cached.docBtn)
        } else {
          cached.focusPayload = null
        }

        reconcileChildren(cached.lineEl, lineKids)
      }

      out.push(cached.lineEl)
    } else {
      settledCompactByRailKey.delete(railKey)
    }

    for (const fRow of compactSummary.failedRows || []) {
      const rowEl = ensureProcessRowElement(fRow, rowOpts, onBeforeMutate)
      if (rowEl) out.push(rowEl)
    }
    return out
  }

  function renderDecisionElement(seg, { isResponded, confirmedLabel, isLatestBundle = true }) {
    const spec = seg.spec
    const key = seg.key

    if (spec.kind === 'design_comparison') {
      let igaState = igaStateByKey.get(key)
      if (!igaState) {
        igaState = createInitialIgaState(spec)
        igaStateByKey.set(key, igaState)
      }
      const existing = decisionNodesByKey.get(key) || null
      const submitLockKey = spec.cardId || key
      const rerenderSelf = () => {
        const localChosen =
          spec.source === 'card' && spec.cardId
            ? localRespondedCards.get(spec.cardId) || ''
            : localSelectedQuickOpts.get(key) || ''
        const nowResponded = Boolean(
          isResponded || igaState.settled || localChosen || spec.status !== 'open',
        )
        const nowLabel = nowResponded
          ? localChosen || igaState.settledLabel || confirmedLabel
          : ''
        renderIgaComparisonCard({
          doc: d,
          existingEl: decisionNodesByKey.get(key) || existing,
          spec,
          cardState: igaState,
          isResponded: nowResponded,
          confirmedLabel: nowLabel,
          onSubmitSelection: handleIgaSubmit,
          onRerender: rerenderSelf,
        })
      }
      const handleIgaSubmit = (selection) => {
        if (pendingCardSubmissions.has(submitLockKey)) return Promise.resolve()
        pendingCardSubmissions.add(submitLockKey)
        const runPromise =
          spec.source === 'card' && spec.cardId
            ? Promise.resolve(onRespondCard?.(spec.cardId, selection.cardPayload))
            : Promise.resolve(onQuickOptionSelect?.(selection.messageText))
        return runPromise
          .then(() => {
            if (spec.source === 'card' && spec.cardId) {
              localRespondedCards.set(spec.cardId, selection.confirmedLabel)
            } else {
              localSelectedQuickOpts.set(key, selection.confirmedLabel)
            }
            igaState.settled = true
            igaState.settledLabel = selection.confirmedLabel
            localMutationVersion += 1
          })
          .finally(() => {
            pendingCardSubmissions.delete(submitLockKey)
          })
      }
      const igaEl = renderIgaComparisonCard({
        doc: d,
        existingEl: existing,
        spec,
        cardState: igaState,
        isResponded: Boolean(isResponded || igaState.settled),
        confirmedLabel: confirmedLabel || igaState.settledLabel || '',
        onSubmitSelection: handleIgaSubmit,
        onRerender: rerenderSelf,
      })
      decisionNodesByKey.set(key, igaEl)
      return igaEl
    }

    if (spec.kind === 'qa_stepper') {
      let stepState = qaStateByCardId.get(spec.cardId)
      if (!stepState) {
        stepState = createInitialQaState(spec)
        qaStateByCardId.set(spec.cardId, stepState)
      }
      const existing = decisionNodesByKey.get(key) || null
      const rerenderSelf = () => {
        const localChosen = localRespondedCards.get(spec.cardId) || ''
        const nowResponded = Boolean(isResponded || localChosen || spec.status !== 'open')
        const nowLabel = nowResponded ? localChosen || confirmedLabel : ''
        renderQaStepperElement({
          doc: d,
          existingEl: decisionNodesByKey.get(key) || existing,
          spec,
          stepState,
          isResponded: nowResponded,
          confirmedLabel: nowLabel,
          onSubmitPayload: handleQaSubmit,
          onRerender: rerenderSelf,
        })
      }
      const handleQaSubmit = (cardId, payload, nextConfirmed) => {
        if (pendingCardSubmissions.has(cardId)) return Promise.resolve()
        pendingCardSubmissions.add(cardId)
        return Promise.resolve(onRespondCard?.(cardId, payload))
          .then(() => {
            localRespondedCards.set(cardId, nextConfirmed)
            stepState.submitting = false
            renderQaStepperElement({
              doc: d,
              existingEl: decisionNodesByKey.get(key),
              spec,
              stepState,
              isResponded: true,
              confirmedLabel: nextConfirmed,
              onSubmitPayload: handleQaSubmit,
              onRerender: rerenderSelf,
            })
          })
          .finally(() => {
            pendingCardSubmissions.delete(cardId)
          })
      }
      const qaEl = renderQaStepperElement({
        doc: d,
        existingEl: existing,
        spec,
        stepState,
        isResponded,
        confirmedLabel,
        onSubmitPayload: handleQaSubmit,
        onRerender: rerenderSelf,
      })
      decisionNodesByKey.set(key, qaEl)
      return qaEl
    }

    const isDeliverableBundle = spec.cardType === 'deliverable_bundle'
    const bundleFilesCount = Array.isArray(spec.bundleFiles) ? spec.bundleFiles.length : 0
    const desiredState = isResponded ? 'confirmed' : 'open'
    const headerLabel =
      spec.semanticHeader &&
      spec.semanticHeader !== spec.title &&
      !spec.title.includes(spec.semanticHeader)
        ? `${spec.semanticHeader} · ${spec.title}`
        : spec.title
    const stateSig = `${desiredState}:${confirmedLabel || ''}:${spec.items.length}:${headerLabel}:${isDeliverableBundle ? (isLatestBundle ? 'latest' : 'old') : ''}:${bundleFilesCount}:${currentProjectId || ''}`
    const existing = decisionNodesByKey.get(key)
    if (existing && existing.dataset.decisionSig === stateSig) {
      return existing
    }

    const wrap = existing || createEl(d, 'div', '')
    wrap.dataset.decisionSig = stateSig
    wrap.dataset.decisionState = desiredState
    if (spec.cardId) wrap.dataset.cardId = spec.cardId
    if (isDeliverableBundle) {
      wrap.dataset.latestBundle = isLatestBundle ? 'true' : 'false'
    }

    if (isResponded) {
      wrap.className = 'v5-decision-confirmed'
      const mark = createEl(d, 'span', 'v5-dec-ok-mark', '✓')
      mark.setAttribute('aria-hidden', 'true')
      const txt = createEl(d, 'span', 'v5-dec-ok-txt', `已确认：${confirmedLabel}`)
      wrap.replaceChildren(mark, txt)
      decisionNodesByKey.set(key, wrap)
      return wrap
    }

    wrap.className = `v5-decision-strip${isDeliverableBundle ? (isLatestBundle ? ' is-latest-deliverable-bundle' : ' is-superseded-deliverable-bundle') : ''}`
    const eyebrow = createEl(d, 'div', 'v5-dec-eyebrow')
    const titleGroup = createEl(d, 'span', 'v5-dec-title-grp')
    titleGroup.appendChild(createEl(d, 'span', 'v5-dec-title', headerLabel))
    if (isDeliverableBundle) {
      if (isLatestBundle) {
        const latestPill = createEl(d, 'span', 'v5-deliv-latest-pill', '最新定稿')
        latestPill.dataset.latestOfficial = 'true'
        titleGroup.appendChild(latestPill)
      } else {
        titleGroup.appendChild(createEl(d, 'span', 'v5-deliv-superseded-pill', '历史版本 · 已有更新定稿'))
      }
    }
    eyebrow.append(
      titleGroup,
      createEl(d, 'span', 'v5-dec-hint', spec.hint),
    )

    const kids = [eyebrow]
    if (spec.desc) {
      kids.push(createEl(d, 'div', 'v5-dec-desc', spec.desc))
    }

    if (isDeliverableBundle && (bundleFilesCount > 0 || currentProjectId)) {
      const delivBox = createEl(d, 'div', 'v5-deliv-bundle-box')
      if (bundleFilesCount > 0) {
        const fileListEl = createEl(d, 'div', 'v5-deliv-bundle-files')
        for (const f of spec.bundleFiles.slice(0, 6)) {
          if (!f || !f.filename) continue
          const isOldFile = isArchivedOrSupersededDeliverablePath(f.path || '', f.filename)
          const row = createEl(d, 'div', `v5-deliv-bundle-file${isOldFile ? ' is-superseded-history' : ''}`)
          row.appendChild(createEl(d, 'span', 'v5-deliv-bundle-fname', sanitizeAgentText(f.filename) || f.filename))
          if (isLatestBundle && !isOldFile) {
            row.appendChild(createEl(d, 'span', 'v5-deliv-latest-pill is-compact', '最新定稿'))
          }
          fileListEl.appendChild(row)
        }
        delivBox.appendChild(fileListEl)
      }
      if (isLatestBundle && currentProjectId) {
        const packRow = createEl(d, 'div', 'v5-deliv-bundle-pack-row')
        const packStatus = createEl(d, 'span', 'v5-deliv-pack-status')
        const packBtn = createEl(d, 'button', 'v5-deliv-zip-btn', '一键打包下载最新送审包')
        packBtn.type = 'button'
        packBtn.dataset.action = 'download-latest-bundle'
        packBtn.dataset.projectId = currentProjectId
        let packing = false
        packBtn.addEventListener('click', () => {
          if (packing || !currentProjectId) return
          packing = true
          packBtn.disabled = true
          packBtn.textContent = '正在打包最新送审包…'
          packStatus.textContent = ''
          packStatus.classList.remove('is-error')
          void downloadLatestDeliverablesBundle(currentProjectId, {
            fetchImpl,
            doc: d,
            win,
            onShowToast: (msg, tone) => {
              onShowToast?.(msg, tone)
              packStatus.textContent = msg
              packStatus.classList.toggle('is-error', tone === 'warn')
            },
          })
            .catch(() => {})
            .finally(() => {
              packing = false
              packBtn.disabled = false
              packBtn.textContent = '一键打包下载最新送审包'
            })
        })
        packRow.append(packBtn, packStatus)
        delivBox.appendChild(packRow)
      }
      kids.push(delivBox)
    }

    const listEl = createEl(d, 'div', 'v5-dec-list')
    spec.items.forEach((item, idx) => {
      const btn = createEl(d, 'button', `v5-dec-item${item.lead ? ' is-lead' : ''}`)
      btn.type = 'button'
      btn.dataset.decisionOptionId = item.id
      if (spec.cardId) btn.dataset.cardId = spec.cardId

      const main = createEl(d, 'span', 'v5-dec-item-main')
      const badge = createEl(d, 'span', 'v5-dec-num', CIRCLED_NUMS[idx] || `${idx + 1}.`)
      badge.setAttribute('aria-hidden', 'true')
      const lbl = createEl(d, 'span', 'v5-dec-label', item.label)
      main.append(badge, lbl)

      const right = createEl(d, 'span', 'v5-dec-item-right')
      if (item.hint) {
        right.appendChild(createEl(d, 'span', 'v5-dec-tag', item.hint))
      }
      const arrow = createEl(d, 'span', 'v5-dec-arrow', '→')
      arrow.setAttribute('aria-hidden', 'true')
      right.appendChild(arrow)

      btn.append(main, right)
      btn.addEventListener('click', () => {
        if (spec.source === 'card' && spec.cardId) {
          if (pendingCardSubmissions.has(spec.cardId)) return
          pendingCardSubmissions.add(spec.cardId)
          wrap.classList.add('is-submitting')
          for (const b of listEl.querySelectorAll('button')) b.disabled = true
          const payload = item.actionPayload || {
            action: 'submit',
            values: { selection: item.id },
            comment: item.label,
          }
          Promise.resolve(onRespondCard?.(spec.cardId, payload))
            .then(() => {
              localRespondedCards.set(spec.cardId, item.label)
              localMutationVersion += 1
              renderDecisionElement(seg, { isResponded: true, confirmedLabel: item.label })
            })
            .catch(() => {
              wrap.classList.remove('is-submitting')
              for (const b of listEl.querySelectorAll('button')) b.disabled = false
            })
            .finally(() => {
              pendingCardSubmissions.delete(spec.cardId)
            })
        } else {
          localSelectedQuickOpts.set(key, item.label)
          localMutationVersion += 1
          renderDecisionElement(seg, { isResponded: true, confirmedLabel: item.label })
          void onQuickOptionSelect?.(item.promptText || item.label)
        }
      })
      listEl.appendChild(btn)
    })
    kids.push(listEl)
    wrap.replaceChildren(...kids)
    decisionNodesByKey.set(key, wrap)
    return wrap
  }

  function upsertProcessRow(rawRow) {
    const decoded = decodeV5ProcessEvent(rawRow)
    if (!decoded || !decoded.eventId) return null

    invalidateSyncCache()
    clearColdPlaceholder()
    hasAnyContent = true

    const rowOpts = {
      doc: d,
      nowMs: nowFn(),
      onCanvasFocus,
    }

    const existing = processNodesById.get(decoded.eventId)
    if (existing) {
      ensureProcessRowElement(decoded, rowOpts)
      ensureLiveTimer()
      return existing
    }

    const rail = ensureRail()
    const created = ensureProcessRowElement(decoded, rowOpts)
    if (created) {
      rail.appendChild(created)
      ensureLiveTimer()
    }
    return created
  }

  function reset(projectId = null) {
    stopLiveTimer()
    clearCollapseTimers()
    removeLiveAnchor()
    invalidateSyncCache()
    currentProjectId = projectId
    processNodesById.clear()
    processRowSigById.clear()
    settledCompactByRailKey.clear()
    compactedRailCache.clear()
    decodedProcessCache = new WeakMap()
    decodedTurnTraceCache = new WeakMap()
    userNodesByKey.clear()
    agentNodesByKey.clear()
    agentBodyByKey.clear()
    agentQuickOptsByKey.clear()
    agentComparisonByKey.clear()
    cardSpecCacheByKey.clear()
    railNodesByKey.clear()
    turnNodesByKey.clear()
    decisionNodesByKey.clear()
    qaStateByCardId.clear()
    igaStateByKey.clear()
    seenOpenCardIds.clear()
    localRespondedCards.clear()
    localSelectedQuickOpts.clear()
    pendingCardSubmissions.clear()
    postReplyAnchoredTraceIds.clear()
    activeRailEl = null
    hasAnyContent = false
    renderColdState()
  }

  /**
   * Synchronize the full S2-D stream:
   * - Primary path: renders daemon-folded `turn_trace` snapshots directly (pure display, zero re-folding).
   * - Pure-animation live anchor: while `isRunning === true`, guarantees EXACTLY ONE smooth animated
   *   `.v5-p-row.st-active.v5-p-live-anchor` at the bottom of the active rail (0ms instant start,
   *   continuous turn timer, local phase rotation during silence, live rising effort counter).
   * - Legacy fallback: compacts older persisted raw `cli_thought`/`cli_action` Postgres rows & attaches
   *   post-reply same-turn teardown events into the pre-reply rail.
   * - Strict in-place DOM node identity by `eventId` (zero timer/shimmer churn).
   */
  function sync({
    projectId = null,
    events = [],
    processRowsById = {},
    processRowOrder = [],
    turnTracesById = {},
    failedMessages = [],
    isRunning = false,
    turnStartedAt = null,
    activeStats = null,
    activeHeadline = '',
  } = {}) {
    if (projectId !== currentProjectId) {
      reset(projectId)
    }

    const evList = Array.isArray(events) ? events : []
    const runningNow = Boolean(isRunning)
    const nextTurnStartedAt = String(turnStartedAt || '')
    const nextActiveHeadline = String(activeHeadline || '')
    const nextActiveStatsSig = computeStatsSig(activeStats)
    const nextFailedSig = computeFailedMessagesSig(failedMessages)
    const nextTracesSig = computeFrontdeskTracesSig(turnTracesById)
    const nextProcessRowsSig = computeFrontdeskProcessRowsSig(processRowsById, processRowOrder)

    // O(delta) fast-path skip: when only non-Frontdesk/worker/background events were appended
    // (or redundant syncFromState() calls fired with identical state), do ZERO work & ZERO DOM touches!
    if (
      hasSyncedOnce &&
      evList === lastEventsRef &&
      evList.length >= lastEventsCount &&
      (lastEventsCount === 0 || evList[lastEventsCount - 1] === lastEventsTailRef) &&
      runningNow === lastSyncRunning &&
      nextTurnStartedAt === lastSyncTurnStartedAt &&
      nextActiveHeadline === lastSyncActiveHeadline &&
      nextActiveStatsSig === lastSyncActiveStatsSig &&
      nextFailedSig === lastSyncFailedSig &&
      nextTracesSig === lastSyncTracesSig &&
      nextProcessRowsSig === lastSyncProcessRowsSig &&
      localMutationVersion === lastSyncMutationVersion
    ) {
      let onlyIgnorableDelta = true
      for (let k = lastEventsCount; k < evList.length; k += 1) {
        if (!isIgnorableByFrontdeskS2d(evList[k])) {
          onlyIgnorableDelta = false
          break
        }
      }
      if (onlyIgnorableDelta) {
        lastEventsCount = evList.length
        lastEventsTailRef = evList.length > 0 ? evList[evList.length - 1] : null
        return
      }
    }

    // Lazy scroll-proximity reader: NEVER reads `mountEl.scrollHeight` (avoiding forced layout reflow
    // during unrelated Left Canvas tab/file renders!) until the first actual DOM mutation occurs!
    let wasNearBottomCached = null
    let domMutated = false
    const markBeforeDomMutation = () => {
      if (wasNearBottomCached === null) {
        wasNearBottomCached =
          mountEl.scrollHeight - mountEl.scrollTop - mountEl.clientHeight <= 260 ||
          mountEl.scrollHeight <= mountEl.clientHeight
      }
      domMutated = true
    }
    const reconcileTracked = (parent, desired) => {
      if (sameChildElements(parent, desired)) return false
      markBeforeDomMutation()
      return reconcileChildren(parent, desired)
    }

    const segments = []
    const turnBounds = [{ startSegIdx: 0, startSeq: 0, turnKeys: new Set() }]
    let activeTurnBoundIdx = 0
    let currentTurnStartIdx = 0
    let railCounter = 0
    const processRefById = new Map() // eventId -> { railSeg, rowIdx }
    const attachedProcessEventIds = new Set() // Strict per-turn assignment guard: NEVER dump historical rows into latest turn!
    const traceRailById = new Map() // traceId -> railSeg
    const turnKeysWithTrace = new Set()
    const seenMsgKeys = new Set()
    const cardResponsesByCardId = new Map() // cardId -> card_response payload
    const cardResponseSeqByCardId = new Map() // cardId -> card_response event seq

    for (const evt of evList) {
      const p = evt?.payload
      if (p && p.kind === 'card_response' && p.cardId) {
        const cid = String(p.cardId)
        cardResponsesByCardId.set(cid, p)
        const respSeq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0
        if (respSeq > 0) cardResponseSeqByCardId.set(cid, respSeq)
      }
    }

    const getTurnSliceRange = (boundIdx = activeTurnBoundIdx) => {
      const safeIdx = Math.max(0, Math.min(turnBounds.length - 1, boundIdx))
      const start = turnBounds[safeIdx].startSegIdx
      const end =
        safeIdx + 1 < turnBounds.length ? turnBounds[safeIdx + 1].startSegIdx : segments.length
      return { start, end, boundIdx: safeIdx }
    }

    const insertSegmentInTurn = (seg, insertIdx, ownerBoundIdx) => {
      segments.splice(insertIdx, 0, seg)
      for (let b = ownerBoundIdx + 1; b < turnBounds.length; b += 1) {
        turnBounds[b].startSegIdx += 1
      }
      currentTurnStartIdx = turnBounds[activeTurnBoundIdx].startSegIdx
    }

    const removeSegmentAt = (removeIdx) => {
      segments.splice(removeIdx, 1)
      for (let b = 1; b < turnBounds.length; b += 1) {
        if (turnBounds[b].startSegIdx > removeIdx) {
          turnBounds[b].startSegIdx -= 1
        }
      }
      currentTurnStartIdx = turnBounds[activeTurnBoundIdx].startSegIdx
    }

    const createRailSeg = (turnKey = '', { preFolded = false, traceId = null, boundIdx = activeTurnBoundIdx } = {}) => {
      railCounter += 1
      const ownerStart = turnBounds[boundIdx]?.startSegIdx ?? currentTurnStartIdx
      return {
        type: 'rail',
        key: traceId
          ? `trace:${traceId}`
          : turnKey
            ? `rail:${boundIdx}:${ownerStart}:${turnKey}`
            : `rail:${boundIdx}:${ownerStart}:${railCounter}`,
        turnKey: turnKey || '',
        preFolded,
        traceId,
        stats: null,
        rows: [],
        standaloneRows: [],
      }
    }

    const findRailInTurnSlice = (start, end) => {
      for (let i = end - 1; i >= start; i -= 1) {
        if (segments[i]?.type === 'rail') return segments[i]
      }
      return null
    }

    const findTraceRailInTurnSlice = (start, end) => {
      for (let i = end - 1; i >= start; i -= 1) {
        if (segments[i]?.type === 'rail' && segments[i].preFolded) return segments[i]
      }
      return null
    }

    const findFirstAgentInTurnSliceIdx = (start, end, traceSeq = 0) => {
      for (let i = start; i < end; i += 1) {
        const seg = segments[i]
        if (!seg) continue
        if (seg.type === 'agent') return i
        if (seg.type === 'decision' && seg.spec?.source === 'card') {
          const cid = String(seg.spec.cardId || '')
          const respSeq = cid ? cardResponseSeqByCardId.get(cid) || 0 : 0
          const isResponded = Boolean(cid && cardResponsesByCardId.has(cid))
          if (!isResponded || (traceSeq > 0 && respSeq > 0 && traceSeq <= respSeq)) {
            return i
          }
        }
      }
      return -1
    }

    const turnSliceHasMatchingFeedback = (start, end, decodedRow) => {
      if (!decodedRow || decodedRow.kind !== 'feedback') return false
      const targetSeq = Number(decodedRow.seq) || 0
      const targetId = decodedRow.eventId
      for (let i = start; i < end; i += 1) {
        const seg = segments[i]
        if (!seg || seg.type !== 'rail') continue
        for (const r of [...(seg.rows || []), ...(seg.standaloneRows || [])]) {
          if (!r || r.kind !== 'feedback') continue
          if (r.eventId === targetId) return true
          if (targetSeq > 0 && Number(r.seq) === targetSeq) return true
        }
      }
      return false
    }

    const resolveTargetBoundIdxForReconcile = (decoded) => {
      if (decoded?.turnKey) {
        for (let b = 0; b < turnBounds.length; b += 1) {
          if (turnBounds[b].turnKeys.has(decoded.turnKey)) return b
        }
      }
      const rowSeq = Number(decoded?.seq) || 0
      if (rowSeq > 0) {
        let matched = -1
        let firstCustomerStartSeq = Infinity
        for (let b = 0; b < turnBounds.length; b += 1) {
          const sSeq = turnBounds[b].startSeq
          if (sSeq > 0) {
            if (sSeq < firstCustomerStartSeq) firstCustomerStartSeq = sSeq
            if (sSeq <= rowSeq) matched = b
          }
        }
        if (matched >= 0) return matched
        if (Number.isFinite(firstCustomerStartSeq) && rowSeq < firstCustomerStartSeq) {
          return 0
        }
      }
      return turnBounds.length - 1
    }

    const attachTurnTrace = (
      decodedTrace,
      targetBoundIdx = activeTurnBoundIdx,
      { firstEvtHadConcreteRunning = false } = {},
    ) => {
      if (!decodedTrace || !decodedTrace.traceId || decodedTrace.rows.length === 0) return
      const { start, end, boundIdx } = getTurnSliceRange(targetBoundIdx)
      if (decodedTrace.turnKey) {
        turnKeysWithTrace.add(decodedTrace.turnKey)
        turnBounds[boundIdx].turnKeys.add(decodedTrace.turnKey)
      }
      for (const r of decodedTrace.rows) {
        if (r?.eventId) attachedProcessEventIds.add(r.eventId)
      }

      const existingRail = traceRailById.get(decodedTrace.traceId)
      if (existingRail) {
        existingRail.rows = decodedTrace.rows
        existingRail.stats = decodedTrace.stats || existingRail.stats || null
        existingRail.preFolded = true
        if (decodedTrace.turnKey) existingRail.turnKey = decodedTrace.turnKey
        return
      }

      const railSeg = createRailSeg(decodedTrace.turnKey, {
        preFolded: true,
        traceId: decodedTrace.traceId,
        boundIdx,
      })
      railSeg.rows = decodedTrace.rows
      railSeg.stats = decodedTrace.stats || null
      traceRailById.set(decodedTrace.traceId, railSeg)

      // Absorb any earlier standalone `feedback` / `canvas_focus` rows strictly within THIS turn
      // so they stay in ONE unified rail above the live anchor (and never bleed across turns!).
      let sliceEnd = end
      for (let i = sliceEnd - 1; i >= start; i -= 1) {
        const prev = segments[i]
        if (!prev || prev.type !== 'rail' || prev.preFolded) continue
        const kept = []
        for (const r of prev.rows) {
          if (r && (r.kind === 'feedback' || r.kind === 'canvas_focus')) {
            attachedProcessEventIds.add(r.eventId)
            processRefById.delete(r.eventId)
            if (!railSeg.standaloneRows.some((x) => x && x.eventId === r.eventId)) {
              railSeg.standaloneRows.push(r)
            }
          } else if (r) {
            kept.push(r)
          }
        }
        prev.rows = kept
        if (prev.rows.length === 0) {
          removeSegmentAt(i)
          sliceEnd -= 1
        }
      }

      // If a settled or gap-only turn_trace arrives after an agent answer/card in the same turn,
      // place BEFORE the reply immediately so pre-reply traces never mount below and teleport above.
      // Conversely, if a trace first arrived after Beat 1 with a concrete running post-reply tool,
      // keep it anchored AFTER Beat 1 (before Beat 2) even after it settles (zero below->above teleport!).
      const noConcreteRunning = decodedTrace.rows.every(
        (r) => !r || r.status !== 'running' || isSyntheticGapEventId(r.eventId),
      )
      const firstAgentIdx = findFirstAgentInTurnSliceIdx(start, sliceEnd, decodedTrace.seq)
      if (firstAgentIdx >= 0) {
        if (!noConcreteRunning || firstEvtHadConcreteRunning) {
          postReplyAnchoredTraceIds.add(decodedTrace.traceId)
        }
        if (noConcreteRunning && !postReplyAnchoredTraceIds.has(decodedTrace.traceId)) {
          insertSegmentInTurn(railSeg, firstAgentIdx, boundIdx)
          return
        }
      }
      insertSegmentInTurn(railSeg, sliceEnd, boundIdx)
    }

    const attachProcessRow = (
      decodedRow,
      { forceTail = false, targetBoundIdx = activeTurnBoundIdx } = {},
    ) => {
      if (!decodedRow || !decodedRow.eventId) return
      const { start, end, boundIdx } = getTurnSliceRange(targetBoundIdx)
      if (!forceTail) {
        attachedProcessEventIds.add(decodedRow.eventId)
        if (decodedRow.turnKey) turnBounds[boundIdx].turnKeys.add(decodedRow.turnKey)
      }

      // Standalone server-emitted `feedback` / `canvas_focus` arriving while a `turn_trace`
      // rail exists in the target turn MUST merge into that SAME turn's rail (above the live anchor)
      // and deduplicate against matching trace rows rather than creating a stray rail below!
      if (
        !forceTail &&
        (decodedRow.kind === 'feedback' || decodedRow.kind === 'canvas_focus')
      ) {
        const traceRail = findTraceRailInTurnSlice(start, end)
        if (traceRail) {
          const existingIdx = traceRail.standaloneRows.findIndex(
            (r) =>
              r &&
              (r.eventId === decodedRow.eventId ||
                (decodedRow.kind === 'feedback' &&
                  Number(decodedRow.seq) > 0 &&
                  Number(r.seq) === Number(decodedRow.seq))),
          )
          if (existingIdx >= 0) {
            traceRail.standaloneRows[existingIdx] = decodedRow
          } else {
            traceRail.standaloneRows.push(decodedRow)
          }
          return
        }
      }

      if (!forceTail && decodedRow.turnKey && turnKeysWithTrace.has(decodedRow.turnKey)) {
        return
      }
      const existingRef = processRefById.get(decodedRow.eventId)
      if (existingRef) {
        existingRef.railSeg.rows[existingRef.rowIdx] = decodedRow
        if (!existingRef.railSeg.turnKey && decodedRow.turnKey) {
          existingRef.railSeg.turnKey = decodedRow.turnKey
        }
        return
      }

      if (!forceTail && turnSliceHasMatchingFeedback(start, end, decodedRow)) {
        return
      }

      if (forceTail) {
        const lastSeg = segments[segments.length - 1]
        let tailRail = lastSeg && lastSeg.type === 'rail' && !lastSeg.preFolded ? lastSeg : null
        if (!tailRail) {
          tailRail = createRailSeg(decodedRow.turnKey, { boundIdx: turnBounds.length - 1 })
          segments.push(tailRail)
        }
        const rowIdx = tailRail.rows.length
        tailRail.rows.push(decodedRow)
        processRefById.set(decodedRow.eventId, { railSeg: tailRail, rowIdx })
        return
      }

      const lastInTurn = end > start ? segments[end - 1] : null
      if (lastInTurn && lastInTurn.type === 'rail' && !lastInTurn.preFolded) {
        if (!lastInTurn.turnKey && decodedRow.turnKey) lastInTurn.turnKey = decodedRow.turnKey
        const rowIdx = lastInTurn.rows.length
        lastInTurn.rows.push(decodedRow)
        processRefById.set(decodedRow.eventId, { railSeg: lastInTurn, rowIdx })
        return
      }

      // Legacy DB fallback: attach post-reply same-turn settled rows into the rail BEFORE the agent reply!
      if (lastInTurn && lastInTurn.type === 'agent') {
        const prevRail = findRailInTurnSlice(start, end)
        const sameTurnKey = Boolean(
          prevRail &&
            !prevRail.preFolded &&
            decodedRow.turnKey &&
            prevRail.turnKey &&
            decodedRow.turnKey === prevRail.turnKey,
        )
        const untaggedSettledTeardown = Boolean(
          prevRail &&
            !prevRail.preFolded &&
            decodedRow.status === 'done' &&
            (!decodedRow.turnKey || !prevRail.turnKey || prevRail.turnKey === decodedRow.turnKey),
        )
        if (prevRail && (sameTurnKey || untaggedSettledTeardown)) {
          if (!prevRail.turnKey && decodedRow.turnKey) prevRail.turnKey = decodedRow.turnKey
          const rowIdx = prevRail.rows.length
          prevRail.rows.push(decodedRow)
          processRefById.set(decodedRow.eventId, { railSeg: prevRail, rowIdx })
          return
        }
        if (!prevRail && decodedRow.status === 'done') {
          const firstAgentIdx = findFirstAgentInTurnSliceIdx(start, end)
          if (firstAgentIdx >= 0) {
            const preReplyRail = createRailSeg(decodedRow.turnKey, { boundIdx })
            insertSegmentInTurn(preReplyRail, firstAgentIdx, boundIdx)
            const rowIdx = preReplyRail.rows.length
            preReplyRail.rows.push(decodedRow)
            processRefById.set(decodedRow.eventId, { railSeg: preReplyRail, rowIdx })
            return
          }
        }
      }

      const nextRail = createRailSeg(decodedRow.turnKey, { boundIdx })
      insertSegmentInTurn(nextRail, end, boundIdx)
      const rowIdx = nextRail.rows.length
      nextRail.rows.push(decodedRow)
      processRefById.set(decodedRow.eventId, { railSeg: nextRail, rowIdx })
    }

    // 1. Walk project events in order (with fast O(1) skips for non-Frontdesk/worker & cached entries)
    for (let idx = 0; idx < evList.length; idx += 1) {
      const evt = evList[idx]
      if (!evt || typeof evt !== 'object') continue
      const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
      const payloadKind = String(payload.kind || '')
      const role = evt.actor?.role || 'system'

      // Advance customer turn boundaries on `card_response` (`action !== 'accept'`) and `annotation_batch`
      // so follow-up Turn 2 traces stay strictly after Turn 1's agent text & cards (never teleporting above!).
      if (
        role === 'customer' &&
        ((payloadKind === 'card_response' && payload.action !== 'accept') ||
          payloadKind === 'annotation_batch')
      ) {
        currentTurnStartIdx = segments.length
        turnBounds.push({
          startSegIdx: segments.length,
          startSeq: Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0,
          turnKeys: new Set(),
        })
        activeTurnBoundIdx = turnBounds.length - 1
        continue
      }

      // Skip non-visual telemetry frames early before any JSON.parse / regex decoding
      if (
        payloadKind === 'tool_activity' ||
        payloadKind === 'coordinator_receipt' ||
        payloadKind === 'file_updated' ||
        payloadKind === 'swarm_board_post' ||
        payloadKind === 'agent_handoff' ||
        payloadKind === 'agent_challenge' ||
        payloadKind === 'card_response' ||
        payloadKind === 'annotation_batch'
      ) {
        continue
      }

      const effectiveKind =
        payloadKind === 'team_activity' ? String(payload.taskType || '') : payloadKind

      // 1a. Primary path: daemon-folded `turn_trace` snapshot (pure display!)
      // STRICT ISOLATION: skip background worker traces (`lane: 'worker'` / `trace_wk_*`) BEFORE JSON.parse!
      if (effectiveKind === 'turn_trace') {
        const rawTraceId = String(payload.dispatchId || payload.traceId || '')
        if (
          String(payload.lane || evt.lane || '').trim().toLowerCase() === 'worker' ||
          /^trace_wk_/i.test(rawTraceId)
        ) {
          continue
        }
        const latestTrace = rawTraceId ? turnTracesById?.[rawTraceId] : null
        // Already attached the authoritative latest snapshot for this traceId in this pass -> skip redundant re-decodes!
        if (rawTraceId && latestTrace && traceRailById.has(rawTraceId)) {
          continue
        }
        const resolved = decodeTurnTraceCached(latestTrace || evt)
        if (!resolved || resolved.lane === 'worker' || /^trace_wk_/i.test(resolved.traceId)) {
          continue
        }
        const firstEvtDecoded = latestTrace ? decodeTurnTraceCached(evt) : resolved
        const firstEvtHadConcreteRunning = Boolean(
          firstEvtDecoded &&
            firstEvtDecoded.rows.some(
              (r) => r && r.status === 'running' && !isSyntheticGapEventId(r.eventId),
            ),
        )
        attachTurnTrace(resolved, activeTurnBoundIdx, { firstEvtHadConcreteRunning })
        continue
      }

      // 1b. Legacy DB fallback: raw `cli_thought` / `cli_action` / `process_event` / `feedback` / `canvas_focus`
      if (S2D_DIRECT_PROCESS_KINDS.has(effectiveKind)) {
        const rawEventId = String(
          payload.dispatchId || payload.eventId || payload.thoughtId || payload.actionId || '',
        )
        if (
          String(payload.lane || evt.lane || '').trim().toLowerCase() === 'worker' ||
          /^(?:trace_wk_|wk_)/i.test(rawEventId)
        ) {
          continue
        }
        const latestStateRow = rawEventId ? processRowsById?.[rawEventId] : null
        const resolved = decodeProcessCached(latestStateRow || evt)
        if (!resolved || resolved.lane === 'worker' || /^(?:trace_wk_|wk_)/i.test(resolved.eventId)) {
          continue
        }
        attachProcessRow(resolved, { targetBoundIdx: activeTurnBoundIdx })
        continue
      }

      if (payloadKind === 'team_activity') {
        continue
      }

      const key = evt.seq != null ? `seq:${evt.seq}` : evt.id ? `id:${evt.id}` : `idx:${idx}`
      if (seenMsgKeys.has(key)) continue

      if (payloadKind === 'card') {
        const cardStatus = String(payload.status || 'open')
        const cachedCard = cardSpecCacheByKey.get(key)
        let spec
        if (cachedCard && cachedCard.evtRef === evt && cachedCard.status === cardStatus) {
          spec = cachedCard.spec
        } else {
          spec = extractCardDecisionSpec(evt, sanitizeAgentText, idx)
          cardSpecCacheByKey.set(key, { evtRef: evt, status: cardStatus, spec })
        }
        if (spec) {
          seenMsgKeys.add(key)
          segments.push({ type: 'decision', key: `card:${spec.cardId}`, evt, spec })
        }
        continue
      }

      if (payloadKind === 'text') {
        if (role === 'customer') {
          seenMsgKeys.add(key)
          currentTurnStartIdx = segments.length
          turnBounds.push({
            startSegIdx: segments.length,
            startSeq: Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0,
            turnKeys: new Set(),
          })
          activeTurnBoundIdx = turnBounds.length - 1
          segments.push({ type: 'user', key, evt })
        } else if (role === 'agent') {
          const rawBody = String(payload.body || '').trim()
          const hasAudioAtts = Array.isArray(payload.attachments) && payload.attachments.some(isInlineAudioAttachment)
          if (!rawBody && !hasAudioAtts) continue
          const bodyKey = hasAudioAtts ? `${rawBody}|a${payload.attachments.length}` : rawBody
          const hasCachedNode = agentNodesByKey.has(key) && agentBodyByKey.get(key) === bodyKey
          let cleanBody = ''
          let qoSpec = null
          let cmpSpec = null
          if (hasCachedNode) {
            qoSpec = agentQuickOptsByKey.get(key) || null
            cmpSpec = agentComparisonByKey.get(key) || null
          } else {
            cleanBody = rawBody ? sanitizeAgentText(rawBody) : ''
            if (!cleanBody && !hasAudioAtts) continue
            qoSpec = extractQuickOptionsSpec(evt, sanitizeAgentText)
            cmpSpec = extractDesignComparisonSpec(evt, sanitizeAgentText, idx)
            agentBodyByKey.set(key, bodyKey)
            agentQuickOptsByKey.set(key, qoSpec)
            agentComparisonByKey.set(key, cmpSpec)
          }
          seenMsgKeys.add(key)
          segments.push({ type: 'agent', key, evt, cleanBody })
          if (cmpSpec) {
            segments.push({ type: 'decision', key: `cmp:${key}`, evt, spec: cmpSpec })
          }
          if (qoSpec) {
            segments.push({ type: 'decision', key: `qo:${key}`, evt, spec: qoSpec })
          }
        }
      }
    }

    // 2a. Reconcile any daemon-folded `turn_trace` present in `state.s2dTurnTracesById` not yet attached from events
    for (const trace of Object.values(turnTracesById || {})) {
      if (!trace || !trace.traceId || traceRailById.has(trace.traceId)) continue
      if (trace.lane === 'worker' || /^trace_wk_/i.test(String(trace.traceId))) continue
      const decoded = decodeTurnTraceCached(trace)
      if (!decoded || decoded.lane === 'worker' || /^trace_wk_/i.test(decoded.traceId)) continue
      const targetBoundIdx = resolveTargetBoundIdxForReconcile(decoded)
      attachTurnTrace(decoded, targetBoundIdx)
    }

    // 2b. Reconcile any legacy process rows present in `state.s2dProcessRowsById` not yet attached from events
    // STRICT PER-TURN ISOLATION: skip every eventId already assigned in Step 1, and route any remaining
    // historical row strictly to the turn matching its `turnKey` or `seq` (NEVER dump onto the latest turn!).
    const order =
      Array.isArray(processRowOrder) && processRowOrder.length > 0
        ? processRowOrder
        : Object.keys(processRowsById || {})
    for (const id of order) {
      const row = processRowsById?.[id]
      if (!row) continue
      if (row.lane === 'worker' || /^(?:trace_wk_|wk_)/i.test(String(row.eventId || id))) continue
      const decoded = decodeProcessCached(row)
      if (!decoded || !decoded.eventId) continue
      if (decoded.lane === 'worker' || /^(?:trace_wk_|wk_)/i.test(decoded.eventId)) continue
      if (attachedProcessEventIds.has(decoded.eventId)) continue
      const targetBoundIdx = resolveTargetBoundIdxForReconcile(decoded)
      attachProcessRow(decoded, { targetBoundIdx })
    }

    // 3. Failed outbound messages -> borderless inline fault row on trailing 1px rail
    for (const failed of Array.isArray(failedMessages) ? failedMessages : []) {
      if (!failed || !failed.localId) continue
      const fid = `failed_${failed.localId}`
      const decoded = decodeV5ProcessEvent({
        eventId: fid,
        kind: 'thought',
        status: 'failed',
        verb: failed.retrying ? '正在重新发送' : '消息发送失败',
        summary: failed.errorMessage || failed.body || '网络波动，发送未成功',
      })
      if (decoded) {
        attachProcessRow(decoded, { forceTail: true })
      }
    }

    if (segments.length === 0 && !runningNow) {
      removeLiveAnchor()
      processNodesById.clear()
      processRowSigById.clear()
      settledCompactByRailKey.clear()
      renderColdState()
      stopLiveTimer()
      hasSyncedOnce = true
      lastEventsRef = evList
      lastEventsCount = evList.length
      lastEventsTailRef = evList.length > 0 ? evList[evList.length - 1] : null
      lastSyncRunning = runningNow
      lastSyncTurnStartedAt = nextTurnStartedAt
      lastSyncActiveHeadline = nextActiveHeadline
      lastSyncActiveStatsSig = nextActiveStatsSig
      lastSyncFailedSig = nextFailedSig
      lastSyncTracesSig = nextTracesSig
      lastSyncProcessRowsSig = nextProcessRowsSig
      lastSyncMutationVersion = localMutationVersion
      return
    }

    // Ensure an active trailing rail exists at the end of the stream whenever `isRunning === true`
    let activeTrailingRailSeg = null
    if (runningNow) {
      const lastSeg = segments[segments.length - 1]
      if (lastSeg && lastSeg.type === 'rail') {
        activeTrailingRailSeg = lastSeg
      } else {
        activeTrailingRailSeg = {
          type: 'rail',
          key: `live-anchor-rail:${currentTurnStartIdx}`,
          turnKey: '',
          preFolded: true,
          traceId: null,
          stats: null,
          rows: [],
        }
        segments.push(activeTrailingRailSeg)
      }
    }

    hasAnyContent = true
    if (streamEl.classList.contains('is-cold')) {
      streamEl.classList.remove('is-cold')
    }
    const nowMs = nowFn()
    const rowOpts = {
      doc: d,
      nowMs,
      onCanvasFocus,
    }

    // Group chronological segments cleanly into F1 `.v5-s2d-turn` containers first so rail
    // preparation knows whether each rail's turn already has an answer (text OR interactive card).
    const turns = []
    const railOwnerTurn = new Map() // seg -> { turn, isLatestTurn }
    for (const seg of segments) {
      const isTurnAnswerSeg =
        seg.type === 'agent' || (seg.type === 'decision' && seg.spec?.source === 'card')
      if (seg.type === 'user' || turns.length === 0) {
        turns.push({
          key: seg.type === 'user' ? `turn:${seg.key}` : 'turn:leading',
          segments: [seg],
          hasAnswer: isTurnAnswerSeg,
        })
      } else {
        const curTurn = turns[turns.length - 1]
        curTurn.segments.push(seg)
        if (isTurnAnswerSeg) curTurn.hasAnswer = true
      }
    }
    const latestTurnIdx = turns.length - 1
    for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
      const turn = turns[tIdx]
      const isLatestTurn = tIdx === latestTurnIdx
      for (const seg of turn.segments) {
        if (seg.type === 'rail') {
          railOwnerTurn.set(seg, { turn, isLatestTurn })
        }
      }
    }

    // Prepare display rows per rail so we can cleanly hand over carried DOM nodes on settle.
    // Strict Chronological Law: settled/non-running factual rows ALWAYS appear ABOVE any
    // running/spinning row, non-live rails NEVER render spinning rows (`gap_*` dropped, leftover
    // running rows coerced to `done`), and multi-beat post-reply concrete tool steps carry into
    // `foldedActiveStep` so the live anchor stays 100% in sync with heartbeat-tips!
    const preparedRails = new Map()
    let foldedActiveStep = null
    let trailingTraceStats = null
    for (const seg of segments) {
      if (seg.type !== 'rail') continue
      let baseDisplayRows
      if (seg.preFolded) {
        baseDisplayRows = mergeStandaloneRowsIntoTrace(seg.rows, seg.standaloneRows)
      } else {
        const compSig = computeCompactionInputSig(seg.rows)
        const cachedComp = compactedRailCache.get(seg.key)
        if (cachedComp && cachedComp.sig === compSig) {
          baseDisplayRows = cachedComp.rows
        } else {
          baseDisplayRows = compactS2dProcessRows(seg.rows)
          compactedRailCache.set(seg.key, { sig: compSig, rows: baseDisplayRows })
        }
      }
      if (runningNow && seg === activeTrailingRailSeg) {
        const settledRows = []
        for (const r of baseDisplayRows) {
          if (r && r.status === 'running') {
            if (
              !foldedActiveStep ||
              !isSyntheticGapEventId(r.eventId) ||
              isSyntheticGapEventId(foldedActiveStep.eventId)
            ) {
              foldedActiveStep = r
            }
          } else if (r) {
            settledRows.push(r)
          }
        }
        if (seg.stats) trailingTraceStats = seg.stats
        preparedRails.set(seg, settledRows)
      } else {
        const owner = railOwnerTurn.get(seg)
        const isLatestTurnRail = Boolean(owner?.isLatestTurn)
        const turnHasAnswer = Boolean(owner?.turn?.hasAnswer)
        const settledRows = []
        for (const r of baseDisplayRows) {
          if (!r) continue
          if (isSyntheticGapEventId(r.eventId)) continue
          if (r.status === 'running') {
            if (runningNow && isLatestTurnRail && r.kind !== 'thought') {
              foldedActiveStep = r
              if (seg.stats) trailingTraceStats = seg.stats
              continue
            }
            if (turnHasAnswer || !runningNow || !isLatestTurnRail) {
              settledRows.push({ ...r, status: 'done' })
              continue
            }
          }
          settledRows.push(r)
        }
        preparedRails.set(seg, settledRows)
      }
    }

    // Capture pre-settle rendered height of any expanded rail BEFORE `removeLiveAnchor()` mutates
    // its children, so settle-collapse starts from the exact previous visual height (zero snap!).
    const measureRailHeight = (el, fallback) => {
      if (typeof el.getBoundingClientRect === 'function') {
        const rectH = Math.round(el.getBoundingClientRect().height)
        if (Number.isFinite(rectH) && rectH > 0) return rectH
      }
      const offH = Number(el.offsetHeight)
      if (Number.isFinite(offH) && offH > 0) return offH
      const scrH = Number(el.scrollHeight)
      if (Number.isFinite(scrH) && scrH > 0) return scrH
      return fallback
    }
    const preSettleHeightByRailEl = new Map()
    for (const rEl of railNodesByKey.values()) {
      if (rEl && rEl.dataset?.railState === 'expanded') {
        preSettleHeightByRailEl.set(
          rEl,
          measureRailHeight(
            rEl,
            Math.max(44, Math.max(2, rEl.childNodes?.length || 0) * 22),
          ),
        )
      }
    }

    // On running -> settled transition, preserve DOM node identity if the carried backend eventId
    // is now rendered as a settled/failed row; otherwise remove the live anchor cleanly!
    if (!runningNow && liveAnchor) {
      const carriedId = liveAnchor.carriedEventId
      let handoffMatch = false
      if (carriedId && !processNodesById.has(carriedId)) {
        for (const rows of preparedRails.values()) {
          if (rows.some((r) => r && r.eventId === carriedId)) {
            handoffMatch = true
            break
          }
        }
      }
      if (handoffMatch && carriedId) {
        processNodesById.set(carriedId, liveAnchor.el)
        processRowSigById.delete(carriedId)
        liveAnchor = null
      } else {
        removeLiveAnchor()
      }
    }

    const desiredTurnEls = []
    const activeProcessIds = new Set()
    const activeRailKeys = new Set()
    const activeTurnKeys = new Set()
    const activeDecisionKeys = new Set()
    let hasNewOpenCard = false
    let lastRailEl = null

    for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
      const turn = turns[tIdx]
      const isLatestTurn = tIdx === latestTurnIdx
      activeTurnKeys.add(turn.key)

      let turnEl = turnNodesByKey.get(turn.key)
      if (!turnEl) {
        markBeforeDomMutation()
        turnEl = createEl(d, 'div', 'v5-s2d-turn')
        turnNodesByKey.set(turn.key, turnEl)
      }
      const nextTurnState = isLatestTurn ? 'current' : 'historical'
      if (turnEl.dataset.turnState !== nextTurnState) {
        turnEl.classList.toggle('is-current', isLatestTurn)
        turnEl.classList.toggle('is-historical', !isLatestTurn)
        turnEl.dataset.turnState = nextTurnState
      }

      const desiredTurnChildren = []

      for (const seg of turn.segments) {
        if (seg.type === 'user') {
          let userEl = userNodesByKey.get(seg.key)
          if (!userEl) {
            userEl = buildUserTurnElement(seg.evt)
            userNodesByKey.set(seg.key, userEl)
          }
          desiredTurnChildren.push(userEl)
          lastRailEl = null
        } else if (seg.type === 'agent') {
          let ansEl = agentNodesByKey.get(seg.key)
          if (!ansEl) {
            ansEl = buildAgentAnswerElement(seg.evt, seg.cleanBody)
            agentNodesByKey.set(seg.key, ansEl)
          }
          desiredTurnChildren.push(ansEl)
          lastRailEl = null
        } else if (seg.type === 'decision') {
          const spec = seg.spec
          if (spec.source === 'card') {
            const resp = cardResponsesByCardId.get(spec.cardId) || null
            const localChosen = localRespondedCards.get(spec.cardId) || ''
            const isResponded = Boolean(resp || localChosen || spec.status !== 'open')
            if (!isResponded && !seenOpenCardIds.has(spec.cardId)) {
              seenOpenCardIds.add(spec.cardId)
              hasNewOpenCard = true
            }
            const confirmedLabel = isResponded
              ? spec.kind === 'qa_stepper'
                ? resolveQaConfirmedLabel(spec, resp, localChosen)
                : spec.kind === 'design_comparison'
                  ? resolveIgaConfirmedLabel(spec, resp, localChosen)
                  : resolveConfirmedDecisionLabel(spec, resp, localChosen)
              : ''
            const isLatestBundle =
              spec.cardType === 'deliverable_bundle'
                ? isLatestDeliverableBundleEvent(evList, spec.cardId, seg.evt?.seq)
                : true
            const decEl = renderDecisionElement(seg, { isResponded, confirmedLabel, isLatestBundle })
            activeDecisionKeys.add(seg.key)
            desiredTurnChildren.push(decEl)
          } else if (spec.source === 'text_comparison') {
            const localChosen = localSelectedQuickOpts.get(seg.key) || ''
            const isResponded = Boolean(
              localChosen || spec.settled || spec.selectedOptionIds?.length > 0,
            )
            const confirmedLabel = isResponded
              ? resolveIgaConfirmedLabel(spec, null, localChosen)
              : ''
            const decEl = renderDecisionElement(seg, { isResponded, confirmedLabel })
            activeDecisionKeys.add(seg.key)
            desiredTurnChildren.push(decEl)
          } else {
            const localChosen = localSelectedQuickOpts.get(seg.key) || ''
            if (localChosen) {
              const decEl = renderDecisionElement(seg, {
                isResponded: true,
                confirmedLabel: localChosen,
              })
              activeDecisionKeys.add(seg.key)
              desiredTurnChildren.push(decEl)
            } else if (isLatestTurn) {
              const decEl = renderDecisionElement(seg, {
                isResponded: false,
                confirmedLabel: '',
              })
              activeDecisionKeys.add(seg.key)
              desiredTurnChildren.push(decEl)
            }
          }
        } else if (seg.type === 'rail') {
          const displayRows = preparedRails.get(seg) || []
          const isLiveRail = runningNow && seg === activeTrailingRailSeg
          if (displayRows.length === 0 && !isLiveRail) continue

          activeRailKeys.add(seg.key)
          let railEl = railNodesByKey.get(seg.key)
          // Reuse existing `live-anchor-rail:*` DOM element when promoting to `trace:<id>`
          // within the same turn so `liveAnchor.el` is NEVER reparented (0 animation reset!).
          if (!railEl && isLiveRail && liveAnchor?.el?.parentNode) {
            const anchorParent = liveAnchor.el.parentNode
            for (const [prevKey, prevEl] of railNodesByKey.entries()) {
              if (
                prevEl === anchorParent &&
                prevKey.startsWith('live-anchor-rail:') &&
                prevEl.parentNode === turnEl &&
                !activeRailKeys.has(prevKey)
              ) {
                railNodesByKey.delete(prevKey)
                compactedRailCache.delete(prevKey)
                railNodesByKey.set(seg.key, prevEl)
                railEl = prevEl
                break
              }
            }
          }
          if (!railEl) {
            railEl = createEl(d, 'div', 'v5-s2d-rail-wrap')
            railNodesByKey.set(seg.key, railEl)
          }

          const shouldCollapse = !isLiveRail && (turn.hasAnswer || !isLatestTurn)

          if (shouldCollapse) {
            const compact = formatSettledTurnCompactSummary(displayRows, seg.stats)
            for (const fRow of compact.failedRows) {
              activeProcessIds.add(fRow.eventId)
            }
            const compactChildren = buildSettledCompactChildren(
              seg.key,
              compact,
              rowOpts,
              markBeforeDomMutation,
            )
            const wasExpanded = railEl.dataset.railState === 'expanded'
            const fromH = wasExpanded
              ? preSettleHeightByRailEl.get(railEl) ||
                measureRailHeight(
                  railEl,
                  Math.max(44, Math.max(2, railEl.childNodes.length) * 22),
                )
              : 0

            if (railEl.dataset.railState !== 'settled-compact') {
              railEl.dataset.railState = 'settled-compact'
              railEl.classList.remove('is-expanded')
              railEl.classList.add('is-settled-compact')
            }

            if (wasExpanded) {
              const prevTimer = collapseTimersByRailKey.get(seg.key)
              if (prevTimer) clearTimeout(prevTimer)
              reconcileTracked(railEl, compactChildren)
              if (railEl.style) {
                railEl.style.height = ''
                railEl.style.maxHeight = ''
              }
              const compactH = measureRailHeight(
                railEl,
                compact.failedRows.length > 0 ? 54 : 18,
              )
              const prefersReducedMotion =
                typeof globalThis.matchMedia === 'function' &&
                Boolean(globalThis.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
              railEl.classList.add('is-collapsing')
              if (railEl.style && !prefersReducedMotion && fromH > compactH) {
                railEl.style.overflow = 'hidden'
                railEl.style.transition = 'none'
                railEl.style.height = `${fromH}px`
                // Force synchronous layout so Chromium commits `fromH` as the transition start height!
                void railEl.offsetHeight
                railEl.style.transition =
                  'height 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease'
                railEl.style.height = `${compactH}px`
              }
              const tid = setTimeout(() => {
                collapseTimersByRailKey.delete(seg.key)
                railEl.classList.remove('is-collapsing')
                if (railEl.style) {
                  railEl.style.height = ''
                  railEl.style.maxHeight = ''
                  railEl.style.transition = ''
                  railEl.style.overflow = ''
                }
              }, 290)
              collapseTimersByRailKey.set(seg.key, tid)
            } else {
              reconcileTracked(railEl, compactChildren)
            }
          } else {
            const prevTimer = collapseTimersByRailKey.get(seg.key)
            if (prevTimer) {
              clearTimeout(prevTimer)
              collapseTimersByRailKey.delete(seg.key)
            }
            settledCompactByRailKey.delete(seg.key)
            if (railEl.dataset.railState !== 'expanded') {
              railEl.dataset.railState = 'expanded'
              railEl.classList.remove('is-settled-compact', 'is-collapsing')
              railEl.classList.add('is-expanded')
              if (railEl.style) {
                railEl.style.height = ''
                railEl.style.maxHeight = ''
                railEl.style.transition = ''
                railEl.style.overflow = ''
              }
            }

            const desiredRowEls = []
            for (const cRow of displayRows) {
              activeProcessIds.add(cRow.eventId)
              const rowEl = ensureProcessRowElement(cRow, rowOpts, markBeforeDomMutation)
              if (rowEl) desiredRowEls.push(rowEl)
            }

            if (isLiveRail) {
              const explicitStartMs = parseTimestampMs(turnStartedAt)
              const stepStartMs = parseTimestampMs(foldedActiveStep?.startedAt)
              const anchorStartMs =
                explicitStartMs ??
                liveAnchor?.startedAtMs ??
                stepStartMs ??
                nowMs
              const resolvedStats = normalizeTurnTraceStats(activeStats || trailingTraceStats)
              if (!liveAnchor) markBeforeDomMutation()
              const anchorEl = updateLiveAnchorInPlace({
                startedAtMs: anchorStartMs,
                activeStep: foldedActiveStep,
                activeStats: resolvedStats,
                activeHeadline,
                nowMs,
              })
              desiredRowEls.push(anchorEl)
            }

            reconcileTracked(railEl, desiredRowEls)
          }

          desiredTurnChildren.push(railEl)
          lastRailEl = railEl
        }
      }

      reconcileTracked(turnEl, desiredTurnChildren)
      desiredTurnEls.push(turnEl)
    }

    // Prune stale nodes
    for (const [id, node] of Array.from(processNodesById.entries())) {
      if (!activeProcessIds.has(id)) {
        if (node.parentNode) node.parentNode.removeChild(node)
        processNodesById.delete(id)
        processRowSigById.delete(id)
      }
    }
    for (const key of Array.from(railNodesByKey.keys())) {
      if (!activeRailKeys.has(key)) {
        const tid = collapseTimersByRailKey.get(key)
        if (tid) {
          clearTimeout(tid)
          collapseTimersByRailKey.delete(key)
        }
        railNodesByKey.delete(key)
        settledCompactByRailKey.delete(key)
        compactedRailCache.delete(key)
      }
    }
    for (const key of Array.from(turnNodesByKey.keys())) {
      if (!activeTurnKeys.has(key)) turnNodesByKey.delete(key)
    }
    for (const key of Array.from(decisionNodesByKey.keys())) {
      if (!activeDecisionKeys.has(key)) decisionNodesByKey.delete(key)
    }

    reconcileTracked(streamEl, desiredTurnEls)
    activeRailEl = lastRailEl

    hasSyncedOnce = true
    lastEventsRef = evList
    lastEventsCount = evList.length
    lastEventsTailRef = evList.length > 0 ? evList[evList.length - 1] : null
    lastSyncRunning = runningNow
    lastSyncTurnStartedAt = nextTurnStartedAt
    lastSyncActiveHeadline = nextActiveHeadline
    lastSyncActiveStatsSig = nextActiveStatsSig
    lastSyncFailedSig = nextFailedSig
    lastSyncTracesSig = nextTracesSig
    lastSyncProcessRowsSig = nextProcessRowsSig
    lastSyncMutationVersion = localMutationVersion

    ensureLiveTimer()
    if ((hasNewOpenCard || (wasNearBottomCached && domMutated)) && Number.isFinite(mountEl.scrollHeight)) {
      mountEl.scrollTop = mountEl.scrollHeight
    }
  }

  function destroy() {
    stopLiveTimer()
    clearCollapseTimers()
    removeLiveAnchor()
    invalidateSyncCache()
    processNodesById.clear()
    processRowSigById.clear()
    settledCompactByRailKey.clear()
    compactedRailCache.clear()
    decodedProcessCache = new WeakMap()
    decodedTurnTraceCache = new WeakMap()
    userNodesByKey.clear()
    agentNodesByKey.clear()
    agentBodyByKey.clear()
    agentQuickOptsByKey.clear()
    agentComparisonByKey.clear()
    cardSpecCacheByKey.clear()
    railNodesByKey.clear()
    turnNodesByKey.clear()
    decisionNodesByKey.clear()
    qaStateByCardId.clear()
    igaStateByKey.clear()
    seenOpenCardIds.clear()
    localRespondedCards.clear()
    localSelectedQuickOpts.clear()
    pendingCardSubmissions.clear()
    postReplyAnchoredTraceIds.clear()
    mountEl.replaceChildren()
  }

  renderColdState()

  return {
    el: streamEl,
    sync,
    upsertProcessRow,
    reset,
    getLiveAnchorElement: () => liveAnchor?.el || null,
    getProcessRowElement: (eventId) =>
      processNodesById.get(eventId) ||
      (liveAnchor && liveAnchor.carriedEventId === eventId ? liveAnchor.el : null),
    getProcessRowCount: () => processNodesById.size + (liveAnchor ? 1 : 0),
    destroy,
  }
}
