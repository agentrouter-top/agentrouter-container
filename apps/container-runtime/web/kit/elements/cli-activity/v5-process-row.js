// Non-expandable S2-D process row DOM builder and in-place patcher (strictly safe DOM APIs).

import { formatProcessDuration, SVG_NS } from './sanitize-and-format.js'
import { decodeV5ProcessEvent } from './v5-process-decode.js'

function buildSpinArcGlyph(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'v5-spin-svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const bg = doc.createElementNS(SVG_NS, 'circle')
  bg.setAttribute('cx', '8')
  bg.setAttribute('cy', '8')
  bg.setAttribute('r', '5.5')
  bg.setAttribute('fill', 'none')
  bg.setAttribute('stroke', 'rgba(91,77,150,0.20)')
  bg.setAttribute('stroke-width', '1.7')
  const arc = doc.createElementNS(SVG_NS, 'path')
  arc.setAttribute('d', 'M8 2.5A5.5 5.5 0 0 1 13.5 8')
  arc.setAttribute('fill', 'none')
  arc.setAttribute('stroke', '#5B4D96')
  arc.setAttribute('stroke-width', '1.7')
  arc.setAttribute('stroke-linecap', 'round')
  svg.appendChild(bg)
  svg.appendChild(arc)
  return svg
}

function buildProcessGlyph(doc, kind, status) {
  const wrap = doc.createElement('span')
  wrap.className = 'v5-p-glyph'
  wrap.setAttribute('aria-hidden', 'true')
  if (status === 'running') {
    wrap.appendChild(buildSpinArcGlyph(doc))
    return wrap
  }
  if (status === 'waiting') {
    const half = doc.createElement('span')
    half.className = 'v5-g-half'
    wrap.appendChild(half)
    return wrap
  }
  if (status === 'failed') {
    const cross = doc.createElement('span')
    cross.className = 'v5-g-cross'
    cross.textContent = '✕'
    wrap.appendChild(cross)
    return wrap
  }
  const settled = doc.createElement('span')
  settled.className = kind === 'thought' ? 'v5-g-ring' : 'v5-g-dot'
  wrap.appendChild(settled)
  return wrap
}

function statusClassName(status) {
  if (status === 'running') return 'st-active'
  if (status === 'waiting') return 'st-warn'
  if (status === 'failed') return 'st-fault'
  return 'st-done'
}

function stripLeadingVerbFromContext(verb, summary) {
  const s = String(summary || '').trim()
  const v = String(verb || '').trim()
  if (!s) return ''
  if (v && s === v) return ''
  if (v && s.startsWith(v)) {
    return s.slice(v.length).replace(/^[\s·:：-]+/, '').trim()
  }
  return s
}

export function patchS2dProcessRow(
  rowEl,
  rawRow,
  { doc, nowMs = Date.now(), onCanvasFocus = null } = {},
) {
  const d = doc || (typeof document !== 'undefined' ? document : null)
  const row = decodeV5ProcessEvent(rawRow)
  if (!d || !rowEl || !row) return rowEl

  if (row.elided || row.kind === 'elided') {
    rowEl.className = 'v5-p-row st-elided'
    rowEl.dataset.eventId = row.eventId
    rowEl.dataset.processKind = 'elided'
    rowEl.dataset.processStatus = 'elided'
    if (row.elidedCount) rowEl.dataset.elidedCount = String(row.elidedCount)
    const glyphWrap = d.createElement('span')
    glyphWrap.className = 'v5-p-glyph'
    glyphWrap.setAttribute('aria-hidden', 'true')
    const elideGlyph = d.createElement('span')
    elideGlyph.className = 'v5-g-elide'
    elideGlyph.textContent = '… '
    glyphWrap.appendChild(elideGlyph)

    const lineEl = d.createElement('span')
    lineEl.className = 'v5-p-line'
    const txtEl = d.createElement('span')
    txtEl.className = 'v5-p-elided-txt'
    txtEl.textContent = row.elidedText || String(row.summary || '').replace(/^…\s*/, '')
    lineEl.appendChild(txtEl)
    rowEl.replaceChildren(glyphWrap, lineEl)
    return rowEl
  }

  rowEl.className = `v5-p-row ${statusClassName(row.status)}`
  rowEl.dataset.eventId = row.eventId
  rowEl.dataset.processKind = row.kind
  rowEl.dataset.processStatus = row.status
  if (row.startedAt) rowEl.dataset.startedAt = row.startedAt
  if (row.seq) rowEl.dataset.eventSeq = String(row.seq)

  const glyphEl = buildProcessGlyph(d, row.kind, row.status)
  const lineEl = d.createElement('span')
  lineEl.className = 'v5-p-line'

  const verbEl = d.createElement('span')
  verbEl.className = 'v5-p-verb'
  verbEl.textContent = row.verb
  lineEl.appendChild(verbEl)

  if (row.status === 'running') {
    const startedMs = row.startedAt && Number.isFinite(Date.parse(row.startedAt))
      ? Date.parse(row.startedAt)
      : null
    const elapsedMs = startedMs !== null ? Math.max(0, nowMs - startedMs) : row.durationMs ?? 0
    const durEl = d.createElement('span')
    durEl.className = 'v5-p-dur'
    durEl.dataset.liveTimer = 'true'
    durEl.textContent = formatProcessDuration(elapsedMs, { live: true })
    lineEl.appendChild(durEl)
  } else if (row.status === 'done' && row.kind === 'thought') {
    const durText = formatProcessDuration(row.durationMs, { live: false })
    if (durText) {
      const durEl = d.createElement('span')
      durEl.className = 'v5-p-dur'
      durEl.textContent = durText
      lineEl.appendChild(durEl)
    }
  }

  if (row.kind === 'canvas_focus' && row.status === 'done') {
    const docLabel = row.basename
      ? `《${row.basename}》`
      : row.canvasView === 'swarm'
        ? '专家白板'
        : row.canvasView === 'personal'
          ? '个人资料空间'
          : '项目简报'
    const docBtn = d.createElement('button')
    docBtn.type = 'button'
    docBtn.className = 'v5-p-doc-link'
    docBtn.dataset.canvasFocusEventId = row.eventId
    docBtn.textContent = docLabel
    docBtn.addEventListener('click', () => {
      onCanvasFocus?.({
        focusId: row.eventId,
        view: row.canvasView || (row.basename ? 'doc' : 'brief'),
        fileId: row.targetFileId || null,
        path: row.basename || null,
        basename: row.basename || null,
        section: row.section || null,
        page: row.page ?? null,
      })
    })
    lineEl.appendChild(docBtn)
    if (row.section) {
      const secEl = d.createElement('span')
      secEl.className = 'v5-p-ctx'
      secEl.textContent = row.section
      lineEl.appendChild(secEl)
    } else if (row.page) {
      const pgEl = d.createElement('span')
      pgEl.className = 'v5-p-ctx'
      pgEl.textContent = `P.${row.page}`
      lineEl.appendChild(pgEl)
    }
  } else {
    const ctxText = stripLeadingVerbFromContext(row.verb, row.summary || row.target)
    if (ctxText) {
      const formattedCtx = /^\(.*\)$/.test(ctxText) ? ctxText : `(${ctxText})`
      if (row.status === 'running') {
        const shimmerBox = d.createElement('span')
        shimmerBox.className = 'v5-shimmer-box'
        const txtSpan = d.createElement('span')
        txtSpan.className = 'v5-shimmer-txt'
        txtSpan.textContent = formattedCtx
        const sheen = d.createElement('span')
        sheen.className = 'v5-shimmer-sheen'
        sheen.setAttribute('aria-hidden', 'true')
        shimmerBox.append(txtSpan, sheen)
        lineEl.appendChild(shimmerBox)
      } else {
        const ctxEl = d.createElement('span')
        ctxEl.className = 'v5-p-ctx'
        ctxEl.textContent = formattedCtx
        lineEl.appendChild(ctxEl)
      }
    }
  }

  rowEl.replaceChildren(glyphEl, lineEl)
  return rowEl
}

export function createS2dProcessRow(rawRow, opts = {}) {
  const d = opts.doc || (typeof document !== 'undefined' ? document : null)
  if (!d) return null
  const rowEl = d.createElement('div')
  return patchS2dProcessRow(rowEl, rawRow, { ...opts, doc: d })
}
