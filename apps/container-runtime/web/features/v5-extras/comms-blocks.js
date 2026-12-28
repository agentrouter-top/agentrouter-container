// XuZhang V5 Universal Platform Comms 8-Block Kit (`web/features/v5-extras/comms-blocks.js`).
// 8 Reusable Comms Block Primitives (+ protocol markdown) with `pending | settled | archived` states:
//   01. status_timeline    (v2.1 additive)
//   02. rating_scale       (live)
//   03. decision_picker    (live choice_group & design_comparison)
//   04. kv_spec_table      (live metadata_pills)
//   05. media_evidence     (v2.1 additive, SafeRichImageUrl validated)
//   06. action_gate        (live acceptance_check)
//   07. quote_citation     (v2.1 additive)
//   08. iteration_dispatch (v2.1 additive, Owner isExplicitOperator)
// STRICT CRAFT & SECURITY: Pure DOM builders only; solid porcelain surface, zero raw HTML sinks.

import { h, renderSafeMarkdownInto, resolveDoc } from './dom-utils.js'
import { mountCommsDesignComparison } from '../v5-stream/iga-comparison-card.js'

export const COMMS_BLOCK_PRIMITIVES = Object.freeze([
  'status_timeline', 'rating_scale', 'decision_picker', 'kv_spec_table',
  'media_evidence', 'action_gate', 'quote_citation', 'iteration_dispatch',
  'release_ref',
])

export const RATING_LABELS_ZH = Object.freeze({
  1: '需改进', 2: '偏弱', 3: '尚可', 4: '满意', 5: '非常流畅',
})

export const DISPATCH_STAGES_ZH = Object.freeze([
  { id: 'queued', label: '01 入队' },
  { id: 'swarm_working', label: '02 Swarm' },
  { id: 'pr_open', label: '03 PR' },
  { id: 'deployed_dev', label: '04 Dev' },
  { id: 'verified', label: '05 验收' },
])

export function isSafeRichImageUrl(rawUrl) {
  const u = String(rawUrl ?? '').trim()
  return Boolean(u && u.length <= 1000 && (u.startsWith('https://') || u.startsWith('/api/')))
}

export function isSafeJumpHref(rawHref) {
  const u = String(rawHref ?? '').trim()
  return Boolean(u && u.length <= 500 && (u.startsWith('#') || u.startsWith('/') || u.startsWith('https://')))
}

export function resolveBlockPrimitive(block) {
  if (!block || typeof block !== 'object') return null
  switch (block.type) {
    case 'status_timeline':
    case 'rating_scale':
    case 'media_evidence':
    case 'quote_citation':
    case 'iteration_dispatch':
    case 'release_ref':
    case 'markdown':
      return block.type
    case 'choice_group':
    case 'design_comparison':
    case 'decision_picker':
      return 'decision_picker'
    case 'metadata_pills':
    case 'kv_spec_table':
      return 'kv_spec_table'
    case 'acceptance_check':
    case 'action_gate':
      return 'action_gate'
    default:
      return null
  }
}

export function deriveBlockRenderState(block, threadStatus = 'open', forceState = null) {
  if (forceState === 'pending' || forceState === 'settled' || forceState === 'archived') return forceState
  if (threadStatus === 'archived') return 'archived'
  if (!block || typeof block !== 'object') return 'pending'
  if (block.settled === true) return 'settled'

  const prim = resolveBlockPrimitive(block)
  if (prim === 'rating_scale') {
    return Number.isInteger(block.value) && block.value >= 1 && block.value <= 5 ? 'settled' : 'pending'
  }
  if (prim === 'decision_picker') {
    if (block.type === 'design_comparison') return block.selectedOptionId && threadStatus === 'resolved' ? 'settled' : 'pending'
    const sel = Array.isArray(block.selectedIds) ? block.selectedIds : []
    return sel.length > 0 && threadStatus === 'resolved' ? 'settled' : 'pending'
  }
  if (prim === 'action_gate') return block.verdict && block.verdict !== 'pending' ? 'settled' : 'pending'
  if (prim === 'iteration_dispatch') return block.stage === 'verified' ? 'settled' : 'pending'
  if (prim === 'status_timeline') {
    const steps = Array.isArray(block.steps) ? block.steps : []
    return steps.length > 0 && steps.every((s) => s?.state === 'done') ? 'settled' : 'pending'
  }
  if (prim === 'release_ref') return 'settled'
  return threadStatus === 'resolved' ? 'settled' : 'pending'
}

function makeBlockShell(primitive, wireType, renderState, blockId, extraCls, d) {
  const stCls = renderState === 'archived' ? ' is-archived' : renderState === 'settled' ? ' is-settled' : ''
  return h('div', {
    class: `v5x-ck-block${extraCls ? ` ${extraCls}` : ''}${stCls}`,
    dataset: { blockType: primitive, wireType: wireType || primitive, blockState: renderState, ...(blockId ? { blockId } : {}) },
  }, [], d)
}

function makeBlockHead(kicker, tagText, tagTone, d, kickerStyle = null) {
  return h('div', { class: 'v5x-ck-head' }, [
    h('span', { class: 'v5x-ck-kicker', text: kicker, ...(kickerStyle ? { style: kickerStyle } : {}) }, [], d),
    h('span', { class: `v5x-ck-state-tag${tagTone ? ` is-${tagTone}` : ''}`, text: tagText }, [], d),
  ], d)
}

// ---- 01. status_timeline --------------------------------------------------------------------------------

function renderStatusTimeline(block, renderState, d) {
  const steps = Array.isArray(block.steps) ? block.steps : []
  const done = steps.filter((s) => s?.state === 'done').length
  const allDone = steps.length > 0 && done === steps.length
  const isArchived = renderState === 'archived'
  const root = makeBlockShell('status_timeline', block.type, renderState, block.id, '', d)
  root.appendChild(makeBlockHead(
    `STATUS_TIMELINE · ${block.title || '流转进度'}`,
    isArchived ? '已归档' : allDone ? '全部完成' : `${done}/${steps.length} 阶段`,
    isArchived ? '' : allDone ? 'pine' : 'indigo',
    d,
  ))
  root.appendChild(h('div', { class: 'v5x-ck-st-strip' }, steps.map((st) => {
    const s = st?.state === 'done' || st?.state === 'active' ? st.state : 'pending'
    return h('div', { class: `v5x-ck-st-step is-${s}`, dataset: { stepId: st?.id || '' } }, [
      h('div', { class: 'v5x-ck-st-track' }, [
        h('span', { class: 'v5x-ck-st-node', text: s === 'done' ? '✓' : s === 'active' ? '●' : '' }, [], d),
        h('span', { class: 'v5x-ck-st-line', 'aria-hidden': 'true' }, [], d),
      ], d),
      h('span', { class: 'v5x-ck-st-lbl', text: st?.label || '' }, [], d),
      h('span', { class: 'v5x-ck-st-sub', text: st?.detail || '—' }, [], d),
    ], d)
  }), d))
  return root
}

// ---- 02. rating_scale -----------------------------------------------------------------------------------

function renderRatingScale(block, renderState, onAction, d) {
  const labels = { ...RATING_LABELS_ZH, ...(block.labels || {}) }
  const val = Number.isInteger(block.value) ? block.value : null
  const isArchived = renderState === 'archived'
  const root = makeBlockShell('rating_scale', block.type, renderState, block.id, '', d)

  if ((renderState === 'settled' || isArchived) && val) {
    root.appendChild(makeBlockHead('RATING_SCALE · 体验评分回执', isArchived ? '只读归档' : '已提交回执', isArchived ? '' : 'pine', d))
    const labelStr = labels[String(val)] ? `（${labels[String(val)]}）` : ''
    root.appendChild(h('div', { class: 'v5x-ck-rate-settled-row' }, [
      h('div', { class: 'v5x-ck-rate-copy' }, [
        h('span', { class: 'v5x-ck-title', text: block.prompt || '体验评分' }, [], d),
        h('span', { class: 'v5x-ck-rate-summary' }, ['已评分：', h('strong', { class: 'v5x-mono', text: `${val} / 5 分` }, [], d), labelStr], d),
      ], d),
      h('div', { class: 'v5x-ck-rate-dots', 'aria-label': `${val} / 5` },
        [1, 2, 3, 4, 5].map((n) => h('span', { class: `v5x-ck-rate-pip${n <= val ? ' is-on' : ''}` }, [], d)), d),
    ], d))
    if (!isArchived) {
      root.appendChild(h('div', { class: 'v5x-ck-receipt' }, [h('span', { text: '✓ 评分已写入联络单 · 如需补充说明可直接在下方反馈栏输入' }, [], d)], d))
    }
    return root
  }

  root.appendChild(makeBlockHead('RATING_SCALE · 1–5 评分', isArchived ? '已归档' : '待互动', isArchived ? '' : 'indigo', d))
  root.appendChild(h('div', { class: 'v5x-ck-title', text: block.prompt || '请为本次体验打分' }, [], d))
  root.appendChild(h('div', { class: 'v5x-ck-rate-grid' }, [1, 2, 3, 4, 5].map((n) => h('button', {
    type: 'button',
    class: `v5x-ck-rate-btn${val === n ? ' is-picked' : ''}`,
    disabled: isArchived,
    dataset: { rateValue: String(n) },
    on: { click: () => !isArchived && onAction?.({ action: 'rate', primitive: 'rating_scale', block, value: n }) },
  }, [h('strong', { text: String(n) }, [], d), h('span', { text: labels[String(n)] || `${n}分` }, [], d)], d)), d))
  return root
}

// ---- 03. decision_picker (choice_group + design_comparison) ---------------------------------------------

function renderDecisionPicker(block, renderState, onAction, d) {
  const isDesignComp = block.type === 'design_comparison'
  const isMulti = !isDesignComp && block.mode === 'multi'
  const options = Array.isArray(block.options) ? block.options : []
  const initialSel = isDesignComp ? (block.selectedOptionId ? [block.selectedOptionId] : []) : (Array.isArray(block.selectedIds) ? [...block.selectedIds] : [])
  const selected = new Set(initialSel)
  const isArchived = renderState === 'archived'
  const kicker = isDesignComp ? 'DECISION_PICKER · design_comparison' : `DECISION_PICKER · choice_group (${isMulti ? 'multi' : 'single'})`
  const promptText = isDesignComp ? (block.title || '方案对比决策') : (block.prompt || '请确认方案')
  const root = makeBlockShell('decision_picker', block.type, renderState, block.id, '', d)

  const chosen = options.filter((o) => o && selected.has(o.id))
  if ((renderState === 'settled' || isArchived) && chosen.length > 0) {
    root.appendChild(makeBlockHead(kicker, isArchived ? '只读归档' : '已确认决策', isArchived ? '' : 'pine', d))
    root.appendChild(h('div', { class: 'v5x-ck-title', text: promptText }, [], d))
    root.appendChild(h('div', { class: 'v5x-ck-receipt' }, [
      h('span', { text: `✓ 已选定：${chosen.map((o) => o.label).join('；')}` }, [], d),
      h('span', { class: 'v5x-ck-receipt-meta', text: `共 ${chosen.length}/${options.length} 项` }, [], d),
    ], d))
    return root
  }

  if (isDesignComp) {
    const igaHost = mountCommsDesignComparison({ doc: d, block, renderState, isArchived, onAction })
    if (igaHost) {
      const badge = isArchived ? '只读归档' : options.length >= 2 ? `共 ${options.length} 个方向 · 可单选或混搭` : '待确认'
      root.appendChild(makeBlockHead(kicker, badge, isArchived ? '' : 'indigo', d))
      root.appendChild(igaHost)
      return root
    }
  }

  root.appendChild(makeBlockHead(kicker, isArchived ? '只读归档' : isMulti ? '多选 · 待确认' : '单选 · 待确认', isArchived ? '' : 'indigo', d))
  root.appendChild(h('div', { class: 'v5x-ck-title', text: promptText }, [], d))

  const optButtons = []
  const countEl = h('strong', { class: 'v5x-mono', text: String(selected.size) }, [], d)
  const confirmBtn = h('button', {
    type: 'button',
    class: 'v5x-ck-btn is-primary',
    disabled: isArchived || selected.size === 0,
    text: '确认选择',
    on: {
      click: () => {
        if (isArchived || selected.size === 0) return
        const ids = Array.from(selected)
        onAction?.({ action: 'decide', primitive: 'decision_picker', block, selectedIds: ids, selectedOptionId: ids[0] || null })
      },
    },
  }, [], d)

  const syncSel = () => {
    for (const e of optButtons) {
      const on = selected.has(e.id)
      e.btn.classList?.toggle?.('is-picked', on)
      e.ind.textContent = on ? '✓' : ''
    }
    countEl.textContent = String(selected.size)
    confirmBtn.disabled = isArchived || selected.size === 0
  }

  const listEl = h('div', { class: 'v5x-ck-dec-list' }, [], d)
  for (const opt of options) {
    if (!opt) continue
    const picked = selected.has(opt.id)
    const bodyChildren = [h('span', { class: 'v5x-ck-dec-lbl', text: opt.label || '' }, [], d)]
    const descText = opt.description || opt.summary || ''
    if (descText) bodyChildren.push(h('span', { class: 'v5x-ck-dec-desc', text: descText }, [], d))
    if (isDesignComp && Array.isArray(opt.pros) && opt.pros.length > 0) bodyChildren.push(h('span', { class: 'v5x-ck-dec-pros', text: `优点：${opt.pros.join(' · ')}` }, [], d))
    if (isDesignComp && Array.isArray(opt.cons) && opt.cons.length > 0) bodyChildren.push(h('span', { class: 'v5x-ck-dec-cons', text: `权衡：${opt.cons.join(' · ')}` }, [], d))
    if (isDesignComp && opt.imageUrl && isSafeRichImageUrl(opt.imageUrl)) bodyChildren.push(h('img', { class: 'v5x-ck-dec-thumb', src: opt.imageUrl, alt: opt.label || '对比图' }, [], d))
    const ind = h('span', { class: `v5x-ck-dec-ind${isMulti ? ' is-multi' : ''}`, text: picked ? '✓' : '' }, [], d)
    const btn = h('button', {
      type: 'button',
      class: `v5x-ck-dec-opt${picked ? ' is-picked' : ''}`,
      disabled: isArchived,
      dataset: { optionId: opt.id },
      on: {
        click: () => {
          if (isArchived) return
          if (isMulti) { if (selected.has(opt.id)) selected.delete(opt.id); else selected.add(opt.id) }
          else { selected.clear(); selected.add(opt.id) }
          syncSel()
        },
      },
    }, [h('div', { class: 'v5x-ck-dec-body' }, bodyChildren, d), ind], d)
    optButtons.push({ id: opt.id, btn, ind })
    listEl.appendChild(btn)
  }

  root.appendChild(listEl)
  if (!isArchived) {
    root.appendChild(h('div', { class: 'v5x-ck-dec-foot' }, [
      h('span', { class: 'v5x-ck-dec-hint' }, ['已勾选 ', countEl, ' 项 · 确认后生成回执'], d),
      confirmBtn,
    ], d))
  }
  return root
}

// ---- 04. kv_spec_table (metadata_pills) -----------------------------------------------------------------

function renderKvSpecTable(block, renderState, d) {
  const items = Array.isArray(block.items) ? block.items : []
  const root = makeBlockShell('kv_spec_table', block.type, renderState, block.id, '', d)
  root.appendChild(makeBlockHead(`KV_SPEC_TABLE · ${block.title || '结构化上下文'}`, renderState === 'archived' ? '归档快照' : 'metadata_pills', '', d))
  root.appendChild(h('div', { class: 'v5x-ck-kv-grid' }, items.map((it) => {
    const tone = it?.tone === 'info' || it?.tone === 'success' || it?.tone === 'warn' ? it.tone : 'neutral'
    return h('div', { class: 'v5x-ck-kv-cell' }, [
      h('span', { class: 'v5x-ck-kv-k', text: it?.label || '' }, [], d),
      h('span', { class: 'v5x-ck-kv-v', title: it?.value || '' }, [
        h('span', { class: `v5x-ck-kv-dot is-${tone}`, 'aria-hidden': 'true' }, [], d),
        h('span', { text: it?.value || '' }, [], d),
      ], d),
    ], d)
  }), d))
  return root
}

// ---- 05. media_evidence ---------------------------------------------------------------------------------

function renderMediaEvidence(block, renderState, onAction, d) {
  const safeItems = (Array.isArray(block.items) ? block.items : []).filter((it) => it && isSafeRichImageUrl(it.imageUrl))
  const root = makeBlockShell('media_evidence', block.type, renderState, block.id, '', d)
  root.appendChild(makeBlockHead(
    `MEDIA_EVIDENCE · ${block.mode === 'before_after' ? 'BEFORE / AFTER' : 'SINGLE CAPTURE'}`,
    renderState === 'archived' ? '归档附件 · 可放大' : '点击大图检视',
    '',
    d,
  ))
  if (block.title) root.appendChild(h('div', { class: 'v5x-ck-title', text: block.title }, [], d))
  if (safeItems.length === 0) {
    root.appendChild(h('div', { class: 'v5x-ck-media-blocked', text: '附件链接未通过安全策略校验，已安全拦截。' }, [], d))
    return root
  }

  root.appendChild(h('div', { class: `v5x-ck-media-grid${block.mode === 'single' || safeItems.length <= 1 ? ' is-single' : ''}` }, safeItems.map((it, idx) => {
    const bCls = it.tone === 'before' ? ' is-before' : it.tone === 'after' ? ' is-after' : ''
    return h('button', {
      type: 'button',
      class: 'v5x-ck-media-card v5x-ck-zoom-allowed',
      dataset: { mediaIndex: String(idx) },
      on: { click: () => onAction?.({ action: 'zoom_media', primitive: 'media_evidence', block, index: idx, items: safeItems, title: block.title || '视觉证据检视' }) },
    }, [
      h('div', { class: 'v5x-ck-media-img-wrap' }, [
        h('img', { src: it.imageUrl, alt: it.label || '视觉证据' }, [], d),
        it.badge ? h('span', { class: `v5x-ck-media-badge${bCls}`, text: it.badge }, [], d) : null,
        h('span', { class: 'v5x-ck-media-zoom', text: '⤢ 放大' }, [], d),
      ], d),
      h('div', { class: 'v5x-ck-media-cap' }, [
        h('span', { class: 'v5x-ck-media-cap-lbl', text: it.label || '' }, [], d),
        h('span', { class: 'v5x-mono v5x-ck-media-safe', text: 'SafeURL' }, [], d),
      ], d),
    ], d)
  }), d))
  return root
}

// ---- 06. action_gate (acceptance_check) -----------------------------------------------------------------

function renderActionGate(block, renderState, onAction, d) {
  const items = (Array.isArray(block.items) ? block.items : []).map((it) => ({ id: it?.id || '', label: it?.label || '', checked: Boolean(it?.checked) }))
  const isArchived = renderState === 'archived'
  const verdict = (renderState === 'settled' || isArchived) && (!block.verdict || block.verdict === 'pending') ? 'accepted' : (block.verdict || 'pending')
  const doneItems = items.filter((i) => i.checked).length
  const titleText = block.title || block.prompt || '修复验收门控'
  const kicker = `ACTION_GATE · ${block.releaseRef || 'acceptance_check'}`
  const root = makeBlockShell('action_gate', block.type, renderState, block.id, '', d)

  if (verdict !== 'pending' || isArchived) {
    const isAcc = verdict !== 'changes_requested'
    root.appendChild(makeBlockHead(kicker, isArchived ? '已归档' : isAcc ? '已验收通过' : '需继续补充', isArchived ? '' : isAcc ? 'pine' : 'amber', d))
    root.appendChild(h('div', { class: 'v5x-ck-title', text: titleText }, [], d))
    root.appendChild(h('div', { class: `v5x-ck-receipt${!isAcc && !isArchived ? ' is-warn' : ''}` }, [
      h('span', { text: isAcc ? '✓ 已确认问题解决并签收本次发布' : '↻ 已标记仍有问题，请在下方反馈栏继续补充说明' }, [], d),
      h('span', { class: 'v5x-ck-receipt-meta', text: items.length > 0 ? `${doneItems}/${items.length} 项已核验` : '已确认' }, [], d),
    ], d))
    return root
  }

  const head = makeBlockHead(kicker, items.length > 0 ? `待验收 (${doneItems}/${items.length})` : '待验收', 'indigo', d)
  const tagEl = head.querySelector?.('.v5x-ck-state-tag') || null
  root.appendChild(head)
  root.appendChild(h('div', { class: 'v5x-ck-title', text: titleText }, [], d))

  if (items.length > 0) {
    const checksEl = h('div', { class: 'v5x-ck-gate-checks' }, [], d)
    for (const it of items) {
      const boxEl = h('span', { class: 'v5x-ck-gate-box', text: it.checked ? '✓' : '' }, [], d)
      const rowBtn = h('button', {
        type: 'button',
        class: `v5x-ck-gate-item${it.checked ? ' is-checked' : ''}`,
        dataset: { checkItemId: it.id },
        on: {
          click: () => {
            it.checked = !it.checked
            rowBtn.classList?.toggle?.('is-checked', it.checked)
            boxEl.textContent = it.checked ? '✓' : ''
            if (tagEl) tagEl.textContent = `待验收 (${items.filter((x) => x.checked).length}/${items.length})`
          },
        },
      }, [boxEl, h('span', { text: it.label }, [], d)], d)
      checksEl.appendChild(rowBtn)
    }
    root.appendChild(checksEl)
  }

  const customActions = Array.isArray(block.actions) && block.actions.length > 0 ? block.actions : null
  const actionButtons = customActions
    ? customActions.filter((a) => a && typeof a === 'object').map((act) => {
        const id = String(act.id || '').trim()
        const isRefresh = id === 'refresh_now' || id === 'refresh'
        const isAccept = id === 'confirm_resolved' || id === 'accept'
        const isFollowUp = id === 'follow_up' || id === 'changes_requested'
        const styleCls = act.style === 'primary' ? ' is-primary' : act.style === 'pine' || (act.style === 'secondary' && isAccept) ? ' is-pine' : act.style === 'amber' ? ' is-amber' : act.style === 'ghost' ? ' is-ghost' : ''
        const gateAction = isRefresh ? 'refresh' : isAccept ? 'accept' : isFollowUp ? 'follow_up' : id || 'custom'
        return h('button', {
          type: 'button',
          class: `v5x-ck-btn${styleCls}`,
          dataset: { gateAction, ...(id ? { actionId: id } : {}) },
          text: String(act.label || id || '继续'),
          on: {
            click: () => {
              if (isRefresh) onAction?.({ action: 'gate_refresh', primitive: 'action_gate', block, actionId: id })
              else if (isAccept) onAction?.({ action: 'gate_verdict', primitive: 'action_gate', block, verdict: 'accepted', items: items.map((x) => ({ ...x, checked: true })) })
              else if (isFollowUp) onAction?.({ action: 'gate_followup', primitive: 'action_gate', block, actionId: id })
              else onAction?.({ action: 'gate_custom', primitive: 'action_gate', block, actionId: id })
            },
          },
        }, [], d)
      })
    : [
        h('button', { type: 'button', class: 'v5x-ck-btn', dataset: { gateAction: 'refresh' }, text: '刷新页面体验新版', on: { click: () => onAction?.({ action: 'gate_refresh', primitive: 'action_gate', block }) } }, [], d),
        h('button', { type: 'button', class: 'v5x-ck-btn is-pine', dataset: { gateAction: 'accept' }, text: '确认已解决', on: { click: () => onAction?.({ action: 'gate_verdict', primitive: 'action_gate', block, verdict: 'accepted', items: items.map((x) => ({ ...x, checked: true })) }) } }, [], d),
        h('button', { type: 'button', class: 'v5x-ck-btn', dataset: { gateAction: 'changes_requested' }, text: '仍有问题，继续补充', on: { click: () => onAction?.({ action: 'gate_verdict', primitive: 'action_gate', block, verdict: 'changes_requested', items: items.map((x) => ({ ...x })) }) } }, [], d),
      ]
  root.appendChild(h('div', { class: 'v5x-ck-gate-actions' }, actionButtons, d))
  return root
}

// ---- 07. quote_citation & 08. iteration_dispatch --------------------------------------------------------

function renderQuoteCitation(block, renderState, onAction, d) {
  const isErr = block.sourceKind === 'error_log'
  const root = makeBlockShell('quote_citation', block.type, renderState, block.id, '', d)
  root.appendChild(makeBlockHead(`QUOTE_CITATION · ${block.sourceLabel || '来源引用'}`, block.sourceKind || 'doc_passage', '', d))
  const top = [h('span', { class: 'v5x-ck-quote-src', text: block.sourceRef || '' }, [], d)]
  if (!block.jumpHref || isSafeJumpHref(block.jumpHref)) {
    top.push(h('button', { type: 'button', class: 'v5x-ck-quote-jump v5x-ck-zoom-allowed', text: block.jumpLabel || '跳转溯源 ↗', on: { click: () => onAction?.({ action: 'jump_citation', primitive: 'quote_citation', block }) } }, [], d))
  }
  root.appendChild(h('div', { class: `v5x-ck-quote-body${isErr ? ' is-error' : ''}` }, [
    h('div', { class: 'v5x-ck-quote-top' }, top, d),
    h('p', { class: `v5x-ck-quote-excerpt${isErr ? ' is-mono' : ''}`, text: block.excerpt || '' }, [], d),
  ], d))
  return root
}

function renderIterationDispatch(block, renderState, onAction, d) {
  const isArchived = renderState === 'archived'
  const isVerified = block.stage === 'verified' || renderState === 'settled'
  const effIdx = isVerified ? DISPATCH_STAGES_ZH.length - 1 : Math.max(0, DISPATCH_STAGES_ZH.findIndex((s) => s.id === block.stage))
  const root = makeBlockShell('iteration_dispatch', block.type, renderState, block.id, 'is-dispatch', d)

  root.appendChild(makeBlockHead(
    `ITERATION_DISPATCH · ${block.topic || 'owner.iteration_request'}`,
    isArchived ? '已归档' : isVerified ? '已验证闭环' : (block.signalId || 'sig_pending'),
    isArchived ? '' : isVerified ? 'pine' : 'amber',
    d,
    { color: '#7F4D0F' },
  ))
  if (block.summary) root.appendChild(h('div', { class: 'v5x-ck-title', text: block.summary }, [], d))

  const cells = [
    ['Signal Bus ID', block.signalId || '—'],
    ['Swarm Worker', block.worker || '待分配'],
    ['PR / 发布渠道', `${block.prNumber || '待创建'} · ${block.releaseChannel || 'dev'}`],
  ]
  root.appendChild(h('div', { class: 'v5x-ck-disp-meta' }, cells.map(([k, v]) => h('div', { class: 'v5x-ck-disp-cell' }, [
    h('span', { class: 'v5x-ck-disp-k', text: k }, [], d),
    h('span', { class: 'v5x-ck-disp-v', text: v }, [], d),
  ], d)), d))

  root.appendChild(h('div', { class: 'v5x-ck-disp-rail' }, DISPATCH_STAGES_ZH.map((st, idx) => {
    const done = idx < effIdx || (isVerified && idx === DISPATCH_STAGES_ZH.length - 1)
    const active = !done && idx === effIdx
    return h('div', { class: `v5x-ck-disp-stg${done ? ' is-done' : active ? ' is-active' : ''}`, text: `${done ? '✓ ' : ''}${st.label}` }, [], d)
  }), d))

  if (isVerified || isArchived) {
    root.appendChild(h('div', { class: 'v5x-ck-receipt' }, [
      h('span', { text: `✓ 已完成 Signal → Swarm → ${block.prNumber || 'PR'} → ${block.releaseChannel || 'dev'} 自迭代闭环` }, [], d),
      h('span', { class: 'v5x-ck-receipt-meta', text: block.signalId || '' }, [], d),
    ], d))
  } else if (block.stage === 'deployed_dev') {
    root.appendChild(h('div', { class: 'v5x-ck-gate-actions' }, [
      h('button', { type: 'button', class: 'v5x-ck-btn is-amber', text: '刷新页面验收 Dev 版本', on: { click: () => onAction?.({ action: 'gate_refresh', primitive: 'iteration_dispatch', block }) } }, [], d),
    ], d))
  }
  return root
}

// ---- 09. release_ref (Single-Source-of-Truth /changelog Citation Block) ---------------------------------

function sanitizeReleaseAnchor(raw) {
  return String(raw ?? '').trim().replace(/^#+/, '').replace(/[^a-zA-Z0-9_.:-]/g, '')
}

function buildChangelogCommsHref(anchorId = '') {
  const clean = sanitizeReleaseAnchor(anchorId)
  return clean ? `/changelog?from=comms#${clean}` : '/changelog?from=comms'
}

function renderReleaseRef(block, renderState, d) {
  const versionTag = String(block.versionTag || block.version || '').trim()
  const releaseTitle = String(block.releaseTitle || block.title || '').trim()
  const rawItems = Array.isArray(block.items) ? block.items.filter((it) => it && typeof it === 'object') : []
  const rawAnchors = Array.isArray(block.anchorIds) ? block.anchorIds.map(sanitizeReleaseAnchor).filter(Boolean) : []
  const root = makeBlockShell('release_ref', block.type, renderState, block.id || block.releaseId, 'is-release-ref', d)

  const headerTitle = versionTag ? `引用自更新日志 · ${versionTag}` : '引用自更新日志'
  root.appendChild(h('div', { class: 'v5x-rref-head' }, [
    h('div', { class: 'v5x-rref-head-l' }, [
      h('span', { class: 'v5x-rref-kicker', text: headerTitle }, [], d),
    ], d),
    h('a', {
      class: 'v5x-rref-full-link v5x-ck-zoom-allowed',
      href: buildChangelogCommsHref(''),
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '查看完整更新日志 ↗',
    }, [], d),
  ], d))

  if (releaseTitle && releaseTitle !== versionTag) {
    root.appendChild(h('div', { class: 'v5x-rref-meta' }, [
      h('span', { class: 'v5x-rref-rel-title', text: releaseTitle }, [], d),
      rawItems.length > 0 ? h('span', { class: 'v5x-mono v5x-rref-cnt', text: `引用 ${rawItems.length} 项` }, [], d) : null,
    ], d))
  }

  if (rawItems.length > 0) {
    const listEl = h('div', { class: 'v5x-rref-items' }, rawItems.map((it) => {
      const anc = sanitizeReleaseAnchor(it.anchorId || it.anchor || '')
      const cat = it.category === 'feature' || it.category === 'fix' ? it.category : 'improvement'
      const titleText = String(it.title || anc || '更新条目').trim()
      const descText = String(it.summary ?? it.description ?? it.desc ?? '').trim()
      const href = buildChangelogCommsHref(anc)
      const titleNode = anc
        ? h('a', { class: 'v5x-rref-item-title', href, target: '_blank', rel: 'noopener noreferrer', text: titleText }, [], d)
        : h('span', { class: 'v5x-rref-item-title', text: titleText }, [], d)
      return h('div', { class: 'v5x-rref-item', dataset: { ...(anc ? { rrefAnchor: anc } : {}), rrefCategory: cat } }, [
        h('div', { class: 'v5x-rref-item-l' }, [
          h('div', { class: 'v5x-rref-item-head' }, [
            h('span', { class: `v5x-rref-cat-dot is-${cat}`, 'aria-hidden': 'true' }, [], d),
            titleNode,
          ], d),
          descText ? h('p', { class: 'v5x-rref-item-desc', text: descText }, [], d) : null,
        ], d),
        anc
          ? h('a', {
              class: 'v5x-rref-jump v5x-ck-zoom-allowed',
              href,
              target: '_blank',
              rel: 'noopener noreferrer',
              dataset: { rrefJump: anc },
              title: `在新标签页查看 /changelog#${anc}`,
              text: `#${anc} ↗`,
            }, [], d)
          : null,
      ], d)
    }), d)
    root.appendChild(listEl)
  } else if (rawAnchors.length > 0) {
    root.appendChild(h('div', { class: 'v5x-rref-fallback' }, [
      h('span', { class: 'v5x-rref-fallback-lbl', text: '关联更新锚点：' }, [], d),
      h('div', { class: 'v5x-rref-anchor-chips' }, rawAnchors.map((anc) =>
        h('a', {
          class: 'v5x-rref-jump v5x-ck-zoom-allowed',
          href: buildChangelogCommsHref(anc),
          target: '_blank',
          rel: 'noopener noreferrer',
          dataset: { rrefJump: anc },
          text: `#${anc} ↗`,
        }, [], d),
      ), d),
    ], d))
  } else {
    root.appendChild(h('div', { class: 'v5x-rref-fallback' }, [
      h('span', { class: 'v5x-rref-fallback-lbl', text: '更新条目正文已归档，请点击右上角前往完整更新日志查阅。' }, [], d),
    ], d))
  }

  return root
}

// ---- Protocol Markdown Block + Main Dispatcher + Lightbox -----------------------------------------------

function renderMarkdownBlock(block, renderState, d) {
  const root = makeBlockShell('markdown', 'markdown', renderState, block.id, 'is-markdown', d)
  const body = h('div', { class: 'v5x-ck-md-body' }, [], d)
  renderSafeMarkdownInto(body, block.text || '', { doc: d, style: 'doc' })
  root.appendChild(body)
  return root
}

export function renderCommsRichBlock(block, { doc = null, state = null, threadStatus = 'open', onAction = null } = {}) {
  const d = resolveDoc(doc)
  if (!d || !block || typeof block !== 'object') return null
  const primitive = resolveBlockPrimitive(block)
  if (!primitive) return null
  const renderState = deriveBlockRenderState(block, threadStatus, state)

  switch (primitive) {
    case 'status_timeline': return renderStatusTimeline(block, renderState, d)
    case 'rating_scale': return renderRatingScale(block, renderState, onAction, d)
    case 'decision_picker': return renderDecisionPicker(block, renderState, onAction, d)
    case 'kv_spec_table': return renderKvSpecTable(block, renderState, d)
    case 'media_evidence': return renderMediaEvidence(block, renderState, onAction, d)
    case 'action_gate': return renderActionGate(block, renderState, onAction, d)
    case 'quote_citation': return renderQuoteCitation(block, renderState, onAction, d)
    case 'iteration_dispatch': return renderIterationDispatch(block, renderState, onAction, d)
    case 'release_ref': return renderReleaseRef(block, renderState, d)
    case 'markdown': return renderMarkdownBlock(block, renderState, d)
    default: return null
  }
}

export function renderCommsLightbox(lightbox, { doc = null, onSwitch = null, onClose = null } = {}) {
  const d = resolveDoc(doc)
  if (!d || !lightbox || !Array.isArray(lightbox.items) || lightbox.items.length === 0) return null
  const idx = Math.max(0, Math.min(lightbox.items.length - 1, Number(lightbox.activeIdx) || 0))
  const cur = lightbox.items[idx]
  if (!cur || !isSafeRichImageUrl(cur.imageUrl)) return null

  const switchGroup = lightbox.items.length > 1
    ? h('div', { class: 'v5x-lb-tabs', role: 'tablist' }, lightbox.items.map((it, i) => h('button', {
        type: 'button', class: `v5x-lb-tab${i === idx ? ' is-active' : ''}`, text: it.badge || `图 ${i + 1}`, on: { click: () => onSwitch?.(i) },
      }, [], d)), d)
    : null

  const modal = h('div', {
    id: 'v5x-comms-lightbox-modal', class: 'v5x-lb-modal', role: 'dialog', 'aria-modal': 'true',
    'aria-label': lightbox.title || '视觉证据检视', on: { click: (e) => e?.stopPropagation?.() },
  }, [
    h('div', { class: 'v5x-lb-head' }, [
      h('div', { class: 'v5x-lb-head-l' }, [
        h('strong', { class: 'v5x-lb-title', text: lightbox.title || '视觉证据检视' }, [], d),
        cur.badge ? h('span', { class: `v5x-ck-state-tag${cur.tone === 'after' ? ' is-pine' : cur.tone === 'before' ? ' is-amber' : ''}`, text: cur.badge }, [], d) : null,
      ], d),
      h('div', { class: 'v5x-lb-head-r' }, [
        switchGroup,
        h('button', { id: 'v5x-lb-close-btn', type: 'button', class: 'v5x-cw-close-btn', 'aria-label': '关闭预览', title: '关闭 (Esc)', text: '×', on: { click: () => onClose?.() } }, [], d),
      ], d),
    ], d),
    h('div', { class: 'v5x-lb-body' }, [h('img', { src: cur.imageUrl, alt: cur.label || '视觉证据大图' }, [], d)], d),
    h('div', { class: 'v5x-lb-foot' }, [
      h('span', { text: cur.label || '' }, [], d),
      h('span', { class: 'v5x-mono v5x-lb-url', text: cur.imageUrl }, [], d),
    ], d),
  ], d)

  return h('div', { id: 'v5x-comms-lightbox-scrim', class: 'v5x-lb-scrim', on: { click: () => onClose?.() } }, [modal], d)
}
