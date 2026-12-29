// Headless Storefront Selectors (returning-user state & framework-agnostic view-model).

import { normalizeStorefrontManifest } from './manifest.js'
import { defaultIsProjectClosed, truncateProjectTitle } from './utils.js'

export function selectReturningUserState({
  me = null,
  projects = [],
  rememberedProjectId = null,
  maxRecent = 4,
  isClosed = defaultIsProjectClosed,
} = {}) {
  if (!me?.authenticated || !Array.isArray(projects) || projects.length === 0) {
    return {
      isReturningUser: false,
      latestProject: null,
      recentProjects: [],
      totalCount: 0,
    }
  }

  const resumable = projects.filter((p) => p && p.id && !p.purgedAt)
  if (resumable.length === 0) {
    return {
      isReturningUser: false,
      latestProject: null,
      recentProjects: [],
      totalCount: 0,
    }
  }

  const byRecency = [...resumable].sort((a, b) => {
    const aClosed = isClosed(a) ? 1 : 0
    const bClosed = isClosed(b) ? 1 : 0
    if (aClosed !== bClosed) return aClosed - bClosed
    return String(b.updatedAt || b.createdAt || '').localeCompare(
      String(a.updatedAt || a.createdAt || ''),
    )
  })

  // Keep returning users in their remembered repo even when a milestone was accepted (`completed`),
  // only skipping hard-cancelled or purged repos.
  const remembered =
    rememberedProjectId &&
    byRecency.find((p) => p.id === rememberedProjectId && p.status !== 'cancelled' && !p.purgedAt)
  const latestProject = remembered || byRecency[0] || null

  const recentProjects = latestProject
    ? [latestProject, ...byRecency.filter((p) => p.id !== latestProject.id)].slice(0, maxRecent)
    : byRecency.slice(0, maxRecent)

  return {
    isReturningUser: Boolean(latestProject),
    latestProject,
    recentProjects,
    totalCount: resumable.length,
  }
}

export function selectStorefrontViewModel({
  manifest = null,
  definition = null,
  returningState = null,
  activeFilter = 'all',
  activeCaseId = null,
  busyActions = {},
  layer = 'storefront',
} = {}) {
  const norm = manifest?.entryModes && manifest?.showcaseCards
    ? manifest
    : normalizeStorefrontManifest(manifest, definition)

  const returning = returningState || {
    isReturningUser: false,
    latestProject: null,
    recentProjects: [],
    totalCount: 0,
  }
  const isReturning = Boolean(returning.isReturningUser && returning.latestProject)
  const isStarterBusy = Boolean(busyActions?.starter)
  const starterCfg = norm.entryModes.starter

  const filteredItems =
    activeFilter === 'all'
      ? norm.showcaseCards.items
      : norm.showcaseCards.items.filter((item) => item.categoryKey === activeFilter)

  const normalizedCaseId = String(activeCaseId ?? '').trim()
  const activeCase = normalizedCaseId
    ? norm.showcaseCards.items.find((item) => item.id === normalizedCaseId) || null
    : null

  let heroPrimaryLabel = norm.ctaActions.heroStart
  let heroPrimaryMode = norm.entryModes.primaryHeroMode
  let heroPrimaryTitle = ''
  if (isReturning) {
    const shortTitle = truncateProjectTitle(
      returning.latestProject.title,
      16,
      norm.ctaActions.resumeFallbackTitle,
    )
    heroPrimaryLabel = `${norm.ctaActions.heroResumePrefix}${shortTitle}`
    heroPrimaryMode = 'resume'
    heroPrimaryTitle = `${norm.ctaActions.heroResumePrefix}${returning.latestProject.title}`
  } else if (norm.entryModes.primaryHeroMode === 'starter' && starterCfg) {
    heroPrimaryLabel = isStarterBusy ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
    heroPrimaryMode = starterCfg.entryMode
  }

  return {
    id: norm.id,
    version: norm.version,
    enabled: norm.entryModes.storefrontEnabled,
    layer: norm.entryModes.storefrontEnabled ? layer : 'workroom',
    theme: norm.themeVariant,
    brand: norm.brand,
    nav: {
      workroomLabel: isReturning ? norm.ctaActions.navWorkroomReturning : norm.ctaActions.navWorkroomNew,
      // Hero already renders the secondary New Project CTA for returning users; keep topbar single-CTA clean
      showNewProjectButton: false,
      newProjectLabel: norm.ctaActions.navNewProject,
      anchorLabel: norm.brand.navAnchorLabel,
    },
    hero: {
      ...norm.hero,
      primaryAction: {
        label: heroPrimaryLabel,
        title: heroPrimaryTitle,
        mode: heroPrimaryMode,
        resumeProjectId: isReturning ? returning.latestProject.id : null,
        disabled: heroPrimaryMode !== 'resume' && norm.entryModes.primaryHeroMode === 'starter' && isStarterBusy,
      },
      showNewProjectSecondary: isReturning,
      showCasesSecondary: !isReturning,
      showStarterSecondary: isReturning && Boolean(starterCfg),
      starterSecondaryLabel: starterCfg
        ? (isStarterBusy ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel)
        : '',
      dropzone: norm.entryModes.dropzone,
    },
    valueProps: norm.valueProps,
    workflowSteps: norm.workflowSteps,
    showcase: {
      ...norm.showcaseCards,
      activeFilter,
      filteredItems,
      activeCase,
    },
    pricingPreview: norm.pricingPreview,
    returning: {
      ...returning,
      visible: isReturning && norm.entryModes.storefrontEnabled,
      latestBadge: norm.ctaActions.resumeCardLatestBadge,
      cardCta: norm.ctaActions.resumeCardCta,
    },
    welcome: {
      panel: norm.entryModes.welcomePanel,
      allowBlankProject: norm.entryModes.allowBlankProject,
      emptyQueueCopy: norm.entryModes.emptyQueueCopy,
    },
    footer: {
      brand: norm.ctaActions.footerBrand || norm.brand.name,
      note: norm.ctaActions.footerNote,
      legal: norm.ctaActions.footerLegal,
      cta: norm.ctaActions.footerCta,
    },
    ctaActions: norm.ctaActions,
    entryModes: norm.entryModes,
  }
}
