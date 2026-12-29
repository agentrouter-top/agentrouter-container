// Declarative storefront manifest normalization (pricing preview, showcase items, dropzone, welcome panel).

import {
  DEFAULT_CTA_ACTIONS,
  DEFAULT_SHOWCASE_LABELS,
  asNonEmptyString,
  asPlainObject,
  asStringArray,
  formatPriceCredits,
} from './utils.js'

function derivePricingPreview(rawPricing, definition) {
  const pricing = asPlainObject(rawPricing)
  const policy = asPlainObject(definition?.pricingPolicy)
  const primitives = Array.isArray(definition?.primitives) ? definition.primitives : []
  const billingPrimitive = primitives.find((p) => p && p.id === 'billing_credits')
  const billingEnabled = billingPrimitive ? billingPrimitive.enabled !== false : true

  const currency = asNonEmptyString(pricing.currency || policy.currency, 'CNY')
  const creditsPerYuan = Number(pricing.creditsPerYuan || policy.creditsPerYuan || 100) || 100

  let plans = []
  if (Array.isArray(pricing.plans) && pricing.plans.length > 0) {
    plans = pricing.plans
      .filter((p) => p && typeof p === 'object')
      .map((p, idx) => ({
        id: asNonEmptyString(p.id, `plan-${idx + 1}`),
        label: asNonEmptyString(p.label, `方案 ${idx + 1}`),
        priceLabel:
          asNonEmptyString(p.priceLabel) ||
          (p.priceCredits !== undefined
            ? formatPriceCredits(p.priceCredits, currency, creditsPerYuan, p.period ? `/${p.period}` : '')
            : p.credits !== undefined
              ? formatPriceCredits(p.credits, currency, creditsPerYuan)
              : ''),
        summary: asNonEmptyString(p.summary),
        badge: asNonEmptyString(p.badge),
        period: asNonEmptyString(p.period),
      }))
  } else if (billingEnabled) {
    const monthlyPlans = Array.isArray(policy.monthlyPlans) ? policy.monthlyPlans : []
    const tiers = Array.isArray(policy.tiers) ? policy.tiers : []
    for (const plan of monthlyPlans) {
      if (!plan || typeof plan !== 'object') continue
      plans.push({
        id: asNonEmptyString(plan.id, `monthly-${plans.length + 1}`),
        label: asNonEmptyString(plan.label),
        priceLabel: formatPriceCredits(plan.priceCredits, currency, creditsPerYuan, '/月'),
        summary: asNonEmptyString(plan.summary),
        badge: asNonEmptyString(plan.badge),
        period: '月',
      })
    }
    for (const tier of tiers) {
      if (!tier || typeof tier !== 'object') continue
      plans.push({
        id: asNonEmptyString(tier.id, `tier-${plans.length + 1}`),
        label: asNonEmptyString(tier.label),
        priceLabel: formatPriceCredits(tier.credits, currency, creditsPerYuan),
        summary: asNonEmptyString(tier.summary),
        badge: asNonEmptyString(tier.badge),
        period: '',
      })
    }
  }

  const enabled =
    typeof pricing.enabled === 'boolean'
      ? pricing.enabled
      : billingEnabled && plans.length > 0

  return {
    enabled,
    currency,
    creditsPerYuan,
    headline: asNonEmptyString(pricing.headline),
    subtitle: asNonEmptyString(pricing.subtitle),
    plans: enabled ? plans : [],
  }
}

function normalizeShowcaseItem(item, index) {
  if (!item || typeof item !== 'object') return null
  return {
    id: asNonEmptyString(item.id, `showcase-${index + 1}`),
    title: asNonEmptyString(item.title),
    category: asNonEmptyString(item.category),
    categoryKey: asNonEmptyString(item.categoryKey, 'all'),
    badge: asNonEmptyString(item.badge || item.category),
    description: asNonEmptyString(item.description || item.structureHint),
    metrics: asNonEmptyString(item.metrics),
    metaText: asNonEmptyString(item.metaText),
    cover: asNonEmptyString(item.cover),
    ratio: asNonEmptyString(item.ratio, 'ratio-4-5'),
    column: Number.isInteger(item.column) && item.column >= 0 ? item.column : null,
    filename: asNonEmptyString(item.filename),
    versionLabel: asNonEmptyString(item.versionLabel, 'v0.1'),
    structureHint: asNonEmptyString(item.structureHint),
    stats: asPlainObject(item.stats),
    outline: Array.isArray(item.outline) ? item.outline.map((x) => String(x ?? '')) : [],
    excerpt: item.excerpt && typeof item.excerpt === 'object'
      ? {
          heading: asNonEmptyString(item.excerpt.heading),
          body: asNonEmptyString(item.excerpt.body),
        }
      : null,
    trail: Array.isArray(item.trail)
      ? item.trail
          .filter((entry) => entry && typeof entry === 'object')
          .map((entry) => ({
            role: asNonEmptyString(entry.role),
            action: asNonEmptyString(entry.action),
            detail: asNonEmptyString(entry.detail),
          }))
      : [],
    files: Array.isArray(item.files)
      ? item.files
          .filter((file) => file && typeof file === 'object')
          .map((file) => ({
            name: asNonEmptyString(file.name),
            role: asNonEmptyString(file.role),
            size: asNonEmptyString(file.size),
          }))
      : [],
    raw: item.raw || item,
  }
}

function normalizeDropzoneConfig(raw) {
  if (!raw || typeof raw !== 'object') return null
  const exts = asStringArray(raw.acceptExtensions).map((ext) =>
    ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`,
  )
  return {
    id: asNonEmptyString(raw.id, 'sf-dropzone'),
    inputId: asNonEmptyString(raw.inputId, 'sf-dropzone-input'),
    buttonId: asNonEmptyString(raw.buttonId, 'btn-sf-dropzone-upload'),
    className: asNonEmptyString(raw.className, 'sf-dropzone'),
    copyClassName: asNonEmptyString(raw.copyClassName, 'sf-dropzone-copy'),
    titleClassName: asNonEmptyString(raw.titleClassName, 'sf-dropzone-title'),
    subClassName: asNonEmptyString(raw.subClassName, 'sf-dropzone-sub'),
    buttonClassName: asNonEmptyString(raw.buttonClassName, 'sf-dropzone-btn'),
    title: asNonEmptyString(raw.title),
    subtitle: asNonEmptyString(raw.subtitle),
    buttonLabel: asNonEmptyString(raw.buttonLabel, '选择文件'),
    acceptExtensions: exts,
    multiple: raw.multiple !== false,
    invalidFileToast: asNonEmptyString(raw.invalidFileToast),
    partialIgnoredToast: asNonEmptyString(raw.partialIgnoredToast),
    boundDatasetKey: asNonEmptyString(raw.boundDatasetKey, 'sfDropzoneBound'),
  }
}

function normalizeWelcomePanel(raw) {
  if (!raw || typeof raw !== 'object') return null
  const starterCard = asPlainObject(raw.starterCard)
  const dropzone = raw.dropzone ? normalizeDropzoneConfig(raw.dropzone) : null
  return {
    id: asNonEmptyString(raw.id, 'sf-welcome-panel'),
    className: asNonEmptyString(raw.className, 'sf-welcome-panel'),
    kicker: asNonEmptyString(raw.kicker),
    heading: asNonEmptyString(raw.heading),
    subtitle: asNonEmptyString(raw.subtitle),
    blankButtonLabel: asNonEmptyString(raw.blankButtonLabel),
    starterCard: starterCard.title || starterCard.buttonLabel
      ? {
          className: asNonEmptyString(starterCard.className, 'sf-welcome-starter-card'),
          kickerClassName: asNonEmptyString(starterCard.kickerClassName, 'sf-welcome-starter-kicker'),
          titleClassName: asNonEmptyString(starterCard.titleClassName, 'sf-welcome-starter-title'),
          descClassName: asNonEmptyString(starterCard.descClassName, 'sf-welcome-starter-desc'),
          actionsClassName: asNonEmptyString(starterCard.actionsClassName, 'sf-welcome-starter-actions'),
          kicker: asNonEmptyString(starterCard.kicker),
          title: asNonEmptyString(starterCard.title),
          description: asNonEmptyString(starterCard.description),
          buttonId: asNonEmptyString(starterCard.buttonId, 'btn-sf-welcome-starter'),
          buttonLabel: asNonEmptyString(starterCard.buttonLabel),
          buttonClassName: asNonEmptyString(starterCard.buttonClassName, 'btn btn-primary btn-touch'),
        }
      : null,
    dropzone,
  }
}

export function normalizeStorefrontManifest(rawManifest = null, definition = null) {
  const def = asPlainObject(definition)
  const defManifest = asPlainObject(def.metadata?.storefront || def.storefront)
  const input = asPlainObject(rawManifest)
  const merged = {
    ...defManifest,
    ...input,
    themeVariant:
      typeof input.themeVariant === 'string'
        ? { id: input.themeVariant }
        : { ...asPlainObject(defManifest.themeVariant), ...asPlainObject(input.themeVariant) },
    brand: { ...asPlainObject(defManifest.brand), ...asPlainObject(input.brand) },
    hero: { ...asPlainObject(defManifest.hero), ...asPlainObject(input.hero) },
    workflowSteps: { ...asPlainObject(defManifest.workflowSteps), ...asPlainObject(input.workflowSteps) },
    showcaseCards: { ...asPlainObject(defManifest.showcaseCards), ...asPlainObject(input.showcaseCards) },
    pricingPreview: { ...asPlainObject(defManifest.pricingPreview), ...asPlainObject(input.pricingPreview) },
    ctaActions: { ...asPlainObject(defManifest.ctaActions), ...asPlainObject(input.ctaActions) },
    entryModes: { ...asPlainObject(defManifest.entryModes), ...asPlainObject(input.entryModes) },
  }

  const branding = asPlainObject(def.branding)
  const storefrontEnabled =
    typeof merged.entryModes.storefrontEnabled === 'boolean'
      ? merged.entryModes.storefrontEnabled
      : def.canvasPolicy?.storefrontEnabled !== false

  const rawTitle = asNonEmptyString(merged.hero.title || branding.title || def.name)
  const rawTitleLines = Array.isArray(merged.hero.titleLines) && merged.hero.titleLines.length > 0
    ? merged.hero.titleLines.map((line) => String(line ?? '').trim()).filter(Boolean)
    : rawTitle
      ? rawTitle.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : []

  const rawValueProps = Array.isArray(input.valueProps)
    ? input.valueProps
    : Array.isArray(defManifest.valueProps)
      ? defManifest.valueProps
      : []
  const valueProps = rawValueProps
    .filter((vp) => vp && typeof vp === 'object')
    .map((vp, idx) => ({
      id: asNonEmptyString(vp.id, `vp-${idx + 1}`),
      badge: asNonEmptyString(vp.badge),
      title: asNonEmptyString(vp.title),
      description: asNonEmptyString(vp.description),
      metric: asNonEmptyString(vp.metric),
    }))

  const rawSteps = Array.isArray(merged.workflowSteps.steps) && merged.workflowSteps.steps.length > 0
    ? merged.workflowSteps.steps
    : Array.isArray(def.stages)
      ? def.stages
      : []
  const steps = rawSteps
    .map((step, idx) => {
      if (typeof step === 'string') {
        return {
          id: `step-${idx + 1}`,
          index: String(idx + 1).padStart(2, '0'),
          label: step.trim(),
          description: '',
        }
      }
      if (!step || typeof step !== 'object') return null
      return {
        id: asNonEmptyString(step.id, `step-${idx + 1}`),
        index: asNonEmptyString(step.index, String(idx + 1).padStart(2, '0')),
        label: asNonEmptyString(step.label),
        description: asNonEmptyString(step.description),
      }
    })
    .filter((s) => s && s.label)

  const rawBeats = Array.isArray(merged.workflowSteps.beats) && merged.workflowSteps.beats.length > 0
    ? merged.workflowSteps.beats
    : Array.isArray(def.agentProfile?.specialists)
      ? def.agentProfile.specialists.map((sp) => ({
          role: sp.label,
          tag: sp.label,
          text: sp.description,
          tone: sp.tone || 'indigo',
        }))
      : []
  const beats = rawBeats
    .filter((b) => b && typeof b === 'object')
    .map((b) => ({
      role: asNonEmptyString(b.role),
      tag: asNonEmptyString(b.tag || b.role),
      text: asNonEmptyString(b.text),
      tone: asNonEmptyString(b.tone, 'indigo'),
    }))
    .filter((b) => b.role || b.text)

  const showcaseRaw = merged.showcaseCards
  const showcaseItems = Array.isArray(showcaseRaw.items)
    ? showcaseRaw.items.map(normalizeShowcaseItem).filter(Boolean)
    : []
  const showcaseMode = asNonEmptyString(
    showcaseRaw.mode,
    !storefrontEnabled ? 'none' : showcaseItems.length > 0 ? 'gallery' : 'none',
  )
  const showcaseCategories = Array.isArray(showcaseRaw.categories)
    ? showcaseRaw.categories
        .filter((cat) => cat && typeof cat === 'object')
        .map((cat) => ({
          key: asNonEmptyString(cat.key, 'all'),
          label: asNonEmptyString(cat.label),
        }))
        .filter((cat) => cat.label)
    : []

  const showcaseLabels = {
    ...DEFAULT_SHOWCASE_LABELS,
    ...asPlainObject(showcaseRaw.labels),
  }

  const ctaActions = {
    ...DEFAULT_CTA_ACTIONS,
    ...asPlainObject(merged.ctaActions),
  }

  const entryModesRaw = merged.entryModes
  const starterRaw = asPlainObject(entryModesRaw.starter)
  const primaryHeroMode = asNonEmptyString(entryModesRaw.primaryHeroMode, 'new_project')

  return {
    id: asNonEmptyString(def.id || merged.id, 'default-storefront'),
    version: asNonEmptyString(def.version || merged.version, '1.0.0'),
    themeVariant: {
      id: asNonEmptyString(merged.themeVariant.id, 'default'),
      accentColor: asNonEmptyString(merged.themeVariant.accentColor || branding.accentColor),
      bodyClass: asNonEmptyString(merged.themeVariant.bodyClass),
      dataTheme: asNonEmptyString(merged.themeVariant.dataTheme),
      surfaceStyle: asNonEmptyString(merged.themeVariant.surfaceStyle, 'editorial'),
    },
    brand: {
      name: asNonEmptyString(merged.brand.name),
      wordmark: asNonEmptyString(merged.brand.wordmark || branding.title || def.name),
      ariaLabel: asNonEmptyString(merged.brand.ariaLabel),
      metaDescription: asNonEmptyString(merged.brand.metaDescription || def.description),
      navAnchorLabel: asNonEmptyString(merged.brand.navAnchorLabel),
      backLabel: asNonEmptyString(merged.brand.backLabel),
      openCanvasLabel: asNonEmptyString(merged.brand.openCanvasLabel),
    },
    hero: {
      eyebrow: asNonEmptyString(merged.hero.eyebrow || branding.subtitle),
      title: rawTitleLines.join(' ') || rawTitle,
      titleLines: rawTitleLines,
      subtitle: asNonEmptyString(merged.hero.subtitle || branding.welcomeCopy),
      stageAriaLabel: asNonEmptyString(merged.hero.stageAriaLabel),
      stagePill: asNonEmptyString(merged.hero.stagePill || def.agentProfile?.teamHeadline),
      fallbackTitle: asNonEmptyString(merged.hero.fallbackTitle || branding.title || def.name),
      fallbackDescription: asNonEmptyString(merged.hero.fallbackDescription || branding.subtitle),
      enable3DStage: merged.hero.enable3DStage !== false,
      beatDurationMs: Number(merged.hero.beatDurationMs || 4800) || 4800,
    },
    valueProps,
    workflowSteps: {
      ariaLabel: asNonEmptyString(merged.workflowSteps.ariaLabel),
      steps,
      beats,
    },
    showcaseCards: {
      mode: showcaseMode,
      kicker: asNonEmptyString(showcaseRaw.kicker),
      title: asNonEmptyString(showcaseRaw.title),
      subtitle: asNonEmptyString(showcaseRaw.subtitle),
      hideFilters: typeof showcaseRaw.hideFilters === 'boolean'
        ? showcaseRaw.hideFilters
        : showcaseMode === 'matrix',
      categories: showcaseCategories,
      items: showcaseItems,
      matrixGridClass: asNonEmptyString(showcaseRaw.matrixGridClass, 'sf-showcase-matrix'),
      matrixCardClass: asNonEmptyString(showcaseRaw.matrixCardClass, 'sf-showcase-card'),
      matrixBadgeClass: asNonEmptyString(showcaseRaw.matrixBadgeClass, 'sf-showcase-badge'),
      matrixTitleClass: asNonEmptyString(showcaseRaw.matrixTitleClass, 'sf-showcase-title'),
      matrixDescClass: asNonEmptyString(showcaseRaw.matrixDescClass, 'sf-showcase-desc'),
      matrixMetricsClass: asNonEmptyString(showcaseRaw.matrixMetricsClass, 'sf-showcase-metrics'),
      preserveOnGridMutation: showcaseRaw.preserveOnGridMutation === true,
      labels: showcaseLabels,
    },
    pricingPreview: derivePricingPreview(merged.pricingPreview, def),
    ctaActions,
    entryModes: {
      storefrontEnabled,
      allowBlankProject:
        typeof entryModesRaw.allowBlankProject === 'boolean'
          ? entryModesRaw.allowBlankProject
          : storefrontEnabled,
      workspaceAccess: asNonEmptyString(
        entryModesRaw.workspaceAccess || def.spacePolicy?.workspaceAccess,
        'subject_only',
      ),
      primaryHeroMode,
      starter: primaryHeroMode === 'starter' || starterRaw.buttonLabel
        ? {
            buttonId: asNonEmptyString(starterRaw.buttonId, 'btn-storefront-starter'),
            buttonLabel: asNonEmptyString(starterRaw.buttonLabel || ctaActions.heroStart),
            buttonBusyLabel: asNonEmptyString(starterRaw.buttonBusyLabel || ctaActions.heroStartBusy),
            entryMode: asNonEmptyString(starterRaw.entryMode, 'starter'),
            heroDatasetFlag: asNonEmptyString(starterRaw.heroDatasetFlag, 'storefrontStarter'),
            clickBoundDatasetFlag: asNonEmptyString(starterRaw.clickBoundDatasetFlag, 'storefrontStarterBound'),
          }
        : null,
      dropzone: normalizeDropzoneConfig(entryModesRaw.dropzone),
      welcomePanel: normalizeWelcomePanel(entryModesRaw.welcomePanel),
      quickUpload: entryModesRaw.quickUpload && typeof entryModesRaw.quickUpload === 'object'
        ? {
            subtitle: asNonEmptyString(entryModesRaw.quickUpload.subtitle),
            titlePlaceholder: asNonEmptyString(entryModesRaw.quickUpload.titlePlaceholder),
            notesPlaceholder: asNonEmptyString(entryModesRaw.quickUpload.notesPlaceholder),
            filesPreview: asNonEmptyString(entryModesRaw.quickUpload.filesPreview),
          }
        : null,
      workroomChrome: entryModesRaw.workroomChrome && typeof entryModesRaw.workroomChrome === 'object'
        ? entryModesRaw.workroomChrome
        : null,
      drawer: entryModesRaw.drawer && typeof entryModesRaw.drawer === 'object'
        ? entryModesRaw.drawer
        : null,
      emptyQueueCopy: asNonEmptyString(entryModesRaw.emptyQueueCopy || branding.welcomeCopy),
    },
  }
}
