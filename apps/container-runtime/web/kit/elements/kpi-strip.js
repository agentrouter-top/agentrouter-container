// Atomic Element: Generic Metric KPI Strip (`web/kit/elements/kpi-strip.js`).
// Pure-data, framework-free, recipe-agnostic DOM primitive. Strictly createElement + textContent ONLY.

/**
 * Render a horizontal grid of metric KPI tiles.
 * @param {object} opts
 * @param {Array<{ id?: string, label: string, value: string | number, sub?: string, tone?: 'default'|'accent'|'pass'|'warn'|'danger' }>} opts.items
 * @param {number} [opts.columns]
 * @param {string} [opts.id]
 * @param {string} [opts.className]
 * @param {string} [opts.ariaLabel]
 * @param {Document} [opts.doc]
 */
export function createKpiStrip({
  items = [],
  columns = null,
  id = '',
  className = '',
  ariaLabel = '核心指标汇总',
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const grid = doc.createElement('div')
  grid.className = `kit-kpi-strip${className ? ` ${className}` : ''}`
  if (id) grid.id = id
  if (ariaLabel) grid.setAttribute('aria-label', ariaLabel)
  if (Number.isInteger(columns) && columns > 0) {
    grid.dataset.columns = String(columns)
  }

  for (const item of list) {
    const toneClass = item.tone && item.tone !== 'default' ? ` is-${item.tone}` : ''
    const tile = doc.createElement('div')
    tile.className = `kit-kpi-tile${toneClass}`
    if (item.id) tile.id = item.id

    const lbl = doc.createElement('span')
    lbl.className = 'kit-kpi-label'
    lbl.textContent = String(item.label ?? '')

    const val = doc.createElement('strong')
    val.className = 'kit-kpi-value'
    val.textContent = String(item.value ?? '')

    tile.append(lbl, val)

    if (item.sub !== undefined && item.sub !== null && String(item.sub) !== '') {
      const sub = doc.createElement('span')
      sub.className = 'kit-kpi-sub'
      sub.textContent = String(item.sub)
      tile.appendChild(sub)
    }

    grid.appendChild(tile)
  }

  return grid
}
