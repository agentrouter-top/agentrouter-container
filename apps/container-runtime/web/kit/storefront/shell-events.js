// Host-shell event wiring for the Storefront Engine (navigation, filters, case modal, responsive gallery).

export function bindStorefrontShellEvents({
  doc,
  win,
  state,
  listen,
  listeners,
  bindClick,
  callbacks,
  triggerStarterLoad,
  setFilter,
  closeCaseModal,
  renderShowcaseGallery,
}) {
  if (!doc) return

  bindClick('a.sf-brand', () => {
    win?.scrollTo?.({ top: 0, behavior: 'smooth' })
  })
  bindClick('#btn-hero-start', () => {
    if (state.latestResumeProjectId) {
      if (typeof callbacks.onResumeProject === 'function') {
        callbacks.onResumeProject(state.latestResumeProjectId)
      } else {
        callbacks.onEnterWorkroom?.()
      }
      return
    }
    if (state.currentManifest.entryModes.primaryHeroMode === 'starter') {
      void triggerStarterLoad()
      return
    }
    callbacks.onStartProject?.()
  })
  bindClick('[data-action="start-project"]', () => callbacks.onStartProject?.())
  bindClick('#btn-nav-workroom, [data-action="enter-workroom"]', () => callbacks.onEnterWorkroom?.())
  bindClick('#btn-hero-cases, a[href="#cosmos-gallery"]', () => {
    doc.querySelector('#cosmos-gallery')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  })

  const filters = doc.querySelector('#cosmos-filters')
  if (filters) {
    listen(filters, 'click', (event) => {
      const control = event.target?.closest?.('[data-category], [data-filter]')
      if (!control || !filters.contains?.(control)) return
      const nextFilter = control.dataset?.category || control.dataset?.filter || 'all'
      filters.querySelectorAll('[data-category], [data-filter]').forEach((button) => {
        const selected = button === control
        button.classList?.toggle('is-active', selected)
        button.setAttribute('aria-pressed', String(selected))
      })
      setFilter(nextFilter)
    })
  }

  const modal = doc.querySelector('#case-modal')
  listen(doc.querySelector('#btn-close-case-modal'), 'click', closeCaseModal)
  listen(modal, 'click', (event) => {
    if (
      event.target === modal ||
      event.target?.classList?.contains('case-modal-backdrop') ||
      event.target?.matches?.('[data-modal-backdrop]')
    ) {
      closeCaseModal()
    }
  })
  listen(doc, 'keydown', (event) => {
    if (event.key === 'Escape') closeCaseModal()
  })
  listen(doc.querySelector('#btn-case-use-template'), 'click', () => {
    if (!state.activeCase) return
    const selectedCase = state.activeCase.raw || state.activeCase
    closeCaseModal()
    callbacks.onUseCaseTemplate?.(selectedCase)
  })

  if (typeof win?.matchMedia === 'function') {
    const mediaQueries = [
      win.matchMedia('(min-width: 680px)'),
      win.matchMedia('(min-width: 1024px)'),
    ]
    mediaQueries.forEach((query) => {
      if (!query) return
      const handler = () => renderShowcaseGallery()
      if (typeof query.addEventListener === 'function') {
        query.addEventListener('change', handler)
        listeners.push(() => query.removeEventListener('change', handler))
      } else if (typeof query.addListener === 'function') {
        query.addListener(handler)
        listeners.push(() => query.removeListener?.(handler))
      }
    })
  }

  if (state.currentManifest.showcaseCards.mode === 'gallery') {
    renderShowcaseGallery()
  }
}
