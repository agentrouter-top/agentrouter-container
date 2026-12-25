// Atomic Element: Clickable Quick-Launch / Interactive Decision Cards (`web/kit/elements/action-cards.js`).
// Pure-data, framework-free, recipe-agnostic DOM primitive. Strictly createElement + textContent ONLY.

/**
 * Render a responsive grid of clickable action / decision cards.
 * @param {object} opts
 * @param {Array<{ id?: string, tag?: string, heading: string, description?: string, ctaLabel?: string, payload?: unknown, prompt?: string, disabled?: boolean }>} opts.items
 * @param {string} [opts.title]
 * @param {string} [opts.id]
 * @param {string} [opts.gridId]
 * @param {string} [opts.className]
 * @param {string} [opts.ariaLabel]
 * @param {(item: object) => void} [opts.onAction]
 * @param {Document} [opts.doc]
 */
export function createActionCards({
  items = [],
  title = '',
  id = '',
  gridId = '',
  className = '',
  ariaLabel = '',
  onAction = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null
  const list = Array.isArray(items) ? items.filter(Boolean) : []

  const section = doc.createElement('section')
  section.className = `kit-action-cards-section${className ? ` ${className}` : ''}`
  if (id) section.id = id
  if (ariaLabel || title) section.setAttribute('aria-label', ariaLabel || title)

  if (title) {
    const heading = doc.createElement('h4')
    heading.className = 'kit-panel-title'
    heading.textContent = String(title)
    section.appendChild(heading)
  }

  const grid = doc.createElement('div')
  grid.className = 'kit-action-cards-grid'
  if (gridId) grid.id = gridId

  for (const item of list) {
    const card = doc.createElement('button')
    card.type = 'button'
    card.className = 'kit-action-card'
    if (item.id) card.id = String(item.id)
    if (item.prompt) card.dataset.quickPrompt = String(item.prompt)
    if (item.disabled) card.disabled = true

    if (item.tag) {
      const tagEl = doc.createElement('span')
      tagEl.className = 'kit-action-tag'
      tagEl.textContent = String(item.tag)
      card.appendChild(tagEl)
    }

    const headEl = doc.createElement('strong')
    headEl.className = 'kit-action-heading'
    headEl.textContent = String(item.heading ?? '')
    card.appendChild(headEl)

    if (item.description) {
      const descEl = doc.createElement('span')
      descEl.className = 'kit-action-desc'
      descEl.textContent = String(item.description)
      card.appendChild(descEl)
    }

    if (item.ctaLabel) {
      const ctaEl = doc.createElement('span')
      ctaEl.className = 'kit-action-cta'
      ctaEl.textContent = String(item.ctaLabel)
      card.appendChild(ctaEl)
    }

    card.addEventListener('click', () => {
      if (typeof item.onClick === 'function') item.onClick(item)
      else onAction?.(item)
    })

    grid.appendChild(card)
  }

  section.appendChild(grid)
  return section
}
