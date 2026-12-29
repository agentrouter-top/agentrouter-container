// Layer 1 storefront shell theming, starter/dropzone controls, and declarative manifest copy syncing.

import { buildDropzoneElement } from './dropzone.js'
import { createEl, setNodeText } from './utils.js'

export function applyThemeToDocumentDom({ doc, state, manifest, enabled }) {
  if (!doc?.body) return
  if (state.appliedBodyClass && state.appliedBodyClass !== manifest.themeVariant.bodyClass) {
    doc.body.classList?.remove(state.appliedBodyClass)
    state.appliedBodyClass = ''
  }
  if (manifest.themeVariant.bodyClass) {
    doc.body.classList?.toggle(manifest.themeVariant.bodyClass, Boolean(enabled))
    state.appliedBodyClass = enabled ? manifest.themeVariant.bodyClass : ''
  }
  if (doc.body.dataset) {
    if (enabled && manifest.themeVariant.id) {
      doc.body.dataset.storefrontTheme = manifest.themeVariant.id
    }
    if (enabled && manifest.themeVariant.dataTheme) {
      doc.body.dataset.theme = manifest.themeVariant.dataTheme
    }
  }
  if (enabled && manifest.themeVariant.accentColor && doc.documentElement?.style?.setProperty) {
    doc.documentElement.style.setProperty('--sf-accent-color', manifest.themeVariant.accentColor)
  }
}

export function ensureLayer1DropzoneDom({ doc, state, listen, listeners, callbacks }) {
  if (!doc) return
  const cfg = state.currentManifest.entryModes.dropzone
  if (!cfg) return
  const heroHeader = doc.querySelector('#layer-storefront .sf-hero-header')
  if (!heroHeader) return
  if (doc.getElementById?.(cfg.id)) return
  const zone = buildDropzoneElement(doc, cfg, {
    listen,
    listeners,
    callbacks,
    getManifest: () => state.currentManifest,
  })
  heroHeader.appendChild(zone)
}

export function ensureLayer1StarterControlsDom({ doc, state, info, listen, triggerStarterLoad }) {
  if (!doc) return
  const starterCfg = state.currentManifest.entryModes.starter
  if (!starterCfg || state.currentManifest.entryModes.primaryHeroMode !== 'starter') return

  const actions = doc.querySelector('#layer-storefront .sf-hero-actions')
  const heroBtn = doc.getElementById?.('btn-hero-start')
  if (!actions || !heroBtn) return

  if (heroBtn.dataset?.[starterCfg.clickBoundDatasetFlag] !== 'true') {
    if (heroBtn.dataset) heroBtn.dataset[starterCfg.clickBoundDatasetFlag] = 'true'
    listen(
      heroBtn,
      'click',
      (e) => {
        if (!state.active) return
        if (heroBtn.dataset?.[starterCfg.heroDatasetFlag] === 'true') {
          e.preventDefault?.()
          e.stopImmediatePropagation?.()
          void triggerStarterLoad()
        }
      },
      true,
    )
  }

  let secondaryStarterBtn = doc.getElementById?.(starterCfg.buttonId)
  const isReturning = Boolean(info?.isReturningUser && info?.latestProject)

  if (!isReturning) {
    heroBtn.textContent = state.busyActions.starter ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
    if (heroBtn.dataset) {
      heroBtn.dataset[starterCfg.heroDatasetFlag] = 'true'
      heroBtn.dataset.entryMode = starterCfg.entryMode
      delete heroBtn.dataset.resumeProjectId
    }
    if (secondaryStarterBtn) {
      secondaryStarterBtn.classList?.add('hidden')
    }
  } else {
    if (heroBtn.dataset) delete heroBtn.dataset[starterCfg.heroDatasetFlag]
    if (!secondaryStarterBtn) {
      secondaryStarterBtn = createEl(doc, 'button', 'sf-btn-secondary', starterCfg.buttonLabel)
      secondaryStarterBtn.type = 'button'
      secondaryStarterBtn.id = starterCfg.buttonId
      listen(secondaryStarterBtn, 'click', () => void triggerStarterLoad())
      const casesBtn = doc.getElementById?.('btn-hero-cases')
      if (casesBtn && casesBtn.parentNode === actions) {
        actions.insertBefore(secondaryStarterBtn, casesBtn)
      } else {
        actions.appendChild(secondaryStarterBtn)
      }
    }
    secondaryStarterBtn.classList?.remove('hidden')
    secondaryStarterBtn.textContent = state.busyActions.starter ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
  }
}

export function applyShellCopyFromManifestDom({
  doc,
  state,
  listen,
  listeners,
  callbacks,
  renderShowcaseMatrix,
  renderShowcaseGallery,
}) {
  if (!doc || !state.active) return
  const m = state.currentManifest

  const brandEl = doc.querySelector('a.sf-brand')
  if (brandEl && m.brand.ariaLabel) brandEl.setAttribute('aria-label', m.brand.ariaLabel)
  setNodeText(doc, '.sf-brand-name', m.brand.name)
  setNodeText(doc, '.sf-brand-wordmark', m.brand.wordmark)
  setNodeText(doc, '.sf-nav-link', m.brand.navAnchorLabel)

  const metaDesc = doc.querySelector('meta[name="description"]')
  if (metaDesc && m.brand.metaDescription) {
    metaDesc.setAttribute('content', m.brand.metaDescription)
  }

  if (m.hero.eyebrow) setNodeText(doc, '.sf-eyebrow-copy', m.hero.eyebrow)

  const heroTitle = doc.getElementById?.('sf-hero-title')
  if (heroTitle && m.hero.titleLines.length > 0) {
    const nodes = []
    m.hero.titleLines.forEach((line, idx) => {
      if (idx > 0) nodes.push(doc.createElement('br'))
      nodes.push(doc.createTextNode(line))
    })
    heroTitle.replaceChildren(...nodes)
  }

  const casesBtn = doc.getElementById?.('btn-hero-cases')
  if (casesBtn && m.ctaActions.heroCases) {
    casesBtn.textContent = m.ctaActions.heroCases
  }

  const stageEl = doc.getElementById?.('hero-teamwork-stage')
  if (stageEl && m.hero.stageAriaLabel) {
    stageEl.setAttribute('aria-label', m.hero.stageAriaLabel)
  }
  setNodeText(doc, '.h3d-studio-pill span:last-child', m.hero.stagePill)

  const beats = m.workflowSteps.beats
  if (beats.length > 0) {
    const roleLabels = beats.map((b) => b.role)
    doc.querySelectorAll('.h3d-role-tag').forEach((node, idx) => {
      if (roleLabels[idx]) node.textContent = roleLabels[idx]
    })
    doc.querySelectorAll('.h3d-fallback-agents span').forEach((node, idx) => {
      if (roleLabels[idx]) node.textContent = roleLabels[idx]
    })
  }

  const stepsNav = doc.getElementById?.('tw-steps')
  if (stepsNav && m.workflowSteps.ariaLabel) {
    stepsNav.setAttribute('aria-label', m.workflowSteps.ariaLabel)
  }
  if (m.workflowSteps.steps.length > 0) {
    doc.querySelectorAll('#tw-steps .h3d-step-label').forEach((node, idx) => {
      if (m.workflowSteps.steps[idx]?.label) {
        node.textContent = m.workflowSteps.steps[idx].label
      }
    })
  }

  setNodeText(doc, '.h3d-fallback strong', m.hero.fallbackTitle)
  setNodeText(doc, '.h3d-fallback p', m.hero.fallbackDescription)

  if (stageEl && beats.length > 0) {
    state.stageObserver?.disconnect?.()
    state.stageObserver = null
    const syncStageBeatCopy = () => {
      if (!state.active || !stageEl) return
      const beatIdx = Math.max(0, Math.min(beats.length - 1, Number(stageEl.dataset?.beat || 0) || 0))
      const data = beats[beatIdx]
      if (!data) return
      const bTag = stageEl.querySelector('.h3d-bubble-tag')
      const bText = stageEl.querySelector('.h3d-bubble-text')
      const sr = stageEl.querySelector('.h3d-sr')
      if (bTag && bTag.textContent !== data.tag) bTag.textContent = data.tag
      if (bText && bText.textContent !== data.text) bText.textContent = data.text
      const srExpected = `${data.tag}：${data.text}`
      if (sr && sr.textContent !== srExpected) sr.textContent = srExpected
    }
    syncStageBeatCopy()
    if (typeof MutationObserver === 'function') {
      state.stageObserver = new MutationObserver(() => syncStageBeatCopy())
      state.stageObserver.observe(stageEl, {
        attributes: true,
        attributeFilter: ['data-beat'],
        childList: true,
        subtree: true,
        characterData: true,
      })
    }
  }

  if (m.brand.backLabel) {
    const backBtn = doc.getElementById?.('btn-back-storefront')
    if (backBtn) {
      backBtn.setAttribute('aria-label', `返回${m.brand.backLabel}`)
      backBtn.title = `返回${m.brand.backLabel}`
      const lbl = backBtn.querySelector('.back-storefront-label')
      if (lbl) lbl.textContent = m.brand.backLabel
    }
  }

  if (m.brand.openCanvasLabel) {
    const openCanvasBtn = doc.getElementById?.('btn-open-canvas')
    if (openCanvasBtn) {
      openCanvasBtn.setAttribute('aria-label', m.brand.openCanvasLabel)
      openCanvasBtn.title = m.brand.openCanvasLabel
      const fullLbl = openCanvasBtn.querySelector('.pill-label-full')
      const compactLbl = openCanvasBtn.querySelector('.pill-label-compact')
      if (fullLbl) fullLbl.textContent = m.brand.openCanvasLabel
      if (compactLbl) compactLbl.textContent = m.brand.openCanvasLabel
    }
  }

  const qu = m.entryModes.quickUpload
  if (qu) {
    setNodeText(doc, '#view-quick-upload .quick-upload-head p', qu.subtitle)
    const quickTitleInput = doc.getElementById?.('quick-title-input')
    if (quickTitleInput && qu.titlePlaceholder) quickTitleInput.placeholder = qu.titlePlaceholder
    const quickNotesInput = doc.getElementById?.('quick-notes-input')
    if (quickNotesInput && qu.notesPlaceholder) quickNotesInput.placeholder = qu.notesPlaceholder
    const quickFilesPreview = doc.getElementById?.('quick-files-preview')
    if (quickFilesPreview && qu.filesPreview) quickFilesPreview.textContent = qu.filesPreview
  }

  setNodeText(doc, '.sf-footer-brand', m.ctaActions.footerBrand)
  setNodeText(doc, '.sf-footer-note', m.ctaActions.footerNote)
  setNodeText(doc, '.sf-footer-legal', m.ctaActions.footerLegal)
  setNodeText(doc, '.sf-footer-cta', m.ctaActions.footerCta)

  ensureLayer1DropzoneDom({ doc, state, listen, listeners, callbacks })
  if (m.showcaseCards.mode === 'matrix') {
    renderShowcaseMatrix()
    const cosmosGrid = doc.getElementById?.('cosmos-grid')
    if (
      cosmosGrid &&
      m.showcaseCards.preserveOnGridMutation &&
      !state.gridObserver &&
      typeof MutationObserver === 'function'
    ) {
      state.gridObserver = new MutationObserver(() => {
        if (state.active && !cosmosGrid.querySelector(`.${m.showcaseCards.matrixGridClass}`)) {
          renderShowcaseMatrix()
        }
      })
      state.gridObserver.observe(cosmosGrid, { childList: true })
    }
  } else if (m.showcaseCards.mode === 'gallery') {
    renderShowcaseGallery()
  }
}
