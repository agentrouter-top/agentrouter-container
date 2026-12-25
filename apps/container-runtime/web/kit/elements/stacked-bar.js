// Atomic Element: Color-Coded Proportional Stacked Bar + Legend Chips (`web/kit/elements/stacked-bar.js`).
// Pure-data, framework-free, recipe-agnostic DOM primitive. Strictly createElement + textContent ONLY.

/**
 * Render a horizontal color-coded proportional stacked bar with optional legend chips.
 * @param {object} opts
 * @param {Array<{ key: string, label: string, value: number, pct?: number, meta?: string, title?: string, color?: string }>} opts.segments
 * @param {number} [opts.total]
 * @param {string} [opts.id]
 * @param {string} [opts.barId]
 * @param {string} [opts.className]
 * @param {string} [opts.ariaLabel]
 * @param {boolean} [opts.showLegend=true]
 * @param {Document} [opts.doc]
 */
export function createStackedBar({
  segments = [],
  total = null,
  id = '',
  barId = '',
  className = '',
  ariaLabel = '',
  showLegend = true,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null
  const list = (Array.isArray(segments) ? segments : []).filter(
    (s) => s && Number(s.value) > 0,
  )
  const resolvedTotal =
    Number(total) > 0
      ? Number(total)
      : list.reduce((sum, seg) => sum + Math.max(0, Number(seg.value) || 0), 0)

  const wrap = doc.createElement('div')
  wrap.className = `kit-stacked-wrap${className ? ` ${className}` : ''}`
  if (id) wrap.id = id

  const bar = doc.createElement('div')
  bar.className = 'kit-stacked-bar'
  if (barId) bar.id = barId
  bar.setAttribute('role', 'img')
  bar.setAttribute(
    'aria-label',
    ariaLabel || list.map((s) => `${s.label} ${s.value}`).join('，') || '比例分布',
  )

  for (const seg of list) {
    const rawPct = resolvedTotal > 0 ? (Number(seg.value) / resolvedTotal) * 100 : 0
    const displayPct = Number.isFinite(Number(seg.pct)) ? Number(seg.pct) : Math.max(1, Math.round(rawPct))
    const segEl = doc.createElement('span')
    const keySlug = String(seg.key || 'other').replace(/[^a-zA-Z0-9_-]/g, '')
    segEl.className = `kit-stacked-seg seg-${keySlug}`
    segEl.dataset.segmentKey = keySlug
    segEl.style.width = `${Math.max(2, rawPct)}%`
    if (seg.color && /^#[0-9a-fA-F]{3,8}$/.test(String(seg.color).trim())) {
      segEl.style.backgroundColor = String(seg.color).trim()
    }
    segEl.title = seg.title || `${seg.label}：${seg.meta || seg.value} (${displayPct}%)`
    bar.appendChild(segEl)
  }

  wrap.appendChild(bar)

  if (showLegend && list.length > 0) {
    const legend = doc.createElement('div')
    legend.className = 'kit-stacked-legend'
    for (const seg of list) {
      const keySlug = String(seg.key || 'other').replace(/[^a-zA-Z0-9_-]/g, '')
      const rawPct = resolvedTotal > 0 ? (Number(seg.value) / resolvedTotal) * 100 : 0
      const displayPct = Number.isFinite(Number(seg.pct)) ? Number(seg.pct) : Math.max(1, Math.round(rawPct))

      const chip = doc.createElement('span')
      chip.className = 'kit-stacked-legend-chip'
      chip.dataset.segmentKey = keySlug

      const dot = doc.createElement('span')
      dot.className = `kit-stacked-legend-dot seg-${keySlug}`
      dot.setAttribute('aria-hidden', 'true')
      if (seg.color && /^#[0-9a-fA-F]{3,8}$/.test(String(seg.color).trim())) {
        dot.style.backgroundColor = String(seg.color).trim()
      }

      const txt = doc.createElement('span')
      txt.textContent = seg.meta
        ? `${seg.label} ${seg.meta} (${displayPct}%)`
        : `${seg.label} ${seg.value} (${displayPct}%)`

      chip.append(dot, txt)
      legend.appendChild(chip)
    }
    wrap.appendChild(legend)
  }

  return wrap
}
