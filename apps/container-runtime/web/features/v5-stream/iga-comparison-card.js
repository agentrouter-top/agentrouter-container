// Interactive Coarse-to-Fine Multi-Direction Comparison Card (`design_comparison`).
// Museum-Grade Solid Porcelain Atelier:
// - Desktop (1440px): clean side-by-side 2- or 3-column porcelain cards with aligned action footers
//   and scannable 300–500 char sample excerpt previews.
// - Mobile (390×844): segmented pill tabs (`方向 A | 方向 B | 方向 C`) with 0px horizontal overflow.
// - Interactive actions: 1-click 「采用此方向」 per option + 「混搭多个方向的优点」 multi-pick toggle
//   with a quick 1-line mix note, submitting natural plain-language Chinese (zero academic jargon!).
// - Clean settled selection state (never reverts or double-submits).
// - Zero raw HTML sinks, zero native blocking dialogs, zero translucent blur effects.

import { sanitizeActivityText } from '../../kit/elements/cli-activity-stream.js'
import { createEl, getDocument } from './dom-svg.js'

const DIRECTION_LETTERS = Object.freeze(['A', 'B', 'C', 'D', 'E', 'F'])
const EXCERPT_COLLAPSE_THRESHOLD = 220

export function isSafeComparisonImageUrl(rawUrl) {
  const u = String(rawUrl ?? '').trim()
  return Boolean(u && u.length <= 1000 && (u.startsWith('https://') || u.startsWith('/api/')))
}

function normalizeStringList(raw, sanitize) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => sanitize(String(item ?? '')).trim())
    .filter(Boolean)
    .slice(0, 6)
}

function normalizeComparisonOption(raw, idx, sanitize) {
  if (!raw || typeof raw !== 'object') return null
  const letter = DIRECTION_LETTERS[idx] || String(idx + 1)
  const id = String(raw.id || raw.optionId || raw.value || `dir_${letter.toLowerCase()}`).trim()
  const title = sanitize(raw.title || raw.label || raw.name || `方向 ${letter}`).trim()
  if (!title) return null
  const code = sanitize(raw.code || raw.badge || `方向 ${letter}`).trim() || `方向 ${letter}`
  const stance = sanitize(raw.tag || raw.stance || raw.styleTag || raw.toneLabel || '').trim()
  const summary = sanitize(raw.summary || raw.description || '').trim()
  const sampleExcerpt = sanitize(
    raw.sampleExcerpt || raw.excerpt || raw.sample || raw.previewText || raw.sketch || '',
  ).trim()
  const pros = normalizeStringList(raw.pros || raw.strengths || raw.highlights, sanitize)
  const tradeoffs = normalizeStringList(raw.tradeoffs || raw.cons || raw.caveats, sanitize)
  const imageUrl = raw.imageUrl && isSafeComparisonImageUrl(raw.imageUrl) ? String(raw.imageUrl).trim() : ''
  return {
    id,
    letter,
    code,
    title,
    label: title,
    stance,
    summary,
    sampleExcerpt,
    pros,
    tradeoffs,
    imageUrl,
  }
}

export function normalizeDesignComparisonSpec(
  rawBlock,
  {
    source = 'card',
    cardId = null,
    status = 'open',
    sanitize = sanitizeActivityText,
    fallbackIdx = 0,
  } = {},
) {
  if (!rawBlock || typeof rawBlock !== 'object') return null
  const rawOptions = Array.isArray(rawBlock.options) ? rawBlock.options : []
  const options = rawOptions
    .map((opt, idx) => normalizeComparisonOption(opt, idx, sanitize))
    .filter(Boolean)
    .slice(0, 6)
  if (options.length === 0) return null

  const id = String(rawBlock.id || cardId || `cmp_${fallbackIdx}`).trim()
  const title = sanitize(rawBlock.title || rawBlock.prompt || '多方向方案对比').trim() || '多方向方案对比'
  const rawDesc = sanitize(rawBlock.summary || rawBlock.description || '').trim()
  const desc = rawDesc && rawDesc !== title ? rawDesc : ''

  const selectedOptionIds = Array.isArray(rawBlock.selectedOptionIds)
    ? rawBlock.selectedOptionIds.map((v) => String(v || '').trim()).filter(Boolean)
    : Array.isArray(rawBlock.selectedIds)
      ? rawBlock.selectedIds.map((v) => String(v || '').trim()).filter(Boolean)
      : rawBlock.selectedOptionId
        ? [String(rawBlock.selectedOptionId).trim()]
        : []

  return {
    source,
    kind: 'design_comparison',
    cardType: 'design_comparison',
    id,
    cardId: cardId ? String(cardId) : source === 'card' ? id : null,
    status: String(status || 'open'),
    title,
    desc,
    options,
    selectedOptionId: selectedOptionIds.length === 1 ? selectedOptionIds[0] : rawBlock.selectedOptionId || null,
    selectedOptionIds,
    mixNote: sanitize(rawBlock.mixNote || '').trim(),
    settled: Boolean(rawBlock.settled),
    rawBlock,
    items: [],
  }
}

/**
 * Extracts a `design_comparison` spec from either a `card` event, a `text` event carrying
 * `meta.designComparison` / `meta.card` / `meta.richBlocks`, or a raw `design_comparison` object.
 */
export function extractDesignComparisonSpec(evt, sanitize = sanitizeActivityText, fallbackIdx = 0) {
  if (!evt || typeof evt !== 'object') return null
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt

  if (payload.type === 'design_comparison' && Array.isArray(payload.options)) {
    return normalizeDesignComparisonSpec(payload, {
      source: 'block',
      cardId: payload.id || null,
      status: payload.settled ? 'responded' : 'open',
      sanitize,
      fallbackIdx,
    })
  }

  if (payload.kind === 'card') {
    const card = payload.card && typeof payload.card === 'object' ? payload.card : null
    if (!card) return null
    if (card.type === 'design_comparison') {
      const cardId = String(payload.cardId || evt.id || `card_${evt.seq ?? fallbackIdx}`)
      return normalizeDesignComparisonSpec(card, {
        source: 'card',
        cardId,
        status: String(payload.status || 'open'),
        sanitize,
        fallbackIdx,
      })
    }
    return null
  }

  if (payload.kind === 'text') {
    const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : null
    if (!meta) return null
    let rawComp = null
    if (meta.designComparison && typeof meta.designComparison === 'object') {
      rawComp = meta.designComparison
    } else if (meta.card && typeof meta.card === 'object' && meta.card.type === 'design_comparison') {
      rawComp = meta.card
    } else if (Array.isArray(meta.richBlocks)) {
      rawComp = meta.richBlocks.find((b) => b && b.type === 'design_comparison') || null
    }
    if (!rawComp) return null
    return normalizeDesignComparisonSpec(rawComp, {
      source: 'text_comparison',
      cardId: null,
      status: rawComp.settled ? 'responded' : 'open',
      sanitize,
      fallbackIdx,
    })
  }

  return null
}

function formatOptionRefLabel(opt) {
  if (!opt) return ''
  const parts = [opt.code]
  if (opt.title && opt.title !== opt.code) {
    parts.push(opt.title)
  }
  const base = parts.join(' · ')
  return opt.stance && !base.includes(opt.stance) ? `${base}（${opt.stance}）` : base
}

/**
 * Formats a natural plain-language customer selection message for project chat.
 * Strictly zero academic or technical jargon.
 */
export function formatIgaSelectionMessage({ mode = 'single', selectedOptions = [], mixNote = '' } = {}) {
  const list = Array.isArray(selectedOptions) ? selectedOptions.filter(Boolean) : []
  const note = String(mixNote || '').trim()

  if (mode === 'mix' || list.length >= 2) {
    const joined = list.map((opt) => `「${formatOptionRefLabel(opt)}」`).join('与')
    if (note) {
      return `我倾向结合${joined}的优点：${note}。请按这个融合方向展开正式成稿。`
    }
    return `我倾向结合${joined}的优点，请综合这些方向的亮点展开正式成稿。`
  }

  const chosen = list[0]
  if (!chosen) return '已确认方向，请继续推进。'
  return `我采用「${formatOptionRefLabel(chosen)}」，请按这个方向展开正式成稿。`
}

export function formatIgaConfirmedLabel({
  mode = 'single',
  selectedOptions = [],
  mixNote = '',
  fallback = '已确认方向',
} = {}) {
  const list = Array.isArray(selectedOptions) ? selectedOptions.filter(Boolean) : []
  const note = String(mixNote || '').trim()
  if (list.length === 0) return fallback
  if (mode === 'mix' || list.length >= 2) {
    const names = list.map((o) => `${o.code}·${o.title}`).join(' + ')
    return note ? `混搭 ${names}（${note}）` : `混搭 ${names}`
  }
  const o = list[0]
  return o.title === o.code ? o.code : `${o.code} · ${o.title}`
}

export function resolveIgaConfirmedLabel(spec, responsePayload, localChosenLabel) {
  if (localChosenLabel) return localChosenLabel
  if (responsePayload && typeof responsePayload === 'object') {
    const vals = responsePayload.values && typeof responsePayload.values === 'object' ? responsePayload.values : null
    if (vals) {
      const ids = Array.isArray(vals.selectedOptionIds)
        ? vals.selectedOptionIds
        : vals.selectedOptionId
          ? [vals.selectedOptionId]
          : []
      const picked = (spec?.options || []).filter((o) => ids.includes(o.id))
      if (picked.length > 0) {
        return formatIgaConfirmedLabel({
          mode: picked.length >= 2 || vals.mode === 'mix' ? 'mix' : 'single',
          selectedOptions: picked,
          mixNote: typeof vals.mixNote === 'string' ? vals.mixNote : '',
        })
      }
    }
    if (typeof responsePayload.comment === 'string' && responsePayload.comment.trim()) {
      return responsePayload.comment.trim()
    }
  }
  if (spec?.selectedOptionIds?.length > 0) {
    const picked = (spec.options || []).filter((o) => spec.selectedOptionIds.includes(o.id))
    if (picked.length > 0) {
      return formatIgaConfirmedLabel({
        mode: picked.length >= 2 ? 'mix' : 'single',
        selectedOptions: picked,
        mixNote: spec.mixNote || '',
      })
    }
  }
  return spec?.title || '已确认方向'
}

export function createInitialIgaState(spec) {
  const preSelected = Array.isArray(spec?.selectedOptionIds) ? spec.selectedOptionIds : []
  return {
    activeTabIdx: 0,
    mixOpen: false,
    mixSelectedIds: new Set(preSelected.length >= 2 ? preSelected : []),
    mixNote: spec?.mixNote || '',
    expandedExcerpts: new Set(),
    submitting: false,
    settled: Boolean(spec?.settled),
    settledLabel: '',
    errorText: '',
  }
}

export function renderIgaComparisonCard({
  doc,
  existingEl = null,
  spec,
  cardState,
  isResponded = false,
  isArchived = false,
  confirmedLabel = '',
  onSubmitSelection = null,
  onRerender = null,
  variant = 'stream',
}) {
  const d = getDocument(doc)
  const wrap = existingEl || createEl(d, 'div', '')
  const options = Array.isArray(spec?.options) ? spec.options : []
  const st = cardState || createInitialIgaState(spec)
  const decided = Boolean(isResponded || st.settled || spec?.settled)

  if (decided || isArchived) {
    const labelText =
      confirmedLabel ||
      st.settledLabel ||
      resolveIgaConfirmedLabel(spec, null, '') ||
      spec?.title ||
      '已确认方向'
    const doneSig = `iga:settled:${variant}:${isArchived ? 'arch' : 'done'}:${labelText}`
    if (wrap.dataset.decisionSig === doneSig) return wrap
    wrap.dataset.decisionSig = doneSig
    wrap.dataset.decisionState = isArchived ? 'archived' : 'confirmed'
    wrap.dataset.igaCardId = spec.id
    if (spec.cardId) wrap.dataset.cardId = spec.cardId

    if (variant === 'comms') {
      wrap.className = 'v5-iga-settled is-comms'
      const mark = createEl(d, 'span', 'v5-iga-settled-mark', '✓')
      mark.setAttribute('aria-hidden', 'true')
      const txt = createEl(d, 'span', 'v5-iga-settled-text', `✓ 已选定：${labelText}`)
      wrap.replaceChildren(mark, txt)
      return wrap
    }

    wrap.className = `v5-iga-settled${isArchived ? ' is-archived' : ''}`
    const mark = createEl(d, 'span', 'v5-iga-settled-mark', '✓')
    mark.setAttribute('aria-hidden', 'true')
    const body = createEl(d, 'div', 'v5-iga-settled-copy')
    body.append(
      createEl(d, 'span', 'v5-iga-settled-kicker', isArchived ? '已归档方向' : '已选定方向'),
      createEl(d, 'span', 'v5-iga-settled-text', labelText),
    )
    wrap.replaceChildren(mark, body)
    return wrap
  }

  const safeTabIdx = Math.max(0, Math.min(Math.max(0, options.length - 1), Number(st.activeTabIdx) || 0))
  st.activeTabIdx = safeTabIdx
  const mixIdsArr = Array.from(st.mixSelectedIds || []).sort()
  const expArr = Array.from(st.expandedExcerpts || []).sort()
  const renderSig = `iga:open:${variant}:${spec.id}:${options.length}:${safeTabIdx}:${st.mixOpen ? 1 : 0}:${mixIdsArr.join(',')}:${st.mixNote || ''}:${expArr.join(',')}:${st.submitting ? 1 : 0}:${st.errorText || ''}`
  if (wrap.dataset.decisionSig === renderSig) return wrap

  const colCount = options.length >= 3 ? 3 : options.length === 2 ? 2 : 1
  wrap.className = `v5-iga-card is-cols-${colCount}${st.mixOpen ? ' is-mix-mode' : ''}${st.submitting ? ' is-submitting' : ''}${variant === 'comms' ? ' is-comms' : ''}`
  wrap.dataset.decisionSig = renderSig
  wrap.dataset.decisionState = 'open'
  wrap.dataset.igaCardId = spec.id
  if (spec.cardId) wrap.dataset.cardId = spec.cardId

  const submitChoice = ({ mode, optionIds, mixNote = '' }) => {
    if (st.submitting || st.settled) return
    const pickedOptions = options.filter((o) => optionIds.includes(o.id))
    if (mode === 'mix' && pickedOptions.length < 2) {
      st.errorText = '请至少勾选 2 个方向，再确认混搭'
      onRerender?.()
      return
    }
    if (pickedOptions.length === 0) return

    st.errorText = ''
    st.submitting = true
    const cleanMixNote = String(mixNote || '').trim()
    const messageText = formatIgaSelectionMessage({
      mode,
      selectedOptions: pickedOptions,
      mixNote: cleanMixNote,
    })
    const nextConfirmedLabel = formatIgaConfirmedLabel({
      mode,
      selectedOptions: pickedOptions,
      mixNote: cleanMixNote,
    })
    const cardPayload = {
      action: 'submit',
      values: {
        mode,
        selectedOptionId: pickedOptions[0].id,
        selectedOptionIds: pickedOptions.map((o) => o.id),
        ...(cleanMixNote ? { mixNote: cleanMixNote } : {}),
      },
      comment: messageText,
    }
    onRerender?.()

    Promise.resolve(
      onSubmitSelection?.({
        mode,
        optionIds: pickedOptions.map((o) => o.id),
        selectedOptionId: pickedOptions[0].id,
        selectedOptions: pickedOptions,
        mixNote: cleanMixNote,
        messageText,
        confirmedLabel: nextConfirmedLabel,
        cardPayload,
      }),
    )
      .then(() => {
        st.submitting = false
        st.settled = true
        st.settledLabel = nextConfirmedLabel
        onRerender?.()
      })
      .catch((err) => {
        st.submitting = false
        st.errorText = err?.message || '提交选择失败，请稍后重试'
        onRerender?.()
      })
  }

  const children = []

  // 1. Header eyebrow
  const head = createEl(d, 'div', 'v5-iga-head')
  const headLeft = createEl(d, 'div', 'v5-iga-head-l')
  headLeft.append(
    createEl(d, 'span', 'v5-iga-kicker', '方向对比'),
    createEl(d, 'span', 'v5-iga-title', spec.title),
  )
  const headHint = createEl(
    d,
    'span',
    'v5-iga-hint',
    options.length >= 2 ? `共 ${options.length} 个备选方向 · 可单选或混搭` : '确认方向后展开正式成稿',
  )
  head.append(headLeft, headHint)
  children.push(head)

  if (spec.desc) {
    children.push(createEl(d, 'p', 'v5-iga-desc', spec.desc))
  }

  // 2. Mobile segmented pill tabs (`方向 A | 方向 B | 方向 C`) — shown on <= 767px (390×844 zero overflow!)
  if (options.length >= 2) {
    const tablist = createEl(d, 'div', 'v5-iga-mobile-tabs')
    tablist.setAttribute('role', 'tablist')
    tablist.setAttribute('aria-label', '切换对比方向')
    options.forEach((opt, idx) => {
      const isAct = idx === safeTabIdx
      const isMixChecked = st.mixOpen && st.mixSelectedIds.has(opt.id)
      const tabBtn = createEl(
        d,
        'button',
        `v5-iga-tab-btn${isAct ? ' is-active' : ''}${isMixChecked ? ' is-mix-checked' : ''}`,
      )
      tabBtn.type = 'button'
      tabBtn.setAttribute('role', 'tab')
      tabBtn.setAttribute('aria-selected', isAct ? 'true' : 'false')
      tabBtn.dataset.igaTabIdx = String(idx)
      tabBtn.dataset.optionId = opt.id
      tabBtn.textContent = isMixChecked ? `✓ ${opt.code}` : opt.code
      tabBtn.addEventListener('click', () => {
        if (st.activeTabIdx === idx) return
        st.activeTabIdx = idx
        onRerender?.()
      })
      tablist.appendChild(tabBtn)
    })
    children.push(tablist)
  }

  // 3. Side-by-side porcelain option cards grid
  const grid = createEl(d, 'div', `v5-iga-grid is-cols-${colCount}`)
  options.forEach((opt, idx) => {
    const isMobileActive = idx === safeTabIdx
    const isMixChecked = st.mixSelectedIds.has(opt.id)
    const cardEl = createEl(
      d,
      'article',
      `v5-iga-opt-card${isMobileActive ? ' is-mobile-active' : ''}${st.mixOpen && isMixChecked ? ' is-mix-selected' : ''}`,
    )
    cardEl.dataset.optionId = opt.id
    cardEl.dataset.igaOptionIdx = String(idx)

    // Top badges row
    const topRow = createEl(d, 'div', 'v5-iga-opt-top')
    const codePill = createEl(d, 'span', 'v5-iga-code-pill', opt.code)
    topRow.appendChild(codePill)
    if (opt.stance) {
      topRow.appendChild(createEl(d, 'span', 'v5-iga-stance-pill', opt.stance))
    }
    if (st.mixOpen) {
      const chkInd = createEl(d, 'span', `v5-iga-mix-ind${isMixChecked ? ' is-on' : ''}`, isMixChecked ? '✓' : '')
      chkInd.setAttribute('aria-hidden', 'true')
      topRow.appendChild(chkInd)
    }
    cardEl.appendChild(topRow)

    // Title + optional summary
    cardEl.appendChild(createEl(d, 'h4', 'v5-iga-opt-title', opt.title))
    if (opt.summary) {
      cardEl.appendChild(createEl(d, 'p', 'v5-iga-opt-summary', opt.summary))
    }

    // Optional visual preview image (backward-compatible with legacy design_comparison)
    if (opt.imageUrl) {
      const img = createEl(d, 'img', 'v5-iga-opt-thumb')
      img.src = opt.imageUrl
      img.alt = opt.title
      cardEl.appendChild(img)
    }

    // Scannable 300–500 char sample excerpt preview
    if (opt.sampleExcerpt) {
      const isLong = opt.sampleExcerpt.length > EXCERPT_COLLAPSE_THRESHOLD
      const isExpanded = st.expandedExcerpts.has(opt.id)
      const excerptWrap = createEl(d, 'div', 'v5-iga-excerpt')
      excerptWrap.appendChild(createEl(d, 'div', 'v5-iga-excerpt-kicker', '样稿节选'))
      const excerptBody = createEl(
        d,
        'p',
        `v5-iga-excerpt-body${isLong && !isExpanded ? ' is-clamped' : ''}`,
        opt.sampleExcerpt,
      )
      excerptWrap.appendChild(excerptBody)
      if (isLong) {
        const expBtn = createEl(
          d,
          'button',
          'v5-iga-excerpt-toggle',
          isExpanded ? '收起样稿' : '展开完整样稿',
        )
        expBtn.type = 'button'
        expBtn.dataset.igaExcerptToggle = opt.id
        expBtn.addEventListener('click', (e) => {
          e?.stopPropagation?.()
          if (st.expandedExcerpts.has(opt.id)) st.expandedExcerpts.delete(opt.id)
          else st.expandedExcerpts.add(opt.id)
          onRerender?.()
        })
        excerptWrap.appendChild(expBtn)
      }
      cardEl.appendChild(excerptWrap)
    }

    // Compact Pros & Tradeoffs
    if (opt.pros.length > 0 || opt.tradeoffs.length > 0) {
      const traits = createEl(d, 'div', 'v5-iga-traits')
      for (const p of opt.pros) {
        const row = createEl(d, 'div', 'v5-iga-trait is-pro')
        const dot = createEl(d, 'span', 'v5-iga-trait-mark', '+')
        dot.setAttribute('aria-hidden', 'true')
        row.append(dot, createEl(d, 'span', 'v5-iga-trait-txt', p))
        traits.appendChild(row)
      }
      for (const c of opt.tradeoffs) {
        const row = createEl(d, 'div', 'v5-iga-trait is-tradeoff')
        const dot = createEl(d, 'span', 'v5-iga-trait-mark', '·')
        dot.setAttribute('aria-hidden', 'true')
        row.append(dot, createEl(d, 'span', 'v5-iga-trait-txt', c))
        traits.appendChild(row)
      }
      cardEl.appendChild(traits)
    }

    // Aligned Action Footer (`margin-top: auto`)
    const foot = createEl(d, 'div', 'v5-iga-opt-foot')
    if (st.mixOpen) {
      const toggleBtn = createEl(
        d,
        'button',
        `v5-iga-pick-btn is-mix-toggle${isMixChecked ? ' is-checked' : ''}`,
        isMixChecked ? '✓ 已加入混搭' : '+ 勾选加入混搭',
      )
      toggleBtn.type = 'button'
      toggleBtn.disabled = st.submitting
      toggleBtn.dataset.igaMixOption = opt.id
      toggleBtn.setAttribute('aria-pressed', isMixChecked ? 'true' : 'false')
      toggleBtn.addEventListener('click', () => {
        if (st.submitting) return
        st.errorText = ''
        if (st.mixSelectedIds.has(opt.id)) st.mixSelectedIds.delete(opt.id)
        else st.mixSelectedIds.add(opt.id)
        onRerender?.()
      })
      foot.appendChild(toggleBtn)
    } else {
      const pickBtn = createEl(d, 'button', 'v5-iga-pick-btn', '采用此方向')
      pickBtn.type = 'button'
      pickBtn.disabled = st.submitting
      pickBtn.dataset.igaPick = opt.id
      pickBtn.addEventListener('click', () => {
        submitChoice({ mode: 'single', optionIds: [opt.id] })
      })
      foot.appendChild(pickBtn)
    }
    cardEl.appendChild(foot)
    grid.appendChild(cardEl)
  })
  children.push(grid)

  // 4. Below-cards Hybrid Mix Toggle & Inline Drawer (「混搭多个方向的优点」)
  if (options.length >= 2) {
    const mixBar = createEl(d, 'div', 'v5-iga-mix-bar')
    const mixToggleBtn = createEl(
      d,
      'button',
      `v5-iga-mix-trigger${st.mixOpen ? ' is-open' : ''}`,
    )
    mixToggleBtn.type = 'button'
    mixToggleBtn.disabled = st.submitting
    mixToggleBtn.dataset.igaMixToggle = '1'
    mixToggleBtn.setAttribute('aria-expanded', st.mixOpen ? 'true' : 'false')
    mixToggleBtn.append(
      createEl(d, 'span', 'v5-iga-mix-ico', st.mixOpen ? '−' : '+'),
      createEl(d, 'span', '', st.mixOpen ? '收起混搭面板' : '混搭多个方向的优点'),
    )
    mixToggleBtn.addEventListener('click', () => {
      if (st.submitting) return
      st.mixOpen = !st.mixOpen
      st.errorText = ''
      onRerender?.()
    })
    mixBar.appendChild(mixToggleBtn)

    if (st.mixOpen) {
      const panel = createEl(d, 'div', 'v5-iga-mix-panel')
      const pillsRow = createEl(d, 'div', 'v5-iga-mix-pills')
      for (const opt of options) {
        const checked = st.mixSelectedIds.has(opt.id)
        const pill = createEl(
          d,
          'button',
          `v5-iga-mix-pill${checked ? ' is-checked' : ''}`,
          `${checked ? '✓ ' : ''}${opt.code}${opt.stance ? ` · ${opt.stance}` : ''}`,
        )
        pill.type = 'button'
        pill.disabled = st.submitting
        pill.dataset.igaMixPill = opt.id
        pill.setAttribute('aria-pressed', checked ? 'true' : 'false')
        pill.addEventListener('click', () => {
          if (st.submitting) return
          st.errorText = ''
          if (st.mixSelectedIds.has(opt.id)) st.mixSelectedIds.delete(opt.id)
          else st.mixSelectedIds.add(opt.id)
          onRerender?.()
        })
        pillsRow.appendChild(pill)
      }
      panel.appendChild(pillsRow)

      const noteRow = createEl(d, 'div', 'v5-iga-mix-note-row')
      const noteInput = createEl(d, 'input', 'v5-iga-mix-input')
      noteInput.type = 'text'
      noteInput.value = st.mixNote || ''
      noteInput.disabled = st.submitting
      noteInput.placeholder = '补充混搭想法，例如：要 A 的高密度表格 + B 的直白语气'
      noteInput.dataset.igaMixNote = '1'
      noteInput.setAttribute('aria-label', '混搭说明')
      noteInput.addEventListener('input', () => {
        st.mixNote = String(noteInput.value || '')
        st.errorText = ''
        wrap.dataset.decisionSig = `iga:open:${variant}:${spec.id}:${options.length}:${safeTabIdx}:1:${Array.from(st.mixSelectedIds).sort().join(',')}:${st.mixNote}:${expArr.join(',')}:${st.submitting ? 1 : 0}:`
      })
      noteInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return
        e.preventDefault()
        st.mixNote = String(noteInput.value || '')
        submitChoice({
          mode: 'mix',
          optionIds: Array.from(st.mixSelectedIds),
          mixNote: st.mixNote,
        })
      })

      const selectedCount = st.mixSelectedIds.size
      const submitMixBtn = createEl(
        d,
        'button',
        'v5-iga-mix-submit',
        st.submitting ? '提交中…' : `确认混搭方向 (${selectedCount})`,
      )
      submitMixBtn.type = 'button'
      submitMixBtn.disabled = st.submitting || selectedCount < 2
      submitMixBtn.dataset.igaMixSubmit = '1'
      submitMixBtn.addEventListener('click', () => {
        submitChoice({
          mode: 'mix',
          optionIds: Array.from(st.mixSelectedIds),
          mixNote: st.mixNote,
        })
      })

      noteRow.append(noteInput, submitMixBtn)
      panel.appendChild(noteRow)

      const countHint = createEl(
        d,
        'div',
        'v5-iga-mix-hint',
        selectedCount < 2
          ? '请勾选至少 2 个方向，可写一句想要保留的亮点'
          : `已选 ${selectedCount} 个方向，确认后将直接发送至项目对话`,
      )
      panel.appendChild(countHint)
      mixBar.appendChild(panel)
    }

    children.push(mixBar)
  }

  if (st.errorText) {
    children.push(createEl(d, 'div', 'v5-iga-error', st.errorText))
  }

  wrap.replaceChildren(...children)
  return wrap
}

/**
 * Convenience host wrapper for Platform Comms `design_comparison` rich blocks.
 */
export function mountCommsDesignComparison({
  doc,
  block,
  renderState = 'pending',
  isArchived = false,
  onAction = null,
} = {}) {
  const igaSpec = normalizeDesignComparisonSpec(block, {
    source: 'block',
    cardId: block?.id || null,
    status: renderState === 'settled' || isArchived ? 'responded' : 'open',
    sanitize: (v) => String(v ?? ''),
  })
  if (!igaSpec) return null
  const d = doc || (typeof document !== 'undefined' ? document : null)
  if (!d) return null
  const igaState = createInitialIgaState(igaSpec)
  const host = createEl(d, 'div', 'v5x-ck-iga-host')
  let renderedEl = null
  const rerender = () => {
    renderedEl = renderIgaComparisonCard({
      doc: d,
      existingEl: renderedEl,
      spec: igaSpec,
      cardState: igaState,
      isResponded: igaState.settled,
      isArchived,
      variant: 'comms',
      onSubmitSelection: async (sel) => {
        await onAction?.({
          action: 'decide',
          primitive: 'decision_picker',
          block,
          mode: sel.mode,
          selectedIds: sel.optionIds,
          selectedOptionId: sel.selectedOptionId,
          mixNote: sel.mixNote,
          messageText: sel.messageText,
        })
      },
      onRerender: rerender,
    })
    if (renderedEl && renderedEl.parentNode !== host) {
      host.replaceChildren(renderedEl)
    }
  }
  rerender()
  return host
}
