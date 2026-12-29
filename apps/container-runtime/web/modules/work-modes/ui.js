// Pure-DOM Porcelain Work Mode Selector Cards & Compact Mid-Chat Mode Switcher Pill.
// Safe DOM builders only; solid porcelain surfaces; keyboard-accessible popover.

import {
  getWorkModeCostMeta,
  getWorkModePolicyLabel,
  resolveDefaultWorkModeId,
} from './model.js'

function el(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== null && text !== undefined) node.textContent = String(text)
  return node
}

function clearNode(node) {
  if (!node) return
  if (typeof node.replaceChildren === 'function') {
    node.replaceChildren()
    return
  }
  while (node.firstChild) node.removeChild(node.firstChild)
}

export function renderWorkModeSelectorCards(
  hostEl,
  {
    doc = typeof document !== 'undefined' ? document : null,
    modes = [],
    selectedId = null,
    disabled = false,
    compact = false,
    onSelect = null,
  } = {},
) {
  if (!hostEl || !doc) return null
  if (!Array.isArray(modes) || modes.length === 0) {
    clearNode(hostEl)
    hostEl.classList?.add?.('hidden')
    return null
  }

  const effectiveId =
    (selectedId && modes.some((m) => m.id === selectedId) ? selectedId : null) ||
    resolveDefaultWorkModeId(modes)

  clearNode(hostEl)
  hostEl.classList?.remove?.('hidden')

  const section = el(doc, 'section', `wm-selector${compact ? ' is-compact' : ''}`)
  section.dataset.testid = 'work-mode-selector'
  section.setAttribute('aria-label', '工作模式选择')

  const head = el(doc, 'div', 'wm-selector-head')
  head.appendChild(el(doc, 'span', 'wm-selector-label', '工作模式'))
  head.appendChild(el(doc, 'span', 'wm-selector-hint', '创建后也可随时在对话中切换'))
  section.appendChild(head)

  const grid = el(doc, 'div', 'wm-card-grid')
  grid.setAttribute('role', 'radiogroup')
  grid.setAttribute('aria-label', '选择工作模式')

  for (const mode of modes) {
    const isSelected = mode.id === effectiveId
    const cost = getWorkModeCostMeta(mode.costTier)
    const policyLabel = getWorkModePolicyLabel(mode.policyHint)

    const card = el(doc, 'button', `wm-card${isSelected ? ' is-selected' : ''}`)
    card.type = 'button'
    card.disabled = Boolean(disabled)
    card.setAttribute('role', 'radio')
    card.setAttribute('aria-checked', String(isSelected))
    card.dataset.workModeId = mode.id
    card.dataset.testid = `work-mode-card-${mode.id}`

    const top = el(doc, 'span', 'wm-card-top')
    top.appendChild(el(doc, 'span', 'wm-card-title', mode.title))

    const badges = el(doc, 'span', 'wm-card-badges')
    if (policyLabel) {
      badges.appendChild(el(doc, 'span', 'wm-policy-pill', policyLabel))
    }
    badges.appendChild(el(doc, 'span', `wm-cost-pill is-${cost.tone}`, cost.label))
    top.appendChild(badges)
    card.appendChild(top)

    if (mode.subtitle) {
      card.appendChild(el(doc, 'span', 'wm-card-sub', mode.subtitle))
    }

    card.addEventListener('click', () => {
      if (disabled) return
      onSelect?.(mode)
    })
    grid.appendChild(card)
  }

  section.appendChild(grid)
  hostEl.appendChild(section)
  return section
}

export function createWorkModeSwitcherController({
  hostEl,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  getModes = () => [],
  getActiveModeId = () => null,
  isDisabled = () => false,
  onSelectMode = null,
  idPrefix = 'wm',
} = {}) {
  if (!hostEl || !doc) {
    return { sync: () => {}, close: () => {}, isOpen: () => false, destroy: () => {} }
  }

  let open = false
  let saving = false
  let wrapEl = null
  let triggerBtn = null
  let popoverEl = null
  let lastRenderSig = ''

  function onDocPointerDown(e) {
    if (!open || !wrapEl) return
    const target = e?.target
    if (target && typeof wrapEl.contains === 'function' && wrapEl.contains(target)) return
    close({ restoreFocus: false })
  }

  function onDocKeyDown(e) {
    if (!open) return
    if (e?.key === 'Escape') {
      e.preventDefault?.()
      e.stopPropagation?.()
      close({ restoreFocus: true })
    }
  }

  function detachGlobalListeners() {
    doc.removeEventListener?.('pointerdown', onDocPointerDown, true)
    doc.removeEventListener?.('keydown', onDocKeyDown, true)
  }

  function attachGlobalListeners() {
    detachGlobalListeners()
    doc.addEventListener?.('pointerdown', onDocPointerDown, true)
    doc.addEventListener?.('keydown', onDocKeyDown, true)
  }

  function close({ restoreFocus = false } = {}) {
    if (!open) return
    open = false
    detachGlobalListeners()
    render(true)
    if (restoreFocus && typeof triggerBtn?.focus === 'function') {
      triggerBtn.focus()
    }
  }

  async function handleChoose(mode) {
    if (!mode || saving || isDisabled()) return
    const currentId = getActiveModeId()
    close({ restoreFocus: true })
    if (mode.id === currentId) return
    saving = true
    render(true)
    try {
      await onSelectMode?.(mode)
    } finally {
      saving = false
      render(true)
    }
  }

  function render(force = false) {
    const modes = getModes() || []
    if (!Array.isArray(modes) || modes.length === 0) {
      if (open) {
        open = false
        detachGlobalListeners()
      }
      if (lastRenderSig !== '__empty__' || force) {
        lastRenderSig = '__empty__'
        clearNode(hostEl)
        hostEl.classList?.add?.('hidden')
        wrapEl = null
        triggerBtn = null
        popoverEl = null
      }
      return
    }

    const activeId = getActiveModeId() || resolveDefaultWorkModeId(modes)
    const activeMode = modes.find((m) => m.id === activeId) || modes[0]
    const disabled = Boolean(isDisabled()) || saving
    const modeSig = modes.map((m) => `${m.id}:${m.title}:${m.costTier}:${m.policyHint}`).join(',')
    const sig = `${modeSig}|${activeMode.id}|${open ? 1 : 0}|${disabled ? 1 : 0}|${saving ? 1 : 0}`
    if (!force && sig === lastRenderSig) return
    lastRenderSig = sig

    hostEl.classList?.remove?.('hidden')
    clearNode(hostEl)

    wrapEl = el(doc, 'div', `wm-switcher${open ? ' is-open' : ''}`)
    wrapEl.dataset.testid = 'work-mode-switcher'

    const cost = getWorkModeCostMeta(activeMode.costTier)
    const policyLabel = getWorkModePolicyLabel(activeMode.policyHint)

    triggerBtn = el(doc, 'button', `wm-switcher-pill is-${cost.tone}${open ? ' is-open' : ''}`)
    triggerBtn.id = `${idPrefix}-work-mode-pill`
    triggerBtn.type = 'button'
    triggerBtn.disabled = disabled
    triggerBtn.dataset.testid = 'work-mode-switcher-pill'
    triggerBtn.dataset.activeWorkMode = activeMode.id
    triggerBtn.setAttribute('aria-haspopup', 'listbox')
    triggerBtn.setAttribute('aria-expanded', String(open))
    triggerBtn.setAttribute('aria-label', `当前工作模式：${activeMode.title}，点击切换`)
    triggerBtn.title = activeMode.subtitle
      ? `${activeMode.title} · ${activeMode.subtitle}`
      : activeMode.title

    const dot = el(doc, 'span', `wm-dot is-${cost.tone}`)
    dot.setAttribute('aria-hidden', 'true')
    triggerBtn.appendChild(dot)
    triggerBtn.appendChild(
      el(doc, 'span', 'wm-pill-label', saving ? '切换中…' : activeMode.title),
    )
    if (policyLabel && !saving) {
      triggerBtn.appendChild(el(doc, 'span', 'wm-pill-policy', policyLabel))
    }
    const caret = el(doc, 'span', 'wm-pill-caret', '▾')
    caret.setAttribute('aria-hidden', 'true')
    triggerBtn.appendChild(caret)

    triggerBtn.addEventListener('click', (e) => {
      e?.stopPropagation?.()
      if (disabled) return
      open = !open
      if (open) attachGlobalListeners()
      else detachGlobalListeners()
      render(true)
    })

    wrapEl.appendChild(triggerBtn)

    if (open) {
      popoverEl = el(doc, 'div', 'wm-switcher-popover')
      popoverEl.setAttribute('role', 'listbox')
      popoverEl.setAttribute('aria-label', '切换工作模式')
      popoverEl.dataset.testid = 'work-mode-popover'

      const head = el(doc, 'div', 'wm-pop-head')
      head.appendChild(el(doc, 'span', 'wm-pop-title', '切换工作模式'))
      head.appendChild(el(doc, 'span', 'wm-pop-sub', '实时生效于下一轮对话'))
      popoverEl.appendChild(head)

      for (const mode of modes) {
        const isCurrent = mode.id === activeMode.id
        const optCost = getWorkModeCostMeta(mode.costTier)
        const optPolicy = getWorkModePolicyLabel(mode.policyHint)

        const optBtn = el(doc, 'button', `wm-option${isCurrent ? ' is-active' : ''}`)
        optBtn.type = 'button'
        optBtn.setAttribute('role', 'option')
        optBtn.setAttribute('aria-selected', String(isCurrent))
        optBtn.dataset.workModeId = mode.id
        optBtn.dataset.testid = `work-mode-option-${mode.id}`

        const rowTop = el(doc, 'span', 'wm-opt-top')
        const titleWrap = el(doc, 'span', 'wm-opt-title-wrap')
        titleWrap.appendChild(el(doc, 'span', 'wm-opt-title', mode.title))
        if (optPolicy) titleWrap.appendChild(el(doc, 'span', 'wm-policy-pill', optPolicy))
        rowTop.appendChild(titleWrap)

        const right = el(doc, 'span', 'wm-opt-right')
        right.appendChild(el(doc, 'span', `wm-cost-pill is-${optCost.tone}`, optCost.label))
        if (isCurrent) {
          const check = el(doc, 'span', 'wm-opt-check', '✓')
          check.setAttribute('aria-hidden', 'true')
          right.appendChild(check)
        }
        rowTop.appendChild(right)
        optBtn.appendChild(rowTop)

        if (mode.subtitle) {
          optBtn.appendChild(el(doc, 'span', 'wm-opt-sub', mode.subtitle))
        }

        optBtn.addEventListener('click', (e) => {
          e?.stopPropagation?.()
          void handleChoose(mode)
        })
        popoverEl.appendChild(optBtn)
      }

      wrapEl.appendChild(popoverEl)
    } else {
      popoverEl = null
    }

    hostEl.appendChild(wrapEl)
  }

  render(true)

  return {
    sync: () => render(false),
    close,
    isOpen: () => open,
    destroy: () => {
      open = false
      detachGlobalListeners()
      clearNode(hostEl)
      lastRenderSig = ''
      wrapEl = null
      triggerBtn = null
      popoverEl = null
    },
  }
}
