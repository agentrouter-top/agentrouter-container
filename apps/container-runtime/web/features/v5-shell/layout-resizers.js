// Draggable Split-Pane Width Resizers for XuZhang V5 (`v5-shell` / `v5-integration`).
// - Resizer 1 (`#v5-rail-resizer`): Left Directory Rail <-> Center Canvas ([168px, 420px], default 280px / 240px <=1340px)
// - Resizer 2 (`#v5-main-resizer`): Left Canvas Workspace <-> Right Chat Column ([30%, 56%], default 40%)
// Persists cleanly in localStorage (`xuzhang_v5_layout_widths_v1`), uses pointer capture for 60fps dragging,
// supports double-click reset, and dispatches rAF-throttled `resize` events so Rigid A4 & PDF viewers re-fit.

import { h, resolveDoc, resolveWin } from './dom-utils.js'

export const LAYOUT_WIDTHS_STORAGE_KEY = 'xuzhang_v5_layout_widths_v1'
export const RAIL_MIN_PX = 168
export const RAIL_MAX_PX = 420
export const RAIL_DEFAULT_PX = 280
export const RAIL_COMPACT_PX = 240
export const RIGHT_COL_MIN_PCT = 30
export const RIGHT_COL_MAX_PCT = 56
export const RIGHT_COL_DEFAULT_PCT = 40

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val))
}

function roundPct(val) {
  return Math.round(val * 10) / 10
}

function resolveStorage(win) {
  try {
    if (win && win.localStorage) return win.localStorage
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    // Ignore storage access errors in restricted contexts
  }
  return null
}

export function readStoredLayoutWidths(win = null) {
  const store = resolveStorage(win)
  if (!store) return { railWidthPx: null, rightColPct: null }
  try {
    const raw = store.getItem(LAYOUT_WIDTHS_STORAGE_KEY)
    if (!raw) return { railWidthPx: null, rightColPct: null }
    const parsed = JSON.parse(raw)
    const railNum = Number(parsed?.railWidthPx)
    const pctNum = Number(parsed?.rightColPct)
    return {
      railWidthPx:
        parsed?.railWidthPx !== null && parsed?.railWidthPx !== undefined && Number.isFinite(railNum)
          ? clamp(Math.round(railNum), RAIL_MIN_PX, RAIL_MAX_PX)
          : null,
      rightColPct:
        parsed?.rightColPct !== null && parsed?.rightColPct !== undefined && Number.isFinite(pctNum)
          ? clamp(roundPct(pctNum), RIGHT_COL_MIN_PCT, RIGHT_COL_MAX_PCT)
          : null,
    }
  } catch {
    return { railWidthPx: null, rightColPct: null }
  }
}

export function writeStoredLayoutWidths(next, win = null) {
  const store = resolveStorage(win)
  if (!store) return false
  try {
    const payload = {
      railWidthPx:
        next?.railWidthPx !== null && next?.railWidthPx !== undefined && Number.isFinite(Number(next.railWidthPx))
          ? clamp(Math.round(Number(next.railWidthPx)), RAIL_MIN_PX, RAIL_MAX_PX)
          : null,
      rightColPct:
        next?.rightColPct !== null && next?.rightColPct !== undefined && Number.isFinite(Number(next.rightColPct))
          ? clamp(roundPct(Number(next.rightColPct)), RIGHT_COL_MIN_PCT, RIGHT_COL_MAX_PCT)
          : null,
    }
    store.setItem(LAYOUT_WIDTHS_STORAGE_KEY, JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

function setCssVar(el, name, value) {
  if (!el?.style) return
  if (value === null || value === undefined || value === '') {
    if (typeof el.style.removeProperty === 'function') {
      el.style.removeProperty(name)
    } else {
      delete el.style[name]
    }
    return
  }
  if (typeof el.style.setProperty === 'function') {
    el.style.setProperty(name, String(value))
  } else {
    el.style[name] = String(value)
  }
}

export function createV5LayoutResizersController({
  doc = null,
  win = null,
  mountsContainerEl = null,
  canvasBodyEl = null,
  railHostEl = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const getMountsEl = () => mountsContainerEl || getDoc()?.getElementById?.('v5-workroom-mounts') || null
  const getCanvasBodyEl = () => canvasBodyEl || getDoc()?.getElementById?.('v5-shell-canvas-body') || null
  const getRailHostEl = () => railHostEl || getDoc()?.getElementById?.('v5-shell-rail-host') || null

  let railResizerEl = null
  let mainResizerEl = null
  let widths = readStoredLayoutWidths(getWin())
  let resizeRafId = null
  let activeDrag = null
  let lastHandledEvent = null

  function dispatchWindowResizeNow() {
    const w = getWin()
    if (!w || typeof w.dispatchEvent !== 'function') return
    try {
      const evt = typeof Event === 'function' ? new Event('resize') : { type: 'resize' }
      w.dispatchEvent(evt)
    } catch {
      try {
        w.dispatchEvent({ type: 'resize' })
      } catch {
        // ignore
      }
    }
  }

  function scheduleWindowResize() {
    const w = getWin()
    const raf = w?.requestAnimationFrame || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
    if (!raf) {
      dispatchWindowResizeNow()
      return
    }
    if (resizeRafId !== null) return
    resizeRafId = raf(() => {
      resizeRafId = null
      dispatchWindowResizeNow()
    })
  }

  function cancelScheduledResize() {
    if (resizeRafId === null) return
    const w = getWin()
    const cancelRaf =
      w?.cancelAnimationFrame || (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
    if (cancelRaf) cancelRaf(resizeRafId)
    resizeRafId = null
  }

  function applyRailWidth(px) {
    const mounts = getMountsEl()
    const body = getCanvasBodyEl()
    if (px === null || px === undefined) {
      widths.railWidthPx = null
      setCssVar(mounts, '--v5-rail-w', null)
      setCssVar(body, '--v5-rail-w', null)
      if (railResizerEl) {
        railResizerEl.setAttribute('aria-valuenow', String(getDefaultRailWidth()))
      }
      return null
    }
    const clamped = clamp(Math.round(Number(px)), RAIL_MIN_PX, RAIL_MAX_PX)
    widths.railWidthPx = clamped
    setCssVar(mounts, '--v5-rail-w', `${clamped}px`)
    setCssVar(body, '--v5-rail-w', `${clamped}px`)
    if (railResizerEl) {
      railResizerEl.setAttribute('aria-valuenow', String(clamped))
    }
    return clamped
  }

  function applyRightColPct(pct) {
    const mounts = getMountsEl()
    if (pct === null || pct === undefined) {
      widths.rightColPct = null
      setCssVar(mounts, '--v5-right-col-pct', null)
      if (mainResizerEl) {
        mainResizerEl.setAttribute('aria-valuenow', String(RIGHT_COL_DEFAULT_PCT))
      }
      return null
    }
    const clamped = clamp(roundPct(Number(pct)), RIGHT_COL_MIN_PCT, RIGHT_COL_MAX_PCT)
    widths.rightColPct = clamped
    setCssVar(mounts, '--v5-right-col-pct', `${clamped}%`)
    if (mainResizerEl) {
      mainResizerEl.setAttribute('aria-valuenow', String(clamped))
    }
    return clamped
  }

  function getDefaultRailWidth() {
    const w = getWin()
    const vw = Number(w?.innerWidth || 1440)
    return vw <= 1340 ? RAIL_COMPACT_PX : RAIL_DEFAULT_PX
  }

  function setResizingVisualState(handleEl, active) {
    const d = getDoc()
    handleEl?.classList?.toggle?.('is-dragging', active)
    getCanvasBodyEl()?.classList?.toggle?.('is-resizing', active)
    getMountsEl()?.classList?.toggle?.('is-resizing', active)
    d?.body?.classList?.toggle?.('v5-is-resizing', active)
  }

  function handleDragMove(e) {
    if (!activeDrag || e === lastHandledEvent) return
    lastHandledEvent = e
    const clientX = Number(e?.clientX)
    if (!Number.isFinite(clientX)) return

    if (activeDrag.kind === 'rail') {
      const nextPx = activeDrag.startVal + (clientX - activeDrag.startX)
      applyRailWidth(nextPx)
      scheduleWindowResize()
    } else if (activeDrag.kind === 'main') {
      const containerW = Math.max(320, activeDrag.containerWidth)
      const deltaPct = ((activeDrag.startX - clientX) / containerW) * 100
      applyRightColPct(activeDrag.startVal + deltaPct)
      scheduleWindowResize()
    }
  }

  function endActiveDrag(e) {
    if (!activeDrag) return
    if (e && e === lastHandledEvent) return
    if (e) lastHandledEvent = e
    const { handleEl, pointerId } = activeDrag
    activeDrag = null

    const w = getWin()
    handleEl?.removeEventListener?.('pointermove', handleDragMove)
    handleEl?.removeEventListener?.('pointerup', endActiveDrag)
    handleEl?.removeEventListener?.('pointercancel', endActiveDrag)
    w?.removeEventListener?.('pointermove', handleDragMove)
    w?.removeEventListener?.('pointerup', endActiveDrag)
    w?.removeEventListener?.('pointercancel', endActiveDrag)

    if (pointerId !== null && pointerId !== undefined) {
      try {
        handleEl?.releasePointerCapture?.(pointerId)
      } catch {
        // ignore if capture already released
      }
    }

    setResizingVisualState(handleEl, false)
    writeStoredLayoutWidths(widths, w)
    cancelScheduledResize()
    dispatchWindowResizeNow()
  }

  function startDrag(kind, handleEl, e) {
    if (e && typeof e.button === 'number' && e.button !== 0) return
    e?.preventDefault?.()
    e?.stopPropagation?.()
    if (activeDrag) endActiveDrag(null)

    const w = getWin()
    const startX = Number(e?.clientX ?? 0)
    const pointerId = e?.pointerId ?? null

    let startVal
    let containerWidth = Number(w?.innerWidth || 1440)
    if (kind === 'rail') {
      const railRectW = Number(getRailHostEl()?.getBoundingClientRect?.()?.width || 0)
      startVal =
        widths.railWidthPx !== null
          ? widths.railWidthPx
          : railRectW >= RAIL_MIN_PX && railRectW <= RAIL_MAX_PX
            ? Math.round(railRectW)
            : getDefaultRailWidth()
    } else {
      const mountsRectW = Number(getMountsEl()?.getBoundingClientRect?.()?.width || 0)
      if (mountsRectW > 320) containerWidth = mountsRectW
      startVal = widths.rightColPct !== null ? widths.rightColPct : RIGHT_COL_DEFAULT_PCT
    }

    activeDrag = { kind, handleEl, pointerId, startX, startVal, containerWidth }
    lastHandledEvent = null

    if (pointerId !== null && pointerId !== undefined) {
      try {
        handleEl?.setPointerCapture?.(pointerId)
      } catch {
        // synthetic tests without pointer capture still work via listeners
      }
    }

    setResizingVisualState(handleEl, true)
    handleEl?.addEventListener?.('pointermove', handleDragMove)
    handleEl?.addEventListener?.('pointerup', endActiveDrag)
    handleEl?.addEventListener?.('pointercancel', endActiveDrag)
    w?.addEventListener?.('pointermove', handleDragMove)
    w?.addEventListener?.('pointerup', endActiveDrag)
    w?.addEventListener?.('pointercancel', endActiveDrag)
  }

  function resetRailWidth() {
    applyRailWidth(null)
    writeStoredLayoutWidths(widths, getWin())
    cancelScheduledResize()
    dispatchWindowResizeNow()
  }

  function resetMainWidth() {
    applyRightColPct(null)
    writeStoredLayoutWidths(widths, getWin())
    cancelScheduledResize()
    dispatchWindowResizeNow()
  }

  function handleRailKeydown(e) {
    const key = e?.key
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault?.()
      const cur = widths.railWidthPx !== null ? widths.railWidthPx : getDefaultRailWidth()
      applyRailWidth(cur + (key === 'ArrowRight' ? 12 : -12))
      writeStoredLayoutWidths(widths, getWin())
      dispatchWindowResizeNow()
    } else if (key === 'Home' || key === 'Enter') {
      e.preventDefault?.()
      resetRailWidth()
    }
  }

  function handleMainKeydown(e) {
    const key = e?.key
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault?.()
      const cur = widths.rightColPct !== null ? widths.rightColPct : RIGHT_COL_DEFAULT_PCT
      // Moving divider left increases right column %; moving right decreases right column %
      applyRightColPct(cur + (key === 'ArrowLeft' ? 2 : -2))
      writeStoredLayoutWidths(widths, getWin())
      dispatchWindowResizeNow()
    } else if (key === 'Home' || key === 'Enter') {
      e.preventDefault?.()
      resetMainWidth()
    }
  }

  function ensureHandles() {
    const d = getDoc()
    if (!d) return false

    const body = getCanvasBodyEl()
    const centerAnchor =
      d.getElementById?.('v5-shell-center-island') || d.getElementById?.('v5-shell-main-viewport')
    if (body) {
      if (!railResizerEl) {
        railResizerEl = d.getElementById?.('v5-rail-resizer') || null
      }
      if (!railResizerEl) {
        railResizerEl = h(
          'div',
          {
            id: 'v5-rail-resizer',
            class: 'v5-split-resizer is-rail-resizer',
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': '拖动调整目录树宽度（双击恢复默认）',
            'aria-valuemin': String(RAIL_MIN_PX),
            'aria-valuemax': String(RAIL_MAX_PX),
            'aria-valuenow': String(widths.railWidthPx ?? getDefaultRailWidth()),
            tabindex: '0',
            title: '拖动调整目录栏宽度 · 双击恢复默认',
            on: {
              pointerdown: (e) => startDrag('rail', railResizerEl, e),
              dblclick: (e) => {
                e?.preventDefault?.()
                resetRailWidth()
              },
              keydown: handleRailKeydown,
            },
          },
          [h('span', { class: 'v5-split-resizer-bar', 'aria-hidden': 'true' }, [], d)],
          d,
        )
      }
      if (railResizerEl && railResizerEl.parentNode !== body) {
        if (centerAnchor && centerAnchor.parentNode === body && typeof body.insertBefore === 'function') {
          body.insertBefore(railResizerEl, centerAnchor)
        } else {
          body.appendChild(railResizerEl)
        }
      }
    }

    const mounts = getMountsEl()
    if (mounts) {
      if (!mainResizerEl) {
        mainResizerEl = d.getElementById?.('v5-main-resizer') || null
      }
      if (!mainResizerEl) {
        mainResizerEl = h(
          'div',
          {
            id: 'v5-main-resizer',
            class: 'v5-split-resizer is-main-resizer',
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': '拖动调整左侧工作区与右侧对话栏宽度（双击恢复 60% / 40%）',
            'aria-valuemin': String(RIGHT_COL_MIN_PCT),
            'aria-valuemax': String(RIGHT_COL_MAX_PCT),
            'aria-valuenow': String(widths.rightColPct ?? RIGHT_COL_DEFAULT_PCT),
            tabindex: '0',
            title: '拖动调整左右栏比例 · 双击恢复 60% / 40%',
            on: {
              pointerdown: (e) => startDrag('main', mainResizerEl, e),
              dblclick: (e) => {
                e?.preventDefault?.()
                resetMainWidth()
              },
              keydown: handleMainKeydown,
            },
          },
          [h('span', { class: 'v5-split-resizer-bar', 'aria-hidden': 'true' }, [], d)],
          d,
        )
      }
      if (mainResizerEl && mainResizerEl.parentNode !== mounts) {
        mounts.appendChild(mainResizerEl)
      }
    }

    return true
  }

  function applyStoredWidths() {
    widths = readStoredLayoutWidths(getWin())
    if (widths.railWidthPx !== null) {
      applyRailWidth(widths.railWidthPx)
    }
    if (widths.rightColPct !== null) {
      applyRightColPct(widths.rightColPct)
    }
  }

  function mount() {
    ensureHandles()
    applyStoredWidths()
    return controller
  }

  function destroy() {
    if (activeDrag) endActiveDrag(null)
    cancelScheduledResize()
    railResizerEl?.remove?.()
    mainResizerEl?.remove?.()
    railResizerEl = null
    mainResizerEl = null
  }

  const controller = {
    mount,
    sync: () => ensureHandles(),
    destroy,
    applyRailWidth,
    applyRightColPct,
    resetRailWidth,
    resetMainWidth,
    getWidths: () => ({ ...widths }),
    getRailResizerEl: () => railResizerEl,
    getMainResizerEl: () => mainResizerEl,
  }

  return controller
}
