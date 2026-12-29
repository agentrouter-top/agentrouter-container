// Storefront showcase matrix, masonry gallery, and case-detail modal DOM renderers.

import { RATIO_CLASSES, createEl, formatTemplate, isSafeAssetUrl, setNodeText } from './utils.js'

export function renderShowcaseMatrixDom({ doc, state }) {
  if (!doc || !state.active) return
  const sc = state.currentManifest.showcaseCards
  if (sc.mode !== 'matrix') return

  const cosmosTitle = doc.getElementById?.('cosmos-title')
  const cosmosSubtitle = doc.querySelector('.cosmos-subtitle')
  const cosmosKicker = doc.querySelector('.cosmos-kicker')
  const cosmosFilters = doc.getElementById?.('cosmos-filters')
  const cosmosGrid = doc.getElementById?.('cosmos-grid')

  if (cosmosKicker && sc.kicker) cosmosKicker.textContent = sc.kicker
  if (cosmosTitle && sc.title) cosmosTitle.textContent = sc.title
  if (cosmosSubtitle && sc.subtitle) cosmosSubtitle.textContent = sc.subtitle
  if (sc.hideFilters) cosmosFilters?.classList?.add('hidden')

  if (cosmosGrid && !cosmosGrid.querySelector(`.${sc.matrixGridClass}`)) {
    const wrap = createEl(doc, 'div', sc.matrixGridClass)
    for (const item of sc.items) {
      const card = createEl(doc, 'article', sc.matrixCardClass)
      card.dataset.showcaseId = item.id
      card.append(
        createEl(doc, 'span', sc.matrixBadgeClass, item.badge),
        createEl(doc, 'h3', sc.matrixTitleClass, item.title),
        createEl(doc, 'p', sc.matrixDescClass, item.description),
        createEl(doc, 'div', sc.matrixMetricsClass, item.metrics),
      )
      wrap.appendChild(card)
    }
    cosmosGrid.replaceChildren(wrap)
  }
}

export function renderShowcaseGalleryDom({
  doc,
  win,
  state,
  galleryListeners,
  listenOn,
  clearBucket,
  callbacks,
  openCaseModal,
}) {
  if (!doc) return
  const sc = state.currentManifest.showcaseCards
  if (sc.mode === 'matrix') {
    renderShowcaseMatrixDom({ doc, state })
    return
  }
  if (sc.mode !== 'gallery') return

  const grid = doc.querySelector('#cosmos-grid')
  if (!grid) return
  const items = sc.items
  const matching =
    state.activeFilter === 'all'
      ? items
      : items.filter((item) => item.categoryKey === state.activeFilter)

  const desktop = Boolean(win?.matchMedia?.('(min-width: 1024px)')?.matches)
  const medium = Boolean(win?.matchMedia?.('(min-width: 680px)')?.matches)
  const columnCount = desktop ? 3 : medium ? 2 : 1
  const columns = Array.from({ length: columnCount }, () => [])

  const hasExplicitCols =
    desktop &&
    state.activeFilter === 'all' &&
    items.length > 0 &&
    items.every((item) => Number.isInteger(item.column) && item.column >= 0 && item.column < columnCount)

  if (hasExplicitCols) {
    items.forEach((item) => columns[item.column].push(item))
  } else {
    matching.forEach((item, index) => columns[index % columnCount].push(item))
  }

  clearBucket(galleryListeners)
  grid.replaceChildren()
  columns.forEach((colItems, index) => {
    const column = createEl(doc, 'div', 'cosmos-col')
    column.dataset.column = String(index)
    colItems.forEach((item) => {
      const card = createEl(doc, 'article', 'cosmos-item')
      card.dataset.caseId = item.id
      card.dataset.category = item.categoryKey
      card.tabIndex = 0
      card.setAttribute('role', 'button')
      card.setAttribute('aria-label', `${sc.labels.itemAriaPrefix}${item.title}`)

      const media = createEl(doc, 'div', `cosmos-media ${item.ratio}`)
      if (isSafeAssetUrl(item.cover)) {
        const image = createEl(doc, 'img')
        image.src = item.cover
        image.alt = `${item.title}${sc.labels.imageAltSuffix || ''}`
        image.loading = 'eager'
        image.decoding = 'async'
        media.append(image)
      }

      const hint = createEl(doc, 'span', 'cosmos-hint', sc.labels.viewHint)
      const quickBtn = createEl(doc, 'button', 'cosmos-quick-start-btn', sc.labels.quickStart)
      quickBtn.type = 'button'
      quickBtn.dataset.quickTemplateId = item.id
      quickBtn.setAttribute(
        'aria-label',
        `${sc.labels.quickStartAriaPrefix}${item.title}${sc.labels.quickStartAriaSuffix || ''}`,
      )
      listenOn(galleryListeners, quickBtn, 'click', (event) => {
        event.stopPropagation?.()
        callbacks.onUseCaseTemplate?.(item.raw || item)
      })

      media.append(hint, quickBtn)

      const caption = createEl(doc, 'div', 'cosmos-caption')
      let metaLine = item.metaText
      if (!metaLine) {
        if (typeof sc.labels.cardMetaFormatter === 'function') {
          metaLine = sc.labels.cardMetaFormatter(item)
        } else {
          const shortVol = String(item.stats?.volume || '').split(' · ')[0]
          metaLine = [item.category, item.stats?.agents, shortVol].filter(Boolean).join(' · ')
        }
      }
      caption.append(
        createEl(doc, 'h3', 'cosmos-item-title', item.title),
        createEl(doc, 'p', 'cosmos-item-meta', metaLine),
      )
      card.append(media, caption)
      listenOn(galleryListeners, card, 'click', () => openCaseModal(item.id))
      listenOn(galleryListeners, card, 'keydown', (event) => {
        if (event.target !== card) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault?.()
          openCaseModal(item.id)
        }
      })
      column.append(card)
    })
    grid.append(column)
  })
}

export function openCaseModalDom({ doc, state, caseId }) {
  if (!doc) return false
  const cleanId = String(caseId ?? '').trim()
  const target = state.currentManifest.showcaseCards.items.find((item) => item.id === cleanId)
  const modal = doc.querySelector('#case-modal')
  if (!target || !modal) return false

  const labels = state.currentManifest.showcaseCards.labels
  state.activeCase = target
  state.lastModalFocus = doc.activeElement || null

  const cover = doc.querySelector('#case-modal-cover')
  if (cover) {
    const safeCover = isSafeAssetUrl(target.cover) ? target.cover : ''
    const isImgTag =
      (typeof HTMLImageElement !== 'undefined' && cover instanceof HTMLImageElement) ||
      String(cover.tagName || '').toUpperCase() === 'IMG'
    if (isImgTag) {
      if (safeCover) cover.src = safeCover
      cover.alt = target.title
    } else if (safeCover) {
      if (cover.style) cover.style.backgroundImage = `url("${safeCover}")`
      cover.setAttribute('role', 'img')
      cover.setAttribute('aria-label', target.title)
    }
    cover.classList?.remove(...RATIO_CLASSES)
    if (target.ratio) cover.classList?.add(target.ratio)
  }

  setNodeText(doc, '#case-modal-category', target.category)
  setNodeText(doc, '#case-modal-title', target.title)
  setNodeText(
    doc,
    '#case-modal-footer-note',
    formatTemplate(labels.modalFooterTemplate, {
      filename: target.filename,
      versionLabel: target.versionLabel,
      title: target.title,
    }),
  )

  const useBtn = doc.querySelector('#btn-case-use-template')
  if (useBtn) useBtn.textContent = labels.modalUseCta

  const stats = doc.querySelector('#case-modal-stats')
  if (stats) {
    stats.replaceChildren()
    for (const [key, label] of labels.modalStatLabels || []) {
      const val = target.stats?.[key]
      if (!val) continue
      const cell = createEl(doc, 'div', 'case-stat')
      cell.append(
        createEl(doc, 'span', 'case-stat-label', label),
        createEl(doc, 'span', 'case-stat-value', val),
      )
      stats.append(cell)
    }
  }

  const outline = doc.querySelector('#case-modal-outline')
  if (outline) {
    const ul = createEl(doc, 'ul')
    target.outline.forEach((item) => {
      const li = createEl(doc, 'li')
      const m = item.match(/^(.+?)（([^）]+)）$/)
      if (m) {
        li.append(createEl(doc, 'span', '', m[1]), createEl(doc, 'span', '', m[2]))
      } else {
        li.append(createEl(doc, 'span', '', item))
      }
      ul.append(li)
    })
    outline.replaceChildren(ul)
  }

  const excerpt = doc.querySelector('#case-modal-excerpt')
  if (excerpt && target.excerpt) {
    excerpt.replaceChildren(
      createEl(doc, 'h4', '', target.excerpt.heading),
      createEl(doc, 'p', '', target.excerpt.body),
    )
  }

  const trail = doc.querySelector('#case-modal-trail')
  if (trail) {
    const ul = createEl(doc, 'ul')
    target.trail.forEach((entry) => {
      const row = createEl(doc, 'li', 'case-modal-trail-entry')
      row.append(
        createEl(doc, 'strong', 'case-trail-role', `${entry.role} · ${entry.action}`),
        createEl(doc, 'span', 'case-trail-detail', entry.detail),
      )
      ul.append(row)
    })
    trail.replaceChildren(ul)
  }

  const files = doc.querySelector('#case-modal-files')
  if (files) {
    const ul = createEl(doc, 'ul')
    target.files.forEach((file) => {
      const row = createEl(doc, 'li', 'case-modal-file')
      row.append(
        createEl(doc, 'span', 'case-modal-file-name', file.name),
        createEl(doc, 'span', 'case-modal-file-meta', `${file.role} · ${file.size}`),
      )
      ul.append(row)
    })
    files.replaceChildren(ul)
  }

  modal.classList?.remove('hidden')
  modal.setAttribute('aria-hidden', 'false')
  modal.setAttribute('role', modal.getAttribute('role') || 'dialog')
  modal.setAttribute('aria-modal', 'true')
  doc.querySelector('#btn-close-case-modal')?.focus?.()
  return true
}

export function closeCaseModalDom({ doc, state }) {
  if (!doc) return
  const modal = doc.querySelector('#case-modal')
  if (!modal || modal.classList?.contains('hidden')) return
  modal.classList?.add('hidden')
  modal.setAttribute('aria-hidden', 'true')
  state.activeCase = null
  if (state.lastModalFocus?.isConnected && typeof state.lastModalFocus.focus === 'function') {
    state.lastModalFocus.focus()
  }
  state.lastModalFocus = null
}
