// S2-D Process Rail Renderer
// Manages in-place process rows, settled-compact one-line rails, smooth height collapse, and live rail anchoring.

import {
  createS2dProcessRow,
  formatSettledTurnCompactSummary,
  normalizeTurnTraceStats,
  patchS2dProcessRow,
} from '../../kit/elements/cli-activity-stream.js'
import { createEl } from './dom-svg.js'
import {
  parseTimestampMs,
  processRowRenderSig,
  reconcileChildren,
  settledCompactSignature,
} from './s2d-sync-helpers.js'

function measureRailHeight(el, fallback) {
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

export function createRailRenderer({
  doc,
  onCanvasFocus,
  processNodesById,
  processRowSigById,
  compactedRailCache,
}) {
  const railNodesByKey = new Map() // railKey -> HTMLElement (.v5-s2d-rail-wrap)
  const settledCompactByRailKey = new Map() // railKey -> { lineEl, ringEl, txtEl, sepEl, docBtn, focusPayload, sig }
  const collapseTimersByRailKey = new Map() // railKey -> timeoutId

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

  function buildSettledCompactChildren(railKey, compactSummary, rowOpts, onBeforeMutate = null) {
    const out = []
    if (compactSummary.text || compactSummary.focusRow) {
      const nextSig = settledCompactSignature(compactSummary)
      let cached = settledCompactByRailKey.get(railKey)
      if (!cached) {
        onBeforeMutate?.()
        const lineEl = createEl(doc, 'div', 'v5-p-settled-line')
        const ringEl = createEl(doc, 'span', 'v5-g-ring')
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
            cached.txtEl = createEl(doc, 'span', 'v5-p-settled-txt', compactSummary.text)
          } else if (cached.txtEl.textContent !== compactSummary.text) {
            cached.txtEl.textContent = compactSummary.text
          }
          lineKids.push(cached.txtEl)
        }

        if (compactSummary.focusRow) {
          const fRow = compactSummary.focusRow
          const sepText = compactSummary.text ? '· 已打开' : '已打开'
          if (!cached.sepEl) {
            cached.sepEl = createEl(doc, 'span', 'v5-p-settled-sep', sepText)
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
            const docBtn = createEl(doc, 'button', 'v5-p-doc-link', docLabel)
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

  // Capture pre-settle rendered height of any expanded rail BEFORE `liveAnchorCtrl.remove()` mutates
  // its children, so settle-collapse starts from the exact previous visual height (zero snap!).
  function capturePreSettleHeights() {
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
    return preSettleHeightByRailEl
  }

  function renderRailSegment({
    seg,
    turn,
    turnEl,
    isLatestTurn,
    displayRows,
    isLiveRail,
    preSettleHeightByRailEl,
    rowOpts,
    activeRailKeys,
    activeProcessIds,
    liveAnchorCtrl,
    turnStartedAt,
    foldedActiveStep,
    activeStats,
    trailingTraceStats,
    activeHeadline,
    turnHealth = null,
    nowMs,
    markBeforeDomMutation,
    reconcileTracked,
  }) {
    if (displayRows.length === 0 && !isLiveRail) return null

    activeRailKeys.add(seg.key)
    let railEl = railNodesByKey.get(seg.key)
    // Reuse existing `live-anchor-rail:*` DOM element when promoting to `trace:<id>`
    // within the same turn so `liveAnchor.el` is NEVER reparented (0 animation reset!).
    const anchorParent = isLiveRail ? liveAnchorCtrl.getParentNode() : null
    if (!railEl && isLiveRail && anchorParent) {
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
      railEl = createEl(doc, 'div', 'v5-s2d-rail-wrap')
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
          measureRailHeight(railEl, Math.max(44, Math.max(2, railEl.childNodes.length) * 22))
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
        const compactH = measureRailHeight(railEl, compact.failedRows.length > 0 ? 54 : 18)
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
          explicitStartMs ?? liveAnchorCtrl.getStartedAtMs() ?? stepStartMs ?? nowMs
        const resolvedStats = normalizeTurnTraceStats(activeStats || trailingTraceStats)
        if (!liveAnchorCtrl.hasAnchor()) markBeforeDomMutation()
        const anchorEl = liveAnchorCtrl.update({
          startedAtMs: anchorStartMs,
          activeStep: foldedActiveStep,
          activeStats: resolvedStats,
          activeHeadline,
          lastServerHeartbeatAtMs: turnHealth?.lastServerHeartbeatAtMs ?? null,
          executorOnline: turnHealth ? turnHealth.executorOnline !== false : true,
          lastConfirmedStep: turnHealth?.lastConfirmedStep || '',
          nowMs,
        })
        desiredRowEls.push(anchorEl)
      }

      reconcileTracked(railEl, desiredRowEls)
    }

    return railEl
  }

  function clearCollapseTimers() {
    for (const tid of collapseTimersByRailKey.values()) {
      clearTimeout(tid)
    }
    collapseTimersByRailKey.clear()
  }

  function clearSettledCompact() {
    settledCompactByRailKey.clear()
  }

  function prune(activeRailKeys, activeProcessIds) {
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
  }

  function reset() {
    clearCollapseTimers()
    railNodesByKey.clear()
    settledCompactByRailKey.clear()
  }

  return {
    ensureProcessRowElement,
    buildSettledCompactChildren,
    capturePreSettleHeights,
    renderRailSegment,
    prune,
    clearCollapseTimers,
    clearSettledCompact,
    reset,
  }
}
