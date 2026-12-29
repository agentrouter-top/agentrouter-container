// Standalone declarative container renderer (`renderInto`) for zero-shell / external framework mounts.

import { buildDropzoneElement } from './dropzone.js'
import { resolveStorefrontPreset } from './presets.js'
import { selectStorefrontViewModel } from './selectors.js'
import { createEl } from './utils.js'

export function renderStorefrontIntoDom({
  doc,
  state,
  presets,
  registry,
  listen,
  listeners,
  renderIntoListeners,
  listenOn,
  clearBucket,
  callbacks,
  triggerStarterLoad,
  containerEl,
  opts = {},
}) {
  if (!doc || !containerEl) return null
  clearBucket(renderIntoListeners)
  const resolved = opts.manifest || opts.definition
    ? resolveStorefrontPreset({
        definition: opts.definition || state.currentDefinition,
        manifest: opts.manifest || null,
        presets,
        registry,
      }).manifest
    : state.currentManifest
  const vm = selectStorefrontViewModel({
    manifest: resolved,
    definition: opts.definition || state.currentDefinition,
    returningState: opts.returningState || state.lastReturningInfo,
    activeFilter: opts.activeFilter || state.activeFilter,
    activeCaseId: state.activeCase?.id || null,
    busyActions: state.busyActions,
    layer: state.currentLayer,
  })

  const root = createEl(doc, 'div', `sf-engine-root${vm.theme.bodyClass ? ` ${vm.theme.bodyClass}` : ''}`)
  root.dataset.storefrontEngine = 'true'
  root.dataset.recipeId = vm.id
  root.dataset.themeVariant = vm.theme.id
  root.dataset.storefrontEnabled = String(vm.enabled)
  if (vm.theme.accentColor && root.style?.setProperty) {
    root.style.setProperty('--sf-accent-color', vm.theme.accentColor)
  }

  if (!vm.enabled) {
    const empty = createEl(doc, 'section', 'sf-engine-disabled')
    empty.dataset.section = 'disabled-storefront'
    empty.append(
      createEl(doc, 'h2', 'sf-engine-disabled-title', vm.brand.wordmark || vm.hero.title),
      createEl(doc, 'p', 'sf-engine-disabled-copy', vm.welcome.emptyQueueCopy),
    )
    root.append(empty)
    containerEl.replaceChildren(root)
    return vm
  }

  // 1. Hero
  const heroSection = createEl(doc, 'section', 'sf-engine-hero')
  heroSection.dataset.section = 'hero'
  if (vm.hero.eyebrow) {
    heroSection.append(createEl(doc, 'p', 'sf-engine-eyebrow', vm.hero.eyebrow))
  }
  const h1 = createEl(doc, 'h1', 'sf-engine-title')
  vm.hero.titleLines.forEach((line, idx) => {
    if (idx > 0) h1.append(doc.createElement('br'))
    h1.append(doc.createTextNode(line))
  })
  heroSection.append(h1)
  if (vm.hero.subtitle) {
    heroSection.append(createEl(doc, 'p', 'sf-engine-subtitle', vm.hero.subtitle))
  }

  const actionsRow = createEl(doc, 'div', 'sf-engine-actions')
  const primaryBtn = createEl(doc, 'button', 'sf-engine-btn-primary', vm.hero.primaryAction.label)
  primaryBtn.type = 'button'
  primaryBtn.dataset.entryMode = vm.hero.primaryAction.mode
  primaryBtn.disabled = vm.hero.primaryAction.disabled
  listenOn(renderIntoListeners, primaryBtn, 'click', () => {
    if (vm.hero.primaryAction.mode === 'resume' && vm.hero.primaryAction.resumeProjectId) {
      callbacks.onResumeProject?.(vm.hero.primaryAction.resumeProjectId)
    } else if (vm.entryModes.primaryHeroMode === 'starter') {
      void triggerStarterLoad()
    } else {
      callbacks.onStartProject?.()
    }
  })
  actionsRow.append(primaryBtn)

  if (vm.hero.showCasesSecondary && vm.ctaActions.heroCases) {
    const secBtn = createEl(doc, 'button', 'sf-engine-btn-secondary', vm.ctaActions.heroCases)
    secBtn.type = 'button'
    actionsRow.append(secBtn)
  }
  heroSection.append(actionsRow)

  if (vm.hero.dropzone) {
    heroSection.append(
      buildDropzoneElement(doc, vm.hero.dropzone, {
        listen,
        listeners,
        callbacks,
        getManifest: () => state.currentManifest,
      }),
    )
  }
  root.append(heroSection)

  // 2. Value Props
  if (vm.valueProps.length > 0) {
    const vpSection = createEl(doc, 'section', 'sf-engine-value-props')
    vpSection.dataset.section = 'valueProps'
    const vpGrid = createEl(doc, 'div', 'sf-engine-vp-grid')
    for (const vp of vm.valueProps) {
      const card = createEl(doc, 'article', 'sf-engine-vp-card')
      card.dataset.vpId = vp.id
      if (vp.badge) card.append(createEl(doc, 'span', 'sf-engine-vp-badge', vp.badge))
      card.append(createEl(doc, 'h3', 'sf-engine-vp-title', vp.title))
      if (vp.description) card.append(createEl(doc, 'p', 'sf-engine-vp-desc', vp.description))
      if (vp.metric) card.append(createEl(doc, 'div', 'sf-engine-vp-metric', vp.metric))
      vpGrid.append(card)
    }
    vpSection.append(vpGrid)
    root.append(vpSection)
  }

  // 3. Workflow Steps & Specialist Beats
  if (vm.workflowSteps.steps.length > 0 || vm.workflowSteps.beats.length > 0) {
    const wfSection = createEl(doc, 'section', 'sf-engine-workflow')
    wfSection.dataset.section = 'workflowSteps'
    if (vm.workflowSteps.ariaLabel) wfSection.setAttribute('aria-label', vm.workflowSteps.ariaLabel)
    if (vm.workflowSteps.steps.length > 0) {
      const ol = createEl(doc, 'ol', 'sf-engine-steps')
      for (const step of vm.workflowSteps.steps) {
        const li = createEl(doc, 'li', 'sf-engine-step')
        li.dataset.stepId = step.id
        li.append(
          createEl(doc, 'span', 'sf-engine-step-no', step.index),
          createEl(doc, 'strong', 'sf-engine-step-label', step.label),
        )
        if (step.description) {
          li.append(createEl(doc, 'p', 'sf-engine-step-desc', step.description))
        }
        ol.append(li)
      }
      wfSection.append(ol)
    }
    if (vm.workflowSteps.beats.length > 0) {
      const beatList = createEl(doc, 'div', 'sf-engine-beats')
      for (const beat of vm.workflowSteps.beats) {
        const b = createEl(doc, 'div', 'sf-engine-beat')
        b.dataset.tone = beat.tone
        b.append(
          createEl(doc, 'span', 'sf-engine-beat-tag', beat.tag),
          createEl(doc, 'p', 'sf-engine-beat-text', beat.text),
        )
        beatList.append(b)
      }
      wfSection.append(beatList)
    }
    root.append(wfSection)
  }

  // 4. Showcase Cards
  if (vm.showcase.mode !== 'none' && vm.showcase.filteredItems.length > 0) {
    const scSection = createEl(doc, 'section', 'sf-engine-showcase')
    scSection.dataset.section = 'showcaseCards'
    scSection.dataset.showcaseMode = vm.showcase.mode
    if (vm.showcase.kicker) scSection.append(createEl(doc, 'span', 'sf-engine-kicker', vm.showcase.kicker))
    if (vm.showcase.title) scSection.append(createEl(doc, 'h2', 'sf-engine-heading', vm.showcase.title))
    if (vm.showcase.subtitle) scSection.append(createEl(doc, 'p', 'sf-engine-sub', vm.showcase.subtitle))

    if (!vm.showcase.hideFilters && vm.showcase.categories.length > 0) {
      const nav = createEl(doc, 'nav', 'sf-engine-filters')
      for (const cat of vm.showcase.categories) {
        const btn = createEl(
          doc,
          'button',
          `sf-engine-filter-btn${cat.key === vm.showcase.activeFilter ? ' is-active' : ''}`,
          cat.label,
        )
        btn.type = 'button'
        btn.dataset.category = cat.key
        btn.setAttribute('aria-pressed', String(cat.key === vm.showcase.activeFilter))
        listenOn(renderIntoListeners, btn, 'click', () => {
          state.activeFilter = cat.key
          callbacks.onSelectFilter?.(cat.key)
          renderStorefrontIntoDom({
            doc,
            state,
            presets,
            registry,
            listen,
            listeners,
            renderIntoListeners,
            listenOn,
            clearBucket,
            callbacks,
            triggerStarterLoad,
            containerEl,
            opts,
          })
        })
        nav.append(btn)
      }
      scSection.append(nav)
    }

    const grid = createEl(doc, 'div', 'sf-engine-showcase-grid')
    for (const item of vm.showcase.filteredItems) {
      const card = createEl(doc, 'article', 'sf-engine-showcase-card')
      card.dataset.caseId = item.id
      card.dataset.category = item.categoryKey
      if (item.badge) card.append(createEl(doc, 'span', 'sf-engine-card-badge', item.badge))
      card.append(createEl(doc, 'h3', 'sf-engine-card-title', item.title))
      if (item.description) card.append(createEl(doc, 'p', 'sf-engine-card-desc', item.description))
      if (item.metrics) card.append(createEl(doc, 'div', 'sf-engine-card-metrics', item.metrics))
      grid.append(card)
    }
    scSection.append(grid)
    root.append(scSection)
  }

  // 5. Pricing Preview
  if (vm.pricingPreview.enabled && vm.pricingPreview.plans.length > 0) {
    const prSection = createEl(doc, 'section', 'sf-engine-pricing')
    prSection.dataset.section = 'pricingPreview'
    if (vm.pricingPreview.headline) {
      prSection.append(createEl(doc, 'h2', 'sf-engine-heading', vm.pricingPreview.headline))
    }
    if (vm.pricingPreview.subtitle) {
      prSection.append(createEl(doc, 'p', 'sf-engine-sub', vm.pricingPreview.subtitle))
    }
    const prGrid = createEl(doc, 'div', 'sf-engine-pricing-grid')
    for (const plan of vm.pricingPreview.plans) {
      const card = createEl(doc, 'article', 'sf-engine-pricing-card')
      card.dataset.planId = plan.id
      if (plan.badge) card.append(createEl(doc, 'span', 'sf-engine-pricing-badge', plan.badge))
      card.append(
        createEl(doc, 'h3', 'sf-engine-pricing-label', plan.label),
        createEl(doc, 'div', 'sf-engine-pricing-price', plan.priceLabel),
      )
      if (plan.summary) card.append(createEl(doc, 'p', 'sf-engine-pricing-summary', plan.summary))
      prGrid.append(card)
    }
    prSection.append(prGrid)
    root.append(prSection)
  }

  // 6. Footer CTA
  if (vm.footer.note || vm.footer.legal || vm.footer.cta) {
    const footer = createEl(doc, 'footer', 'sf-engine-footer')
    footer.dataset.section = 'footer'
    if (vm.footer.brand) footer.append(createEl(doc, 'span', 'sf-engine-footer-brand', vm.footer.brand))
    if (vm.footer.note) footer.append(createEl(doc, 'span', 'sf-engine-footer-note', vm.footer.note))
    if (vm.footer.cta) {
      const ctaBtn = createEl(doc, 'button', 'sf-engine-footer-cta', vm.footer.cta)
      ctaBtn.type = 'button'
      listenOn(renderIntoListeners, ctaBtn, 'click', () => callbacks.onStartProject?.())
      footer.append(ctaBtn)
    }
    if (vm.footer.legal) footer.append(createEl(doc, 'div', 'sf-engine-footer-legal', vm.footer.legal))
    root.append(footer)
  }

  containerEl.replaceChildren(root)
  return vm
}
