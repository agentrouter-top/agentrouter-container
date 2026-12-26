// Antigravity-style `问题 1 / N` Solid-Porcelain Interactive Q&A Stepper for `clarification_form`.
// Zero `backdrop-filter`, zero raw HTML sinks, strictly Zod-valid `CardResponseInputSchema` payloads.

import { sanitizeActivityText } from '../../kit/elements/cli-activity-stream.js'
import { createEl, getDocument } from './dom-svg.js'

const CIRCLED_NUMS = Object.freeze(['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'])
const GENERIC_SUGGESTION_TITLE = '下一步建议'
const DEFAULT_QA_TITLE = 'Agent 需要确认以下问题'

function localizeQaSubmitLabel(raw) {
  const s = String(raw || '').trim()
  if (!s || s === 'Submit' || s === '提交信息' || s === '确认提交') return '提交回答'
  return s
}

function normalizeQaOption(raw, idx, sanitize) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    const label = sanitize(String(raw)).trim()
    if (!label) return null
    return {
      value: raw,
      label,
      description: '',
    }
  }
  if (typeof raw !== 'object') return null
  const rawVal = raw.value !== undefined ? raw.value : raw.id !== undefined ? raw.id : raw.label || raw.title || raw.text
  const label = sanitize(
    raw.label || raw.title || raw.text || raw.name || (rawVal !== undefined ? String(rawVal) : ''),
  ).trim()
  if (!label) return null
  const description = sanitize(raw.description || raw.hint || raw.tag || raw.subtitle || '').trim()
  return {
    value: rawVal !== undefined && rawVal !== '' ? rawVal : label,
    label,
    description,
  }
}

function normalizeQaQuestion(raw, idx, sanitize) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const label = sanitize(raw).trim()
    if (!label) return null
    return {
      id: `q_${idx + 1}`,
      label,
      type: 'text',
      required: false,
      placeholder: '',
      helpText: '',
      defaultValue: undefined,
      options: [],
    }
  }
  if (typeof raw !== 'object') return null

  const id = String(raw.id || raw.key || `q_${idx + 1}`).trim() || `q_${idx + 1}`
  const label = sanitize(raw.label || raw.question || raw.title || raw.prompt || '').trim() || `问题 ${idx + 1}`
  const rawOptions = Array.isArray(raw.options) ? raw.options : Array.isArray(raw.choices) ? raw.choices : []
  let options = rawOptions.map((o, i) => normalizeQaOption(o, i, sanitize)).filter(Boolean)

  let rawType = String(raw.type || '').trim().toLowerCase()
  if (raw.multiple === true || raw.multiSelect === true || rawType === 'multi' || rawType === 'checkbox') {
    rawType = 'multiselect'
  } else if (rawType === 'single' || rawType === 'radio' || rawType === 'choice') {
    rawType = 'select'
  }
  if (!rawType) {
    rawType = options.length > 0 ? 'select' : 'text'
  }
  if (rawType === 'boolean' && options.length === 0) {
    options = [
      { value: true, label: '是', description: '' },
      { value: false, label: '否', description: '' },
    ]
  }

  return {
    id,
    label,
    type: rawType,
    required: Boolean(raw.required),
    placeholder: sanitize(raw.placeholder || '').trim(),
    helpText: sanitize(raw.helpText || raw.hint || raw.description || '').trim(),
    defaultValue: raw.defaultValue,
    options,
  }
}

/**
 * Detect whether a card event represents a structured interactive Q&A stepper
 * (`clarification_form`, `clarification`, or a card carrying `fields`/`questions`).
 */
export function extractQaStepperSpec(evt, sanitize = sanitizeActivityText, fallbackIdx = 0) {
  const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : evt
  if (!payload || payload.kind !== 'card') return null
  const card = payload.card && typeof payload.card === 'object' ? payload.card : null
  if (!card) return null

  const cardType = String(card.type || '').trim()
  const hasFields = Array.isArray(card.fields) && card.fields.length > 0
  const hasQuestions = Array.isArray(card.questions) && card.questions.length > 0
  const isClarification =
    cardType === 'clarification_form' || cardType === 'clarification'

  if (!isClarification && !hasFields && !hasQuestions) return null

  const rawList = hasFields ? card.fields : hasQuestions ? card.questions : []
  const questions = rawList.map((q, idx) => normalizeQaQuestion(q, idx, sanitize)).filter(Boolean)
  if (questions.length === 0) {
    if (!isClarification) return null
    questions.push({
      id: 'response',
      label: sanitize(card.description || card.title || '请补充确认信息').trim() || '请补充确认信息',
      type: 'text',
      required: false,
      placeholder: '请输入回复或补充说明…',
      helpText: '',
      defaultValue: undefined,
      options: [],
    })
  }

  const cardId = String(payload.cardId || evt?.id || `card_${evt?.seq ?? fallbackIdx}`)
  const rawTitle = sanitize(card.title || '').trim()
  const title = !rawTitle || rawTitle === GENERIC_SUGGESTION_TITLE ? DEFAULT_QA_TITLE : rawTitle
  const rawDesc = sanitize(card.description || card.summary || '').trim()
  const desc = rawDesc && rawDesc !== title && rawDesc !== rawTitle ? rawDesc : ''

  return {
    source: 'card',
    kind: 'qa_stepper',
    cardId,
    cardType: cardType || 'clarification_form',
    status: String(payload.status || 'open'),
    title,
    desc,
    submitLabel: localizeQaSubmitLabel(card.submitLabel),
    questions,
    items: [],
  }
}

export function createInitialQaState(spec) {
  const answers = new Map()
  for (const q of spec.questions || []) {
    const selectedValues = []
    let customText = ''
    if (q.defaultValue !== undefined && q.defaultValue !== null) {
      if (q.type === 'multiselect' && Array.isArray(q.defaultValue)) {
        selectedValues.push(...q.defaultValue)
      } else if ((q.type === 'select' || q.type === 'boolean') && q.options.length > 0) {
        if (q.options.some((o) => o.value === q.defaultValue)) {
          selectedValues.push(q.defaultValue)
        } else {
          customText = String(q.defaultValue)
        }
      } else {
        customText = String(q.defaultValue)
      }
    }
    answers.set(q.id, { selectedValues, customText })
  }
  return {
    currentIdx: 0,
    answers,
    submitting: false,
    errorText: '',
  }
}

function getAnswerSlot(stepState, q) {
  let slot = stepState.answers.get(q.id)
  if (!slot) {
    slot = { selectedValues: [], customText: '' }
    stepState.answers.set(q.id, slot)
  }
  return slot
}

export function isQuestionAnswered(q, stepState) {
  const slot = stepState.answers.get(q.id)
  if (!slot) return false
  if (slot.selectedValues.length > 0) return true
  if (String(slot.customText || '').trim().length > 0) return true
  return false
}

function resolveOptionLabel(q, val) {
  const found = (q.options || []).find((o) => o.value === val)
  return found ? found.label : String(val)
}

/**
 * Build a 100% Zod-valid `CardResponseInputSchema` payload (`{ action: 'submit', values, comment }`)
 * plus a crisp confirmed label for the collapsed 1-line confirmation strip.
 */
export function buildQaStepperSubmission(spec, stepState) {
  const values = {}
  const commentParts = []
  const questions = spec.questions || []
  const singleQuestion = questions.length === 1

  for (const q of questions) {
    const slot = getAnswerSlot(stepState, q)
    const custom = String(slot.customText || '').trim()
    const selected = Array.isArray(slot.selectedValues) ? slot.selectedValues : []

    let readable = ''
    if (q.type === 'multiselect') {
      const merged = [...selected]
      if (custom) merged.push(custom)
      values[q.id] = merged
      const labels = selected.map((v) => resolveOptionLabel(q, v))
      if (custom) labels.push(custom)
      readable = labels.join('、')
    } else if (q.type === 'boolean') {
      if (selected.length > 0) {
        values[q.id] = Boolean(selected[0])
        readable = resolveOptionLabel(q, selected[0])
        if (custom) readable = `${readable}（补充：${custom}）`
      } else if (custom) {
        values[q.id] = custom
        readable = custom
      } else {
        values[q.id] = false
      }
    } else if (q.type === 'select' || q.options.length > 0) {
      if (selected.length > 0) {
        values[q.id] = selected[0]
        readable = resolveOptionLabel(q, selected[0])
        if (custom) readable = `${readable}（补充：${custom}）`
      } else if (custom) {
        values[q.id] = custom
        readable = custom
      } else {
        values[q.id] = ''
      }
    } else if (q.type === 'number') {
      if (custom === '') {
        values[q.id] = null
      } else {
        const parsed = Number(custom)
        values[q.id] = Number.isFinite(parsed) ? parsed : custom
        readable = custom
      }
    } else {
      values[q.id] = custom
      readable = custom
    }

    if (readable) {
      commentParts.push(singleQuestion ? readable : `${q.label}：${readable}`)
    }
  }

  let comment = commentParts.join('；').trim()
  if (comment.length > 3800) {
    comment = `${comment.slice(0, 3799)}…`
  }

  const payload = {
    action: 'submit',
    values,
    ...(comment ? { comment } : {}),
  }
  const confirmedLabel = comment || spec.title || '已提交回答'
  return { payload, confirmedLabel }
}

export function resolveQaConfirmedLabel(spec, responsePayload, localChosenLabel) {
  if (localChosenLabel) return localChosenLabel
  if (responsePayload && typeof responsePayload === 'object') {
    if (typeof responsePayload.comment === 'string' && responsePayload.comment.trim()) {
      return responsePayload.comment.trim()
    }
    if (responsePayload.values && typeof responsePayload.values === 'object') {
      const parts = []
      for (const q of spec.questions || []) {
        const val = responsePayload.values[q.id]
        if (val === undefined || val === null || val === '') continue
        if (Array.isArray(val)) {
          if (val.length === 0) continue
          parts.push(val.map((v) => resolveOptionLabel(q, v)).join('、'))
        } else {
          parts.push(resolveOptionLabel(q, val))
        }
      }
      if (parts.length > 0) return parts.join('；')
    }
  }
  return spec.title || '已提交回答'
}

/**
 * Render or update an Antigravity-style `问题 1 / N` interactive Q&A stepper card.
 */
export function renderQaStepperElement({
  doc,
  existingEl,
  spec,
  stepState,
  isResponded,
  confirmedLabel,
  onSubmitPayload,
  onRerender,
}) {
  const d = getDocument(doc)
  const wrap = existingEl || createEl(d, 'div', '')
  const total = spec.questions.length

  if (isResponded) {
    const doneSig = `qa:confirmed:${confirmedLabel || ''}`
    if (wrap.dataset.decisionSig === doneSig) return wrap
    wrap.dataset.decisionSig = doneSig
    wrap.dataset.decisionState = 'confirmed'
    wrap.dataset.cardId = spec.cardId
    wrap.className = 'v5-decision-confirmed'
    const mark = createEl(d, 'span', 'v5-dec-ok-mark', '✓')
    mark.setAttribute('aria-hidden', 'true')
    const txt = createEl(d, 'span', 'v5-dec-ok-txt', `已确认：${confirmedLabel}`)
    wrap.replaceChildren(mark, txt)
    return wrap
  }

  const safeIdx = Math.max(0, Math.min(total - 1, stepState.currentIdx || 0))
  stepState.currentIdx = safeIdx
  const q = spec.questions[safeIdx]
  const slot = getAnswerSlot(stepState, q)
  const isMulti = q.type === 'multiselect'
  const hasOptions = q.options.length > 0
  const isLast = safeIdx === total - 1

  const renderSig = `qa:open:${spec.cardId}:${safeIdx}:${total}:${stepState.submitting ? '1' : '0'}:${stepState.errorText || ''}:${JSON.stringify(slot.selectedValues)}:${slot.customText}`
  if (wrap.dataset.decisionSig === renderSig) {
    return wrap
  }

  wrap.className = `v5-qa-stepper${stepState.submitting ? ' is-submitting' : ''}`
  wrap.dataset.decisionSig = renderSig
  wrap.dataset.decisionState = 'open'
  wrap.dataset.cardId = spec.cardId
  wrap.dataset.qaStep = String(safeIdx + 1)
  wrap.dataset.qaTotal = String(total)

  const submitNow = () => {
    if (stepState.submitting) return
    for (let i = 0; i < total; i += 1) {
      const reqQ = spec.questions[i]
      if (reqQ.required && !isQuestionAnswered(reqQ, stepState)) {
        stepState.currentIdx = i
        stepState.errorText = '请先完成本题后再提交'
        onRerender?.()
        return
      }
    }
    stepState.errorText = ''
    stepState.submitting = true
    onRerender?.()
    const { payload, confirmedLabel: nextConfirmed } = buildQaStepperSubmission(spec, stepState)
    Promise.resolve(onSubmitPayload?.(spec.cardId, payload, nextConfirmed))
      .then(() => {
        stepState.submitting = false
      })
      .catch((err) => {
        stepState.submitting = false
        stepState.errorText = err?.message || '提交失败，请重试'
        onRerender?.()
      })
  }

  // 1. Header eyebrow: `问题 1 / N` mono badge + calm card title (NEVER `下一步建议`)
  const head = createEl(d, 'div', 'v5-qa-head')
  const badge = createEl(d, 'span', 'v5-qa-badge', `问题 ${safeIdx + 1} / ${total}`)
  const titleEl = createEl(d, 'span', 'v5-qa-card-title', spec.title)
  head.append(badge, titleEl)

  const kids = [head]
  if (spec.desc && safeIdx === 0) {
    kids.push(createEl(d, 'div', 'v5-qa-card-desc', spec.desc))
  }

  // 2. Question prompt + mode label
  const qRow = createEl(d, 'div', 'v5-qa-question')
  const qText = createEl(
    d,
    'div',
    'v5-qa-q-text',
    `${q.label}${q.required ? ' *' : ''}`,
  )
  const modeLabel = hasOptions ? (isMulti ? '多选' : '单选') : '填写'
  const qMode = createEl(d, 'span', 'v5-qa-q-mode', modeLabel)
  qRow.append(qText, qMode)
  kids.push(qRow)

  if (q.helpText) {
    kids.push(createEl(d, 'div', 'v5-qa-hint', q.helpText))
  }

  // 3. Option rows (single-select & multi-select)
  if (hasOptions) {
    const optList = createEl(d, 'div', 'v5-qa-options')
    q.options.forEach((opt, optIdx) => {
      const isSelected = slot.selectedValues.includes(opt.value)
      const btn = createEl(
        d,
        'button',
        `v5-qa-opt${isSelected ? ' is-selected' : ''}${isMulti ? ' is-multi' : ''}`,
      )
      btn.type = 'button'
      btn.disabled = stepState.submitting
      btn.dataset.qaOptionValue = String(opt.value)
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false')

      const main = createEl(d, 'span', 'v5-qa-opt-main')
      const num = createEl(d, 'span', 'v5-qa-opt-num', CIRCLED_NUMS[optIdx] || `${optIdx + 1}.`)
      num.setAttribute('aria-hidden', 'true')
      const copy = createEl(d, 'span', 'v5-qa-opt-copy')
      copy.appendChild(createEl(d, 'span', 'v5-qa-opt-label', opt.label))
      if (opt.description) {
        copy.appendChild(createEl(d, 'span', 'v5-qa-opt-desc', opt.description))
      }
      main.append(num, copy)

      const indicator = createEl(
        d,
        'span',
        `v5-qa-opt-check${isMulti ? ' is-box' : ''}`,
        isSelected ? '✓' : '',
      )
      indicator.setAttribute('aria-hidden', 'true')

      btn.append(main, indicator)
      btn.addEventListener('click', () => {
        if (stepState.submitting) return
        stepState.errorText = ''
        if (isMulti) {
          const existingIdx = slot.selectedValues.indexOf(opt.value)
          if (existingIdx >= 0) {
            slot.selectedValues.splice(existingIdx, 1)
          } else {
            slot.selectedValues.push(opt.value)
          }
          onRerender?.()
          return
        }

        slot.selectedValues = [opt.value]
        // On a 1-question single-select card, clicking an option cleanly submits immediately!
        if (total === 1) {
          submitNow()
          return
        }
        onRerender?.()
      })
      optList.appendChild(btn)
    })
    kids.push(optList)
  }

  // 4. Clean inline input: always available (`其他 / 补充说明` for option questions, or main input for text/number/date/textarea)
  const otherWrap = createEl(d, 'div', 'v5-qa-other')
  const useTextarea = !hasOptions && q.type === 'textarea'
  const inputEl = createEl(d, useTextarea ? 'textarea' : 'input', 'v5-qa-other-input')
  if (useTextarea) {
    inputEl.rows = 2
  } else {
    inputEl.type =
      !hasOptions && q.type === 'number'
        ? 'number'
        : !hasOptions && q.type === 'date'
          ? 'date'
          : 'text'
  }
  inputEl.value = slot.customText || ''
  inputEl.disabled = stepState.submitting
  inputEl.placeholder = hasOptions
    ? q.placeholder || '其他 / 补充说明（可选）…'
    : q.placeholder || '请输入你的回答…'
  inputEl.dataset.qaCustomInput = 'true'
  inputEl.dataset.qaFieldId = q.id
  inputEl.addEventListener('input', () => {
    slot.customText = String(inputEl.value || '')
    stepState.errorText = ''
    wrap.dataset.decisionSig = `qa:open:${spec.cardId}:${safeIdx}:${total}:${stepState.submitting ? '1' : '0'}:${stepState.errorText || ''}:${JSON.stringify(slot.selectedValues)}:${slot.customText}`
  })
  if (!useTextarea) {
    inputEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      slot.customText = String(inputEl.value || '')
      if (!isLast) {
        stepState.currentIdx = Math.min(total - 1, safeIdx + 1)
        stepState.errorText = ''
        onRerender?.()
      } else {
        submitNow()
      }
    })
  }
  otherWrap.appendChild(inputEl)
  kids.push(otherWrap)

  // 5. Validation error (inline, zero blocking modal)
  if (stepState.errorText) {
    kids.push(createEl(d, 'div', 'v5-qa-error', stepState.errorText))
  }

  // 6. Stepper footer controls: `[← 上一题]` · step dots · `[下一题 →]` / `[提交回答]`
  const footer = createEl(d, 'div', 'v5-qa-footer')

  const footLeft = createEl(d, 'div', 'v5-qa-foot-left')
  if (safeIdx > 0) {
    const prevBtn = createEl(d, 'button', 'v5-qa-btn-prev', '← 上一题')
    prevBtn.type = 'button'
    prevBtn.disabled = stepState.submitting
    prevBtn.dataset.qaAction = 'prev'
    prevBtn.addEventListener('click', () => {
      if (stepState.submitting) return
      stepState.currentIdx = Math.max(0, safeIdx - 1)
      stepState.errorText = ''
      onRerender?.()
    })
    footLeft.appendChild(prevBtn)
  }

  const dotsWrap = createEl(d, 'div', 'v5-qa-dots')
  if (total > 1) {
    for (let i = 0; i < total; i += 1) {
      const dotBtn = createEl(
        d,
        'button',
        `v5-qa-dot${i === safeIdx ? ' is-active' : ''}${isQuestionAnswered(spec.questions[i], stepState) ? ' is-answered' : ''}`,
      )
      dotBtn.type = 'button'
      dotBtn.disabled = stepState.submitting
      dotBtn.dataset.qaDotIdx = String(i)
      dotBtn.setAttribute('aria-label', `第 ${i + 1} 题`)
      dotBtn.addEventListener('click', () => {
        if (stepState.submitting) return
        stepState.currentIdx = i
        stepState.errorText = ''
        onRerender?.()
      })
      dotsWrap.appendChild(dotBtn)
    }
  }

  const footRight = createEl(d, 'div', 'v5-qa-foot-right')
  if (!isLast) {
    const nextBtn = createEl(d, 'button', 'v5-qa-btn-next', '下一题 →')
    nextBtn.type = 'button'
    nextBtn.disabled = stepState.submitting
    nextBtn.dataset.qaAction = 'next'
    nextBtn.addEventListener('click', () => {
      if (stepState.submitting) return
      if (q.required && !isQuestionAnswered(q, stepState)) {
        stepState.errorText = '请先完成本题后再继续'
        onRerender?.()
        return
      }
      stepState.currentIdx = Math.min(total - 1, safeIdx + 1)
      stepState.errorText = ''
      onRerender?.()
    })
    footRight.appendChild(nextBtn)
  } else {
    const submitBtn = createEl(
      d,
      'button',
      'v5-qa-btn-submit',
      stepState.submitting ? '提交中…' : spec.submitLabel,
    )
    submitBtn.type = 'button'
    submitBtn.disabled = stepState.submitting
    submitBtn.dataset.qaAction = 'submit'
    submitBtn.addEventListener('click', () => {
      submitNow()
    })
    footRight.appendChild(submitBtn)
  }

  footer.append(footLeft, dotsWrap, footRight)
  kids.push(footer)

  wrap.replaceChildren(...kids)
  return wrap
}
