// Anchored Porcelain Micro-Confirmation Popover (246px / 186px compact).
// Replaces every native browser confirm dialog and center-screen destructive modal.
// Solid #FFFFFF porcelain surface with 8x8 rotated caret — no glass blur effects.

import { clearEl, h, resolveDoc, resolveWin } from './dom-utils.js'

export function createConfirmPopoverController({ mountEl = null, doc = null, win = null } = {}) {
  let activePopover = null
  let activeAnchor = null
  let activeOnCancel = null
  let busy = false

  function getDoc() {
    return resolveDoc(doc)
  }

  function getWin() {
    return resolveWin(win)
  }

  function resolveMountHost() {
    if (mountEl) return mountEl
    const d = getDoc()
    return d?.getElementById?.('v5-shell-confirm-popover-mount') || d?.body || null
  }

  function cleanupListeners() {
    const d = getDoc()
    if (!d) return
    d.removeEventListener('keydown', handleKeydown, true)
    d.removeEventListener('mousedown', handleOutsidePointer, true)
    d.removeEventListener('click', handleOutsidePointer, true)
  }

  function close({ restoreFocus = false, invokeCancel = false } = {}) {
    cleanupListeners()
    const prevAnchor = activeAnchor
    const onCancel = activeOnCancel
    if (activeAnchor?.classList) {
      activeAnchor.classList.remove('is-open')
      activeAnchor.setAttribute?.('aria-expanded', 'false')
    }
    if (activePopover?.parentNode) {
      activePopover.remove?.()
    }
    const host = resolveMountHost()
    if (host && host.id === 'v5-shell-confirm-popover-mount') {
      clearEl(host)
    }
    activePopover = null
    activeAnchor = null
    activeOnCancel = null
    busy = false
    if (invokeCancel && typeof onCancel === 'function') {
      onCancel()
    }
    if (restoreFocus && prevAnchor && typeof prevAnchor.focus === 'function') {
      prevAnchor.focus()
    }
  }

  function handleKeydown(e) {
    if (e.key === 'Escape' && activePopover && !busy) {
      e.preventDefault?.()
      e.stopPropagation?.()
      close({ restoreFocus: true, invokeCancel: true })
    }
  }

  function handleOutsidePointer(e) {
    if (!activePopover || busy) return
    const target = e.target
    if (activePopover.contains?.(target)) return
    if (activeAnchor && activeAnchor.contains?.(target)) return
    close({ restoreFocus: false, invokeCancel: true })
  }

  function positionPopover(popoverEl, anchorEl, { widthPx, align }) {
    const w = getWin()
    const rect =
      anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
        ? anchorEl.getBoundingClientRect()
        : null
    if (!rect || (!rect.width && !rect.height && !rect.top && !rect.left)) {
      return
    }
    const viewportW = Number(w?.innerWidth) || 1440
    const viewportH = Number(w?.innerHeight) || 900
    const gap = 8
    const approxHeight = 132
    let top = rect.bottom + gap
    let placedAbove = false
    if (top + approxHeight > viewportH - 12 && rect.top - approxHeight - gap > 12) {
      top = Math.max(12, rect.top - approxHeight - gap)
      placedAbove = true
    }

    let left
    if (align === 'left') {
      left = Math.max(12, Math.min(viewportW - widthPx - 12, rect.left))
    } else {
      left = Math.max(12, Math.min(viewportW - widthPx - 12, rect.right - widthPx + 4))
    }

    popoverEl.style.position = 'fixed'
    popoverEl.style.top = `${Math.round(top)}px`
    popoverEl.style.left = `${Math.round(left)}px`
    popoverEl.style.right = 'auto'
    popoverEl.classList.toggle('is-placed-above', placedAbove)
  }

  function open({
    anchorEl = null,
    title = '确认操作？',
    description = '',
    confirmLabel = '确认',
    cancelLabel = '取消',
    tone = 'danger', // 'danger' | 'safe'
    align = 'right', // 'right' | 'left'
    compact = false,
    onConfirm = null,
    onCancel = null,
  } = {}) {
    const d = getDoc()
    const host = resolveMountHost()
    if (!d || !host) return null

    if (activeAnchor && anchorEl && activeAnchor === anchorEl) {
      close({ restoreFocus: false, invokeCancel: true })
      return null
    }

    close({ restoreFocus: false, invokeCancel: false })

    const widthPx = compact ? 186 : 246
    const confirmBtn = h(
      'button',
      {
        type: 'button',
        class: tone === 'safe' ? 'v5-cp-confirm-safe' : 'v5-cp-confirm-danger',
        text: confirmLabel,
      },
      [],
      d,
    )
    const cancelBtn = h(
      'button',
      {
        type: 'button',
        class: 'v5-cp-cancel',
        text: cancelLabel,
        on: {
          click: () => {
            if (!busy) close({ restoreFocus: true, invokeCancel: true })
          },
        },
      },
      [],
      d,
    )

    confirmBtn.addEventListener('click', async () => {
      if (busy) return
      busy = true
      confirmBtn.disabled = true
      cancelBtn.disabled = true
      const prevLabel = confirmBtn.textContent
      confirmBtn.textContent = '处理中…'
      try {
        if (typeof onConfirm === 'function') {
          await onConfirm()
        }
        close({ restoreFocus: false, invokeCancel: false })
      } catch {
        busy = false
        confirmBtn.disabled = false
        cancelBtn.disabled = false
        confirmBtn.textContent = prevLabel
      }
    })

    const classes = [
      'v5-confirm-popover',
      align === 'left' ? 'is-left-anchored' : 'is-right-anchored',
      compact ? 'is-compact' : '',
    ]
      .filter(Boolean)
      .join(' ')

    const popoverEl = h(
      'div',
      {
        id: 'v5-active-confirm-popover',
        class: classes,
        role: 'dialog',
        'aria-label': title,
        dataset: { tone },
      },
      [
        h('p', { class: 'v5-cp-title', text: title }, [], d),
        description ? h('p', { class: 'v5-cp-desc', text: description }, [], d) : null,
        h('div', { class: 'v5-cp-actions' }, [cancelBtn, confirmBtn], d),
      ],
      d,
    )

    clearEl(host)
    host.appendChild(popoverEl)
    positionPopover(popoverEl, anchorEl, { widthPx, align })

    if (anchorEl?.classList) {
      anchorEl.classList.add('is-open')
      anchorEl.setAttribute?.('aria-expanded', 'true')
    }

    activePopover = popoverEl
    activeAnchor = anchorEl
    activeOnCancel = onCancel

    d.addEventListener('keydown', handleKeydown, true)
    d.addEventListener('mousedown', handleOutsidePointer, true)
    return popoverEl
  }

  return {
    open,
    close,
    isOpen: () => Boolean(activePopover),
    getElement: () => activePopover,
    destroy: () => close({ restoreFocus: false, invokeCancel: false }),
  }
}
