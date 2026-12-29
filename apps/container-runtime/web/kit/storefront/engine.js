// Mountable Storefront Engine controller orchestrating manifest state, shell adapters, and showcase modals.

import { normalizeStorefrontManifest } from './manifest.js'
import { defaultPresetRegistry, resolveStorefrontPreset } from './presets.js'
import { selectStorefrontViewModel } from './selectors.js'
import {
  applyShellCopyFromManifestDom,
  applyThemeToDocumentDom,
  ensureLayer1StarterControlsDom,
} from './shell-copy.js'
import { bindStorefrontShellEvents } from './shell-events.js'
import {
  closeCaseModalDom,
  openCaseModalDom,
  renderShowcaseGalleryDom,
  renderShowcaseMatrixDom,
} from './showcase.js'
import { renderStorefrontIntoDom } from './standalone-renderer.js'
import { asNonEmptyString } from './utils.js'
import {
  adaptDrawerDomImpl,
  adaptWorkroomChromeDom,
  renderWelcomeViewDom,
  updateReturningUserViewDom,
} from './workroom-adapters.js'

export function createStorefrontEngine({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  manifest: initialManifest = null,
  definition: initialDefinition = null,
  presets = null,
  registry = defaultPresetRegistry,
  heroStageFactory = null,
  bindShellEvents = true,
  formatters = {},
  callbacks = {},
} = {}) {
  const initialResolved = resolveStorefrontPreset({
    definition: initialDefinition || null,
    manifest: initialManifest,
    presets,
    registry,
  }).manifest

  const state = {
    currentDefinition: initialDefinition || null,
    currentManifest: initialResolved,
    active: Boolean(initialManifest || initialDefinition),
    currentLayer: initialResolved.entryModes.storefrontEnabled ? 'storefront' : 'workroom',
    activeFilter: 'all',
    activeCase: null,
    lastModalFocus: null,
    latestResumeProjectId: null,
    lastReturningInfo: null,
    busyActions: { starter: false },
    gridObserver: null,
    stageObserver: null,
    appliedBodyClass: '',
  }

  const listeners = []
  const galleryListeners = []
  const resumeListeners = []
  const renderIntoListeners = []

  const stage = bindShellEvents && doc ? doc.querySelector('#hero-teamwork-stage') : null
  const hero3d =
    stage && state.currentManifest.hero.enable3DStage && typeof heroStageFactory === 'function'
      ? heroStageFactory(stage, { beatDurationMs: state.currentManifest.hero.beatDurationMs })
      : null

  const listenOn = (bucket, element, event, handler, options) => {
    if (!element || typeof element.addEventListener !== 'function') return
    element.addEventListener(event, handler, options)
    bucket.push(() => element.removeEventListener?.(event, handler, options))
  }

  const listen = (element, event, handler, options) =>
    listenOn(listeners, element, event, handler, options)

  const clearBucket = (bucket) => {
    bucket.splice(0).forEach((remove) => remove())
  }

  const bindClick = (selector, callback) => {
    if (!doc) return
    for (const element of doc.querySelectorAll(selector)) {
      listen(element, 'click', (event) => {
        if (typeof element.matches === 'function' && element.matches('a[href^="#"]')) {
          event.preventDefault?.()
        }
        callback(event)
      })
    }
  }

  const disconnectObservers = () => {
    state.gridObserver?.disconnect?.()
    state.gridObserver = null
    state.stageObserver?.disconnect?.()
    state.stageObserver = null
  }

  const syncStarterButtonsBusy = (busy) => {
    state.busyActions.starter = Boolean(busy)
    if (!doc) return
    const starterCfg = state.currentManifest.entryModes.starter
    const welcomeStarterBtnId = state.currentManifest.entryModes.welcomePanel?.starterCard?.buttonId
    for (const id of [starterCfg?.buttonId, welcomeStarterBtnId].filter(Boolean)) {
      const btn = doc.getElementById?.(id)
      if (btn) btn.disabled = Boolean(busy)
    }
    const heroBtn = doc.getElementById?.('btn-hero-start')
    if (heroBtn && starterCfg && heroBtn.dataset?.[starterCfg.heroDatasetFlag] === 'true') {
      heroBtn.disabled = Boolean(busy)
      heroBtn.textContent = busy ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
    }
  }

  const triggerStarterLoad = async () => {
    if (state.busyActions.starter) return
    syncStarterButtonsBusy(true)
    try {
      await callbacks.onLoadStarter?.(state.currentManifest)
    } finally {
      syncStarterButtonsBusy(false)
    }
  }

  const openCaseModal = (caseId) => openCaseModalDom({ doc, state, caseId })
  const closeCaseModal = () => closeCaseModalDom({ doc, state })
  const renderShowcaseMatrix = () => renderShowcaseMatrixDom({ doc, state })
  const renderShowcaseGallery = () =>
    renderShowcaseGalleryDom({
      doc,
      win,
      state,
      galleryListeners,
      listenOn,
      clearBucket,
      callbacks,
      openCaseModal,
    })

  const ensureLayer1StarterControls = (info) =>
    ensureLayer1StarterControlsDom({ doc, state, info, listen, triggerStarterLoad })

  const applyShellCopyFromManifest = () =>
    applyShellCopyFromManifestDom({
      doc,
      state,
      listen,
      listeners,
      callbacks,
      renderShowcaseMatrix,
      renderShowcaseGallery,
    })

  const showStorefront = ({ preserveScroll = false } = {}) => {
    state.currentLayer = 'storefront'
    if (!doc) return
    doc.querySelector('#layer-storefront')?.classList?.remove('hidden')
    doc.querySelector('#app')?.classList?.add('hidden')
    doc.body?.classList?.remove('is-workroom-mode')
    hero3d?.resume?.()
    if (typeof win?.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => hero3d?.resize?.())
    }
    if (!preserveScroll) win?.scrollTo?.({ top: 0, behavior: 'smooth' })
  }

  const showWorkroom = () => {
    state.currentLayer = 'workroom'
    hero3d?.pause?.()
    if (!doc) return
    doc.querySelector('#layer-storefront')?.classList?.add('hidden')
    doc.querySelector('#app')?.classList?.remove('hidden')
    doc.body?.classList?.add('is-workroom-mode')
  }

  const updateReturningUserView = (opts = {}) =>
    updateReturningUserViewDom({
      doc,
      state,
      formatters,
      callbacks,
      resumeListeners,
      listenOn,
      clearBucket,
      ensureLayer1StarterControls,
      ...opts,
    })

  const syncReturningView = (info) => {
    state.lastReturningInfo = info || null
    if (!state.active) return
    applyShellCopyFromManifest()
    ensureLayer1StarterControls(info)
  }

  const renderWelcomeView = () =>
    renderWelcomeViewDom({ doc, state, listen, listeners, callbacks, triggerStarterLoad })

  const adaptWorkroomChrome = (opts = {}) => adaptWorkroomChromeDom({ doc, state, ...opts })
  const adaptDrawerDom = (opts = {}) => adaptDrawerDomImpl({ doc, state, ...opts })

  const renderInto = (containerEl, opts = {}) =>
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

  const applyManifest = (nextManifest, definition = state.currentDefinition) => {
    state.currentDefinition = definition || state.currentDefinition
    state.currentManifest = normalizeStorefrontManifest(nextManifest, state.currentDefinition)
    state.active = true
    applyThemeToDocumentDom({ doc, state, manifest: state.currentManifest, enabled: true })
    applyShellCopyFromManifest()
    ensureLayer1StarterControls(state.lastReturningInfo)
    return state.currentManifest
  }

  const applyDefinition = (definition, { presetMatcher = null, manifestOverride = null } = {}) => {
    state.currentDefinition = definition || null
    if (typeof presetMatcher === 'function') {
      const matched = Boolean(presetMatcher(definition))
      state.active = matched
      if (!matched) {
        applyThemeToDocumentDom({ doc, state, manifest: state.currentManifest, enabled: false })
        disconnectObservers()
        return { active: false, manifest: state.currentManifest }
      }
      if (manifestOverride) {
        state.currentManifest = normalizeStorefrontManifest(manifestOverride, definition)
      }
      applyThemeToDocumentDom({ doc, state, manifest: state.currentManifest, enabled: true })
      applyShellCopyFromManifest()
      ensureLayer1StarterControls(state.lastReturningInfo)
      return { active: true, manifest: state.currentManifest }
    }

    const resolved = resolveStorefrontPreset({
      definition,
      manifest: manifestOverride,
      presets,
      registry,
    })
    state.currentManifest = resolved.manifest
    state.active = true
    applyThemeToDocumentDom({
      doc,
      state,
      manifest: state.currentManifest,
      enabled: state.currentManifest.entryModes.storefrontEnabled,
    })
    if (state.currentManifest.entryModes.storefrontEnabled) {
      applyShellCopyFromManifest()
      ensureLayer1StarterControls(state.lastReturningInfo)
    }
    return { active: true, manifest: state.currentManifest, source: resolved.source }
  }

  const setFilter = (nextFilter) => {
    state.activeFilter = asNonEmptyString(nextFilter, 'all')
    renderShowcaseGallery()
    callbacks.onSelectFilter?.(state.activeFilter)
  }

  if (bindShellEvents && doc) {
    bindStorefrontShellEvents({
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
    })
  }

  const destroy = () => {
    disconnectObservers()
    hero3d?.destroy?.()
    clearBucket(galleryListeners)
    clearBucket(resumeListeners)
    clearBucket(renderIntoListeners)
    clearBucket(listeners)
  }

  return {
    isActive: () => state.active,
    isEnabled: () => state.currentManifest.entryModes.storefrontEnabled,
    getManifest: () => state.currentManifest,
    getDefinition: () => state.currentDefinition,
    getReturningState: () => state.lastReturningInfo,
    getViewModel: () =>
      selectStorefrontViewModel({
        manifest: state.currentManifest,
        definition: state.currentDefinition,
        returningState: state.lastReturningInfo,
        activeFilter: state.activeFilter,
        activeCaseId: state.activeCase?.id || null,
        busyActions: state.busyActions,
        layer: state.currentLayer,
      }),
    applyManifest,
    applyDefinition,
    setFilter,
    setActionBusy: (actionId, busy) => {
      if (actionId === 'starter') syncStarterButtonsBusy(busy)
      else state.busyActions[actionId] = Boolean(busy)
    },
    showStorefront,
    showWorkroom,
    openCaseModal,
    closeCaseModal,
    updateReturningUserView,
    syncReturningView,
    renderWelcomeView,
    renderInto,
    adaptWorkroomChrome,
    adaptDrawerDom,
    hero3d,
    destroy,
  }
}
