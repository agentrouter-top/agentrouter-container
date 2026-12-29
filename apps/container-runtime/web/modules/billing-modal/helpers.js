// Shared DOM builders and discreet identity formatters for the Unified Billing Modal.

import {
  formatDiscreetAccountHandle,
  formatFriendlyMemberName,
} from '../../kit/commerce-kit.js'

export function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = String(text)
  return el
}

export function formatDateShort(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  } catch {
    return iso
  }
}

export function friendlyMemberName(member) {
  return formatFriendlyMemberName(member)
}

export function discreetAccountHandle(id) {
  return formatDiscreetAccountHandle(id)
}

export function renderMetricTiles(gridEl, tiles) {
  gridEl.dataset.count = String(tiles.length)
  tiles.forEach((t, index) => {
    const cell = makeEl('div', `card-metric-tile${index === 0 ? ' is-primary' : ''}`)
    cell.append(
      makeEl('div', 'card-metric-label', t.label),
      makeEl('div', 'card-metric-value', t.value),
      makeEl('div', 'card-metric-sub muted small', t.sub),
    )
    gridEl.appendChild(cell)
  })
}
