// Atomic Element: Horizontal Proportional Bar List (`web/kit/elements/bar-list.js`).
// Ideal for folder distributions, chapter weights, category rankings, or resource shares.
// Pure-data, framework-free, recipe-agnostic DOM primitive. Strictly createElement + textContent ONLY.

/**
 * Render a horizontal proportional progress bar list.
 * @param {object} opts
 * @param {Array<{ id?: string, label: string, value: number, statText?: string, barPct?: number, muted?: boolean, title?: string }>} opts.items
 * @param {string} [opts.title]
 * @param {string} [opts.meta]
 * @param {string} [opts.id]
 * @param {string} [opts.listId]
 * @param {string} [opts.className]
 * @param {string} [opts.ariaLabel]
 * @param {(item: object) => void} [opts.onSelect]
 * @param {Document} [opts.doc]
 */
export function createBarList({
  items = [],
  title = '',
  meta = '',
  id = '',
  listId = '',
  className = '',
  ariaLabel = '',
  onSelect = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const maxVal = Math.max(1, ...list.map((i) => Math.max(0, Number(i.value) || 0)))

  const section = doc.createElement('section')
  section.className = `kit-bar-list-panel${className ? ` ${className}` : ''}`
  if (id) section.id = id
  if (ariaLabel || title) section.setAttribute('aria-label', ariaLabel || title)

  if (title || meta) {
    const head = doc.createElement('div')
    head.className = 'kit-panel-head'
    if (title) {
      const h = doc.createElement('h4')
      h.className = 'kit-panel-title'
      h.textContent = String(title)
      head.appendChild(h)
    }
    if (meta) {
      const m = doc.createElement('span')
      m.className = 'kit-panel-meta'
      m.textContent = String(meta)
      head.appendChild(m)
    }
    section.appendChild(head)
  }

  const rowsWrap = doc.createElement('div')
  rowsWrap.className = 'kit-bar-list'
  if (listId) rowsWrap.id = listId

  for (const item of list) {
    const interactive = typeof onSelect === 'function' && !item.muted
    const row = doc.createElement(interactive ? 'button' : 'div')
    if (interactive) row.type = 'button'
    row.className = `kit-bar-row${item.muted ? ' is-muted' : ''}${interactive ? ' is-clickable' : ''}`
    if (item.id) row.dataset.itemId = String(item.id)

    const rowHead = doc.createElement('div')
    rowHead.className = 'kit-bar-row-head'

    const nameEl = doc.createElement('span')
    nameEl.className = 'kit-bar-label'
    nameEl.textContent = String(item.label ?? '')
    nameEl.title = String(item.title || item.label || '')

    const statEl = doc.createElement('span')
    statEl.className = 'kit-bar-stat'
    statEl.textContent =
      item.statText !== undefined && item.statText !== null
        ? String(item.statText)
        : String(item.value ?? 0)

    rowHead.append(nameEl, statEl)

    const track = doc.createElement('div')
    track.className = 'kit-bar-track'
    const fill = doc.createElement('span')
    fill.className = 'kit-bar-fill'
    const pct = Number.isFinite(Number(item.barPct))
      ? Math.max(4, Math.min(100, Number(item.barPct)))
      : Math.max(4, Math.round((Math.max(0, Number(item.value) || 0) / maxVal) * 100))
    fill.style.width = `${pct}%`
    track.appendChild(fill)

    row.append(rowHead, track)
    if (interactive) {
      row.addEventListener('click', () => onSelect(item))
    }
    rowsWrap.appendChild(row)
  }

  section.appendChild(rowsWrap)
  return section
}
