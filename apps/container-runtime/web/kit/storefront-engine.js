// Unified Declarative JSON-Driven Storefront Rendering & State Engine.
// 100% recipe-agnostic, framework-free core with clean Headless Selector + Mountable DOM Renderer boundary.
// External Vue/React/Nuxt apps can import headless exports directly without a DOM; host shells mount via createStorefrontEngine.

const RATIO_CLASSES = ['ratio-4-5', 'ratio-16-11', 'ratio-3-4', 'ratio-4-3', 'ratio-5-4']

const DEFAULT_CTA_ACTIONS = Object.freeze({
  navWorkroomNew: '进入工作间',
  navWorkroomReturning: '进入工作台',
  navNewProject: '新建项目',
  heroStart: '开始项目',
  heroStartBusy: '正在加载…',
  heroResumePrefix: '继续上次项目：',
  heroNewProject: '新建项目',
  heroCases: '查看示例 ↓',
  resumeCardLatestBadge: '最近工作',
  resumeCardTitlePrefix: '继续项目：',
  resumeCardCta: '继续 →',
  resumeFallbackTitle: '最近项目',
  footerBrand: '',
  footerNote: '',
  footerLegal: '',
  footerCta: '立即开始 →',
})

const DEFAULT_SHOWCASE_LABELS = Object.freeze({
  viewHint: '查看详情 ↗',
  quickStart: '以此范本开始 →',
  quickStartAriaPrefix: '直接以此范本开始：',
  quickStartAriaSuffix: '',
  itemAriaPrefix: '查看示例：',
  imageAltSuffix: '',
  modalUseCta: '以此范本开始定制',
  modalFooterTemplate: '点击后立即展开《{filename}》（{versionLabel}）。',
  modalStatLabels: Object.freeze([
    ['agents', '协同规模'],
    ['caught', '质检拦截'],
    ['cycle', '交付周期'],
    ['volume', '成稿体量'],
  ]),
  cardMetaFormatter: null,
})

// ---- Pure Utility Helpers -----------------------------------------------------------------------------

function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asNonEmptyString(value, fallback = '') {
  const s = String(value ?? '').trim()
  return s || fallback
}

function asStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item ?? '').trim()).filter(Boolean)
}

export function getFileExtension(filename) {
  const clean = String(filename || '').trim().toLowerCase()
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return ''
  return clean.slice(dot)
}

export function isSafeAssetUrl(url) {
  const value = String(url ?? '').trim()
  if (!value) return false
  if (/[\r\n"'()<>\\]/.test(value)) return false
  if (value.startsWith('/') && !value.startsWith('//')) return true
  if (value.startsWith('./') || value.startsWith('../')) return true
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return true
    if (parsed.protocol === 'data:' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) return true
    return false
  } catch {
    return false
  }
}

export function defaultIsProjectClosed(project) {
  if (!project) return false
  return Boolean(project.purgedAt) || project.status === 'cancelled'
}

export function truncateProjectTitle(title, maxChars = 16, fallback = '') {
  const clean = String(title || '').trim()
  if (!clean) return fallback
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(4, maxChars - 1)).trimEnd()}…`
}

function formatPriceCredits(credits, currency = 'CNY', creditsPerYuan = 100, suffix = '') {
  const amount = Number(credits || 0) / Number(creditsPerYuan || 100)
  if (!Number.isFinite(amount)) return ''
  const symbol = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : '¥'
  const numStr = Number.isInteger(amount) ? String(amount) : amount.toFixed(2)
  return `${symbol}${numStr}${suffix}`
}

function formatTemplate(template, vars) {
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : '',
  )
}

function formatCompactCount(n) {
  const num = Number(n || 0)
  if (!Number.isFinite(num) || num <= 0) return '0'
  return num >= 10_000 ? `${Math.round(num / 10_000)} 万` : num.toLocaleString('zh-CN')
}

// ---- Headless Returning User Selector -----------------------------------------------------------------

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

// ---- Declarative Manifest Normalization ---------------------------------------------------------------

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

  const normalized = {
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

  return normalized
}

// ---- Declarative Storefront Preset Registry -----------------------------------------------------------

export function matchesStorefrontPreset(preset, definition) {
  if (!preset || !definition) return false
  const matcher = preset.match
  if (typeof matcher === 'function') {
    return Boolean(matcher(definition))
  }
  if (!matcher || typeof matcher !== 'object') {
    return Boolean(preset.id && definition.id && preset.id === definition.id)
  }
  if (Array.isArray(matcher.recipeIds) && definition.id && matcher.recipeIds.includes(definition.id)) {
    return true
  }
  if (
    Array.isArray(matcher.canvasPluginIds) &&
    definition.canvasPluginId &&
    matcher.canvasPluginIds.includes(definition.canvasPluginId)
  ) {
    return true
  }
  if (
    Array.isArray(matcher.recipeFamilies) &&
    definition.metadata?.recipeFamily &&
    matcher.recipeFamilies.includes(definition.metadata.recipeFamily)
  ) {
    return true
  }
  return false
}

export function createStorefrontPresetRegistry() {
  const entries = new Map()

  function register(presetId, descriptor) {
    const id = asNonEmptyString(presetId)
    if (!id || !descriptor || typeof descriptor !== 'object') {
      throw new Error('registerStorefrontPreset requires a non-empty presetId and descriptor object')
    }
    const entry = {
      id,
      priority: Number(descriptor.priority ?? 0) || 0,
      match: descriptor.match || { recipeIds: [id] },
      manifest: descriptor.manifest || descriptor,
    }
    entries.set(id, entry)
    return entry
  }

  function unregister(presetId) {
    return entries.delete(asNonEmptyString(presetId))
  }

  function list() {
    return Array.from(entries.values()).sort((a, b) => b.priority - a.priority)
  }

  function get(presetId) {
    return entries.get(asNonEmptyString(presetId)) || null
  }

  function clear() {
    entries.clear()
  }

  return { register, unregister, list, get, clear }
}

const defaultPresetRegistry = createStorefrontPresetRegistry()

export function registerStorefrontPreset(presetId, descriptor) {
  return defaultPresetRegistry.register(presetId, descriptor)
}

export function unregisterStorefrontPreset(presetId) {
  return defaultPresetRegistry.unregister(presetId)
}

export function listStorefrontPresets() {
  return defaultPresetRegistry.list()
}

export function resolveStorefrontPreset({
  definition = null,
  manifest = null,
  presetId = null,
  presets = null,
  registry = defaultPresetRegistry,
} = {}) {
  // 1. Explicit manifest wins
  if (manifest && typeof manifest === 'object') {
    return {
      presetId: asNonEmptyString(manifest.id || presetId || definition?.id, 'explicit'),
      source: 'explicit',
      manifest: normalizeStorefrontManifest(manifest, definition),
    }
  }

  // 2. Manifest embedded declaratively inside ContainerDefinition metadata
  const embedded = definition?.metadata?.storefront || definition?.storefront
  if (embedded && typeof embedded === 'object') {
    return {
      presetId: asNonEmptyString(embedded.id || definition?.id, 'definition-embedded'),
      source: 'definition-embedded',
      manifest: normalizeStorefrontManifest(embedded, definition),
    }
  }

  // 3. Candidate presets from explicit list or registry
  const candidates = []
  if (Array.isArray(presets)) {
    candidates.push(...presets)
  } else if (presets && typeof presets.list === 'function') {
    candidates.push(...presets.list())
  }
  if (registry && typeof registry.list === 'function') {
    candidates.push(...registry.list())
  }

  const ordered = [...candidates].sort((a, b) => (Number(b?.priority || 0) - Number(a?.priority || 0)))

  if (presetId) {
    const byId = ordered.find((p) => p && p.id === presetId)
    if (byId) {
      const resolvedManifest = typeof byId.manifest === 'function' ? byId.manifest(definition) : byId.manifest
      return {
        presetId: byId.id,
        source: 'preset-id',
        manifest: normalizeStorefrontManifest(resolvedManifest, definition),
      }
    }
  }

  if (definition) {
    const matched = ordered.find((p) => matchesStorefrontPreset(p, definition))
    if (matched) {
      const resolvedManifest = typeof matched.manifest === 'function' ? matched.manifest(definition) : matched.manifest
      return {
        presetId: matched.id,
        source: 'preset-match',
        manifest: normalizeStorefrontManifest(resolvedManifest, definition),
      }
    }
  }

  // 4. Generic normalization purely from ContainerDefinition JSON (works for any new vertical recipe)
  return {
    presetId: asNonEmptyString(definition?.id || presetId, 'derived'),
    source: 'definition-derived',
    manifest: normalizeStorefrontManifest(null, definition),
  }
}

// ---- Headless View-Model Selector (Vue / React / Nuxt / SSR ready) ------------------------------------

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

// ---- Reusable Safe DOM Helpers ------------------------------------------------------------------------

function createEl(doc, tag, className, text) {
  const element = doc.createElement(tag)
  if (className) element.className = className
  if (text !== undefined && text !== null) element.textContent = String(text)
  return element
}

function setNodeText(root, selector, value) {
  if (!root || !value) return null
  const element = root.querySelector(selector)
  if (element) element.textContent = String(value)
  return element
}

function filterFilesByExtensions(fileList, acceptExtensions) {
  const all = Array.from(fileList || []).filter(Boolean)
  if (!Array.isArray(acceptExtensions) || acceptExtensions.length === 0) {
    return { all, valid: all }
  }
  const allowed = new Set(acceptExtensions.map((ext) => String(ext || '').toLowerCase()))
  const valid = all.filter((file) => allowed.has(getFileExtension(file?.name)))
  return { all, valid }
}

export function attachFileDropzone(
  zoneEl,
  inputEl,
  {
    onFiles,
    acceptExtensions = [],
    onInvalidFiles,
    onPartialIgnored,
    boundDatasetKey = 'sfDropzoneBound',
  } = {},
) {
  if (!zoneEl || zoneEl.dataset?.[boundDatasetKey] === 'true') {
    return () => {}
  }
  if (zoneEl.dataset) zoneEl.dataset[boundDatasetKey] = 'true'

  const removers = []
  const on = (el, evt, fn) => {
    if (!el || typeof el.addEventListener !== 'function') return
    el.addEventListener(evt, fn)
    removers.push(() => el.removeEventListener?.(evt, fn))
  }

  const dispatchFiles = (rawFiles) => {
    const { all, valid } = filterFilesByExtensions(rawFiles, acceptExtensions)
    if (all.length === 0) return
    if (valid.length === 0) {
      onInvalidFiles?.(all)
      return
    }
    if (valid.length < all.length) {
      onPartialIgnored?.(all, valid)
    }
    void onFiles?.(valid)
  }

  on(zoneEl, 'dragenter', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault?.()
    zoneEl.classList?.add('is-drag-over')
  })
  on(zoneEl, 'dragover', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    zoneEl.classList?.add('is-drag-over')
  })
  on(zoneEl, 'dragleave', (e) => {
    if (!zoneEl.contains?.(e.relatedTarget)) {
      zoneEl.classList?.remove('is-drag-over')
    }
  })
  on(zoneEl, 'drop', (e) => {
    zoneEl.classList?.remove('is-drag-over')
    const rawFiles = Array.from(e.dataTransfer?.files || [])
    if (rawFiles.length === 0) return
    e.preventDefault?.()
    e.stopPropagation?.()
    dispatchFiles(rawFiles)
  })

  if (inputEl) {
    on(inputEl, 'change', (e) => {
      const rawFiles = Array.from(e.target?.files || [])
      if (e.target) e.target.value = ''
      if (rawFiles.length > 0) {
        dispatchFiles(rawFiles)
      }
    })
  }

  return () => {
    removers.splice(0).forEach((fn) => fn())
    if (zoneEl.dataset) delete zoneEl.dataset[boundDatasetKey]
  }
}

function applyTextReplacements(text, rules) {
  let out = String(text || '')
  if (!Array.isArray(rules)) return out
  for (const rule of rules) {
    if (!rule || rule.replacement === undefined) continue
    if (rule.pattern instanceof RegExp) {
      out = out.replace(rule.pattern, String(rule.replacement))
    } else if (typeof rule.pattern === 'string' && rule.pattern) {
      out = out.split(rule.pattern).join(String(rule.replacement))
    }
  }
  return out
}

// ---- Mountable Storefront Engine ----------------------------------------------------------------------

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
  let currentDefinition = initialDefinition || null
  let currentManifest = resolveStorefrontPreset({
    definition: currentDefinition,
    manifest: initialManifest,
    presets,
    registry,
  }).manifest
  let active = Boolean(initialManifest || initialDefinition)
  let currentLayer = currentManifest.entryModes.storefrontEnabled ? 'storefront' : 'workroom'
  let activeFilter = 'all'
  let activeCase = null
  let lastModalFocus = null
  let latestResumeProjectId = null
  let lastReturningInfo = null
  const busyActions = { starter: false }

  const listeners = []
  const galleryListeners = []
  const resumeListeners = []
  const renderIntoListeners = []
  let gridObserver = null
  let stageObserver = null
  let appliedBodyClass = ''

  const stage = bindShellEvents && doc ? doc.querySelector('#hero-teamwork-stage') : null
  const hero3d =
    stage && currentManifest.hero.enable3DStage && typeof heroStageFactory === 'function'
      ? heroStageFactory(stage, { beatDurationMs: currentManifest.hero.beatDurationMs })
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

  function disconnectObservers() {
    gridObserver?.disconnect?.()
    gridObserver = null
    stageObserver?.disconnect?.()
    stageObserver = null
  }

  function applyThemeToDocument(manifest, enabled) {
    if (!doc?.body) return
    if (appliedBodyClass && appliedBodyClass !== manifest.themeVariant.bodyClass) {
      doc.body.classList?.remove(appliedBodyClass)
      appliedBodyClass = ''
    }
    if (manifest.themeVariant.bodyClass) {
      doc.body.classList?.toggle(manifest.themeVariant.bodyClass, Boolean(enabled))
      appliedBodyClass = enabled ? manifest.themeVariant.bodyClass : ''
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

  function syncStarterButtonsBusy(busy) {
    busyActions.starter = Boolean(busy)
    if (!doc) return
    const starterCfg = currentManifest.entryModes.starter
    const welcomeStarterBtnId = currentManifest.entryModes.welcomePanel?.starterCard?.buttonId

    const btnIds = [starterCfg?.buttonId, welcomeStarterBtnId].filter(Boolean)
    for (const id of btnIds) {
      const btn = doc.getElementById?.(id)
      if (btn) btn.disabled = Boolean(busy)
    }

    const heroBtn = doc.getElementById?.('btn-hero-start')
    if (heroBtn && starterCfg && heroBtn.dataset?.[starterCfg.heroDatasetFlag] === 'true') {
      heroBtn.disabled = Boolean(busy)
      heroBtn.textContent = busy ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
    }
  }

  async function triggerStarterLoad() {
    if (busyActions.starter) return
    syncStarterButtonsBusy(true)
    try {
      await callbacks.onLoadStarter?.(currentManifest)
    } finally {
      syncStarterButtonsBusy(false)
    }
  }

  function buildDropzoneElement(cfg) {
    const zone = createEl(doc, 'div', cfg.className)
    zone.id = cfg.id

    const copy = createEl(doc, 'div', cfg.copyClassName)
    copy.append(
      createEl(doc, 'span', cfg.titleClassName, cfg.title),
      createEl(doc, 'span', cfg.subClassName, cfg.subtitle),
    )

    const fileInput = doc.createElement('input')
    fileInput.type = 'file'
    fileInput.id = cfg.inputId
    if (cfg.acceptExtensions.length > 0) {
      fileInput.accept = cfg.acceptExtensions.join(',')
    }
    fileInput.multiple = cfg.multiple
    fileInput.hidden = true

    const uploadBtn = createEl(doc, 'button', cfg.buttonClassName, cfg.buttonLabel)
    uploadBtn.type = 'button'
    uploadBtn.id = cfg.buttonId
    listen(uploadBtn, 'click', () => fileInput.click?.())

    zone.append(copy, fileInput, uploadBtn)
    const unbind = attachFileDropzone(zone, fileInput, {
      acceptExtensions: cfg.acceptExtensions,
      boundDatasetKey: cfg.boundDatasetKey,
      onInvalidFiles: () => {
        if (cfg.invalidFileToast) callbacks.onShowToast?.(cfg.invalidFileToast, 'warn')
      },
      onPartialIgnored: () => {
        if (cfg.partialIgnoredToast) callbacks.onShowToast?.(cfg.partialIgnoredToast, 'warn')
      },
      onFiles: (validFiles) => callbacks.onUploadFiles?.(validFiles, currentManifest),
    })
    listeners.push(unbind)
    return zone
  }

  function renderShowcaseMatrix() {
    if (!doc || !active) return
    const sc = currentManifest.showcaseCards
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

  function renderShowcaseGallery() {
    if (!doc) return
    const sc = currentManifest.showcaseCards
    if (sc.mode === 'matrix') {
      renderShowcaseMatrix()
      return
    }
    if (sc.mode !== 'gallery') return

    const grid = doc.querySelector('#cosmos-grid')
    if (!grid) return
    const items = sc.items
    const matching =
      activeFilter === 'all'
        ? items
        : items.filter((item) => item.categoryKey === activeFilter)

    const desktop = Boolean(win?.matchMedia?.('(min-width: 1024px)')?.matches)
    const medium = Boolean(win?.matchMedia?.('(min-width: 680px)')?.matches)
    const columnCount = desktop ? 3 : medium ? 2 : 1
    const columns = Array.from({ length: columnCount }, () => [])

    const hasExplicitCols =
      desktop &&
      activeFilter === 'all' &&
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

  function ensureLayer1Dropzone() {
    if (!doc) return
    const cfg = currentManifest.entryModes.dropzone
    if (!cfg) return
    const heroHeader = doc.querySelector('#layer-storefront .sf-hero-header')
    if (!heroHeader) return
    if (doc.getElementById?.(cfg.id)) return
    const zone = buildDropzoneElement(cfg)
    heroHeader.appendChild(zone)
  }

  function ensureLayer1StarterControls(info) {
    if (!doc) return
    const starterCfg = currentManifest.entryModes.starter
    if (!starterCfg || currentManifest.entryModes.primaryHeroMode !== 'starter') return

    const actions = doc.querySelector('#layer-storefront .sf-hero-actions')
    const heroBtn = doc.getElementById?.('btn-hero-start')
    if (!actions || !heroBtn) return

    if (heroBtn.dataset?.[starterCfg.clickBoundDatasetFlag] !== 'true') {
      if (heroBtn.dataset) heroBtn.dataset[starterCfg.clickBoundDatasetFlag] = 'true'
      listen(
        heroBtn,
        'click',
        (e) => {
          if (!active) return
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
      heroBtn.textContent = busyActions.starter ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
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
      secondaryStarterBtn.textContent = busyActions.starter ? starterCfg.buttonBusyLabel : starterCfg.buttonLabel
    }
  }

  function applyShellCopyFromManifest() {
    if (!doc || !active) return
    const m = currentManifest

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
      stageObserver?.disconnect?.()
      stageObserver = null
      const syncStageBeatCopy = () => {
        if (!active || !stageEl) return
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
        stageObserver = new MutationObserver(() => syncStageBeatCopy())
        stageObserver.observe(stageEl, {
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

    ensureLayer1Dropzone()
    if (m.showcaseCards.mode === 'matrix') {
      renderShowcaseMatrix()
      const cosmosGrid = doc.getElementById?.('cosmos-grid')
      if (
        cosmosGrid &&
        m.showcaseCards.preserveOnGridMutation &&
        !gridObserver &&
        typeof MutationObserver === 'function'
      ) {
        gridObserver = new MutationObserver(() => {
          if (active && !cosmosGrid.querySelector(`.${m.showcaseCards.matrixGridClass}`)) {
            renderShowcaseMatrix()
          }
        })
        gridObserver.observe(cosmosGrid, { childList: true })
      }
    } else if (m.showcaseCards.mode === 'gallery') {
      renderShowcaseGallery()
    }
  }

  function showStorefront({ preserveScroll = false } = {}) {
    currentLayer = 'storefront'
    if (!doc) return
    const storefront = doc.querySelector('#layer-storefront')
    const app = doc.querySelector('#app')
    if (storefront) storefront.classList?.remove('hidden')
    if (app) app.classList?.add('hidden')
    doc.body?.classList?.remove('is-workroom-mode')
    hero3d?.resume?.()
    if (typeof win?.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => hero3d?.resize?.())
    }
    if (!preserveScroll) win?.scrollTo?.({ top: 0, behavior: 'smooth' })
  }

  function showWorkroom() {
    currentLayer = 'workroom'
    hero3d?.pause?.()
    if (!doc) return
    const storefront = doc.querySelector('#layer-storefront')
    const app = doc.querySelector('#app')
    if (storefront) storefront.classList?.add('hidden')
    if (app) app.classList?.remove('hidden')
    doc.body?.classList?.add('is-workroom-mode')
  }

  function openCaseModal(caseId) {
    if (!doc) return false
    const cleanId = String(caseId ?? '').trim()
    const target = currentManifest.showcaseCards.items.find((item) => item.id === cleanId)
    const modal = doc.querySelector('#case-modal')
    if (!target || !modal) return false

    const labels = currentManifest.showcaseCards.labels
    activeCase = target
    lastModalFocus = doc.activeElement || null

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

  function closeCaseModal() {
    if (!doc) return
    const modal = doc.querySelector('#case-modal')
    if (!modal || modal.classList?.contains('hidden')) return
    modal.classList?.add('hidden')
    modal.setAttribute('aria-hidden', 'true')
    activeCase = null
    if (lastModalFocus?.isConnected && typeof lastModalFocus.focus === 'function') {
      lastModalFocus.focus()
    }
    lastModalFocus = null
  }

  function updateReturningUserView({
    me = null,
    projects = [],
    rememberedProjectId = null,
    definition = null,
  } = {}) {
    const isClosedFn = formatters.isProjectClosed || defaultIsProjectClosed
    const info = selectReturningUserState({
      me,
      projects,
      rememberedProjectId,
      maxRecent: 4,
      isClosed: isClosedFn,
    })
    lastReturningInfo = info
    latestResumeProjectId = info.latestProject?.id || null
    if (!doc) return info

    const cta = currentManifest.ctaActions
    const navEl = doc.querySelector('.sf-nav')
    const navWorkroomBtn = doc.querySelector('#btn-nav-workroom')
    const navNewBtn = doc.querySelector('#btn-nav-new-project')
    const heroPrimaryBtn = doc.querySelector('#btn-hero-start')
    const heroNewBtn = doc.querySelector('#btn-hero-new-project')
    const heroCasesBtn = doc.querySelector('#btn-hero-cases')
    const resumeSection = doc.querySelector('#sf-resume-section')
    const resumeGrid = doc.querySelector('#sf-resume-grid')

    navEl?.classList?.toggle('has-returning-user', info.isReturningUser)

    if (navWorkroomBtn) {
      navWorkroomBtn.textContent = info.isReturningUser
        ? cta.navWorkroomReturning
        : cta.navWorkroomNew
      navWorkroomBtn.classList?.toggle('is-returning-primary', info.isReturningUser)
    }
    // Keep topbar clean: hero already displays primary Resume CTA + secondary New Project CTA
    if (navNewBtn) {
      navNewBtn.classList?.add('hidden')
    }
    const resumeNewBtn = doc.querySelector('#btn-resume-new-project')
    const resumeWorkspaceBtn = doc.querySelector('#btn-resume-workspace')
    if (resumeNewBtn) resumeNewBtn.classList?.add('hidden')
    if (resumeWorkspaceBtn) resumeWorkspaceBtn.classList?.add('hidden')

    if (heroPrimaryBtn) {
      if (info.isReturningUser && info.latestProject) {
        const shortTitle = truncateProjectTitle(
          info.latestProject.title,
          16,
          cta.resumeFallbackTitle,
        )
        heroPrimaryBtn.textContent = `${cta.heroResumePrefix}${shortTitle}`
        heroPrimaryBtn.title = `${cta.heroResumePrefix}${info.latestProject.title}`
        if (heroPrimaryBtn.dataset) {
          heroPrimaryBtn.dataset.entryMode = 'resume'
          heroPrimaryBtn.dataset.resumeProjectId = info.latestProject.id
        }
      } else {
        heroPrimaryBtn.textContent = cta.heroStart
        heroPrimaryBtn.title = ''
        if (heroPrimaryBtn.dataset) {
          heroPrimaryBtn.dataset.entryMode = 'new'
          delete heroPrimaryBtn.dataset.resumeProjectId
        }
      }
    }

    if (heroNewBtn) heroNewBtn.classList?.toggle('hidden', !info.isReturningUser)
    if (heroCasesBtn) heroCasesBtn.classList?.toggle('hidden', info.isReturningUser)

    if (resumeSection && resumeGrid) {
      clearBucket(resumeListeners)
      if (!info.isReturningUser) {
        resumeSection.classList?.add('hidden')
        resumeGrid.replaceChildren()
      } else {
        resumeSection.classList?.remove('hidden')
        resumeGrid.replaceChildren()
        info.recentProjects.forEach((proj, idx) => {
          const card = createEl(doc, 'button', `sf-resume-card${idx === 0 ? ' is-latest' : ''}`)
          card.type = 'button'
          card.setAttribute('role', 'listitem')
          if (card.dataset) card.dataset.projectId = proj.id
          card.title = `${cta.resumeCardTitlePrefix}${proj.title}`

          const top = createEl(doc, 'div', 'sf-resume-card-top')
          const badges = createEl(doc, 'div', 'sf-resume-card-badges')
          if (idx === 0) {
            badges.append(createEl(doc, 'span', 'sf-resume-pill is-recent', cta.resumeCardLatestBadge))
          }
          const stageLabel =
            formatters.deriveStageLabel?.(definition || currentDefinition, proj) ||
            formatters.deriveStatusLabel?.(proj) ||
            String(proj.status || '')
          if (stageLabel) {
            badges.append(
              createEl(
                doc,
                'span',
                `sf-resume-pill${isClosedFn(proj) ? ' is-done' : ''}`,
                stageLabel,
              ),
            )
          }
          const verTag = proj.latestVersion || proj.intakeData?.starterTemplateVersion || null
          if (verTag) {
            badges.append(createEl(doc, 'span', 'sf-resume-ver mono', verTag))
          }
          top.append(badges)

          const titleEl = createEl(doc, 'h3', 'sf-resume-card-title', proj.title)
          const foot = createEl(doc, 'div', 'sf-resume-card-foot')
          const timeText = formatters.formatTime
            ? formatters.formatTime(proj.updatedAt || proj.createdAt)
            : String(proj.updatedAt || proj.createdAt || '')
          foot.append(
            createEl(doc, 'span', 'sf-resume-card-time', timeText),
            createEl(doc, 'span', 'sf-resume-card-cta', cta.resumeCardCta),
          )

          card.append(top, titleEl, foot)
          listenOn(resumeListeners, card, 'click', () => {
            if (typeof callbacks.onResumeProject === 'function') {
              callbacks.onResumeProject(proj.id)
            } else {
              callbacks.onEnterWorkroom?.()
            }
          })
          resumeGrid.append(card)
        })
      }
    }

    ensureLayer1StarterControls(info)
    return info
  }

  function syncReturningView(info) {
    lastReturningInfo = info || null
    if (!active) return
    applyShellCopyFromManifest()
    ensureLayer1StarterControls(info)
  }

  function renderWelcomeView() {
    const wp = currentManifest.entryModes.welcomePanel
    if (!active || !doc || !wp) return false

    const gallery = doc.querySelector('#view-welcome .welcome-template-gallery')
    const emptyQueueEl = doc.getElementById?.('welcome-empty-queue')
    const filtersEl = doc.getElementById?.('wtg-filters')
    const gridEl = doc.getElementById?.('wtg-grid')
    if (!gallery) return false

    gallery.classList?.remove('hidden')
    emptyQueueEl?.classList?.add('hidden')
    if (filtersEl) {
      filtersEl.classList?.add('hidden')
      filtersEl.replaceChildren()
    }
    if (gridEl) {
      gridEl.classList?.add('hidden')
      gridEl.replaceChildren()
    }

    setNodeText(gallery, '.wtg-kicker span:last-child', wp.kicker)
    setNodeText(gallery, '.wtg-heading', wp.heading)
    const subtitle = doc.getElementById?.('welcome-copy')
    if (subtitle && wp.subtitle) subtitle.textContent = wp.subtitle

    let panel = doc.getElementById?.(wp.id)
    if (!panel) {
      panel = createEl(doc, 'div', wp.className)
      panel.id = wp.id

      if (wp.starterCard) {
        const sc = wp.starterCard
        const starterCard = createEl(doc, 'div', sc.className)
        starterCard.append(
          createEl(doc, 'span', sc.kickerClassName, sc.kicker),
          createEl(doc, 'h3', sc.titleClassName, sc.title),
          createEl(doc, 'p', sc.descClassName, sc.description),
        )
        const starterActions = createEl(doc, 'div', sc.actionsClassName)
        const starterBtn = createEl(doc, 'button', sc.buttonClassName, sc.buttonLabel)
        starterBtn.type = 'button'
        starterBtn.id = sc.buttonId
        listen(starterBtn, 'click', () => void triggerStarterLoad())
        starterActions.appendChild(starterBtn)
        starterCard.appendChild(starterActions)
        panel.append(starterCard)
      }

      if (wp.dropzone) {
        panel.append(buildDropzoneElement(wp.dropzone))
      }

      if (gridEl && gridEl.parentNode === gallery && typeof gridEl.after === 'function') {
        gridEl.after(panel)
      } else {
        gallery.appendChild(panel)
      }
    }

    const blankBtn = doc.getElementById?.('btn-welcome-blank')
    if (blankBtn && wp.blankButtonLabel) {
      blankBtn.textContent = wp.blankButtonLabel
    }
    return true
  }

  function adaptWorkroomChrome({ project, studioStatus } = {}) {
    const wc = currentManifest.entryModes.workroomChrome
    if (!active || !doc || !wc) return

    if (Array.isArray(wc.stageTextReplacements) && wc.stageTextReplacements.length > 0) {
      const phaseEl = doc.getElementById?.('workroom-phase-text')
      if (phaseEl && phaseEl.textContent) {
        phaseEl.textContent = applyTextReplacements(phaseEl.textContent, wc.stageTextReplacements)
      }
      const stripTitle = doc.querySelector('#studio-status-strip .studio-strip-title')
      if (stripTitle && stripTitle.textContent) {
        stripTitle.textContent = applyTextReplacements(stripTitle.textContent, wc.stageTextReplacements)
      }
    }

    if (wc.runningDrawerButtonLabel) {
      const stripBtn = doc.getElementById?.('btn-open-studio-drawer')
      if (stripBtn && project && studioStatus?.state === 'running') {
        stripBtn.textContent = wc.runningDrawerButtonLabel
      }
    }

    if (wc.blockedQuota) {
      const quotaBanner = doc.getElementById?.('quota-banner')
      if (quotaBanner && quotaBanner.dataset?.state === 'blocked') {
        const qText = quotaBanner.querySelector('.quota-banner-text')
        if (qText && qText.textContent?.includes(wc.blockedQuota.matchSubstring)) {
          const titleEl = qText.querySelector('.quota-banner-title')
          const titleCopy = titleEl ? titleEl.textContent : wc.blockedQuota.defaultTitle
          const newTitle = createEl(doc, 'span', 'quota-banner-title', titleCopy)
          qText.replaceChildren(newTitle, doc.createTextNode(wc.blockedQuota.message))
        }
      }
    }
  }

  function adaptDrawerDom({ project, studioStatus, usageSummary } = {}) {
    const dr = currentManifest.entryModes.drawer
    if (!active || !doc || !dr) return

    const drawerBody = doc.getElementById?.('studio-drawer-body')
    if (drawerBody) {
      if (dr.folderLabels && typeof dr.folderLabels === 'object') {
        for (const [folderId, label] of Object.entries(dr.folderLabels)) {
          const lblEl = drawerBody.querySelector(
            `.drawer-folder-group[data-folder-id="${folderId}"] .drawer-folder-label`,
          )
          if (lblEl) lblEl.textContent = String(label)
        }
      }

      if (Array.isArray(dr.fileBadgeOverrides) || dr.defaultVersionTag) {
        drawerBody.querySelectorAll('.drawer-finder-row').forEach((row) => {
          const fname = row.querySelector('.drawer-finder-name')?.textContent?.trim().toLowerCase() || ''
          const ext = getFileExtension(fname)
          const badge = row.querySelector('.space-file-type-tag')
          if (badge && Array.isArray(dr.fileBadgeOverrides)) {
            for (const rule of dr.fileBadgeOverrides) {
              if (
                badge.textContent === rule.fromBadge &&
                Array.isArray(rule.extensions) &&
                rule.extensions.includes(ext)
              ) {
                badge.textContent = rule.toBadge
                break
              }
            }
          }
          if (dr.defaultVersionTag) {
            const nameLine = row.querySelector('.drawer-finder-name-line')
            if (
              nameLine &&
              !nameLine.querySelector('.space-explorer-file-tag') &&
              !row.classList?.contains('is-uploading')
            ) {
              nameLine.appendChild(createEl(doc, 'span', 'space-explorer-file-tag', dr.defaultVersionTag))
            }
          }
        })
      }

      if (dr.hideStageDetailsWhenIdle) {
        const stageDetails = drawerBody.querySelector('.drawer-stage-details')
        if (stageDetails) {
          const isRunning = studioStatus?.state === 'running'
          const isDone = project?.status === 'completed'
          stageDetails.classList?.toggle('hidden', !isRunning && !isDone)
        }
      }
    }

    if (dr.quotaTerms) {
      const qt = dr.quotaTerms
      const quotaSection = doc.getElementById?.('studio-quota-section')
      if (quotaSection) {
        const meterTitle = quotaSection.querySelector('.quota-meter-title')
        if (meterTitle && meterTitle.textContent) {
          if (qt.projectTitleFrom && meterTitle.textContent === qt.projectTitleFrom) {
            meterTitle.textContent = qt.projectTitleTo
          } else if (qt.termFrom && meterTitle.textContent.includes(qt.termFrom)) {
            meterTitle.textContent = meterTitle.textContent.split(qt.termFrom).join(qt.termTo)
          }
        }
        const meterVal = quotaSection.querySelector('.quota-meter-value')
        if (meterVal && meterVal.textContent && qt.termFrom) {
          const cleaned = meterVal.textContent.replace(new RegExp(`\\s*${qt.termFrom}`, 'g'), ` ${qt.termTo}`)
          meterVal.textContent =
            qt.valuePrefix && !cleaned.startsWith(qt.valuePrefix)
              ? `${qt.valuePrefix} ${cleaned}`
              : cleaned
        }
        const meterCaption = quotaSection.querySelector('.quota-meter-caption')
        if (meterCaption && meterCaption.textContent) {
          const inc = Number(usageSummary?.effectiveIncludedTokens || usageSummary?.includedTokens || 0)
          if (qt.abundantFrom && meterCaption.textContent.includes(qt.abundantFrom) && inc > 0 && qt.remainingTemplate) {
            const used = Number(usageSummary?.billableTokens || 0)
            const rem = Math.max(0, inc - used)
            meterCaption.textContent = formatTemplate(qt.remainingTemplate, {
              remaining: formatCompactCount(rem),
            })
          } else {
            let nextText = meterCaption.textContent
            if (qt.abundantFrom && qt.abundantTo) {
              nextText = nextText.split(qt.abundantFrom).join(qt.abundantTo)
            }
            if (qt.termFrom && qt.termTo) {
              nextText = nextText.split(qt.termFrom).join(qt.termTo)
            }
            meterCaption.textContent = nextText
          }
        }
      }
    }
  }

  // ---- Standalone Declarative Container Renderer (Zero-Shell / External Framework Mount) --------------

  function renderInto(containerEl, opts = {}) {
    if (!doc || !containerEl) return null
    clearBucket(renderIntoListeners)
    const resolved = opts.manifest || opts.definition
      ? resolveStorefrontPreset({
          definition: opts.definition || currentDefinition,
          manifest: opts.manifest || null,
          presets,
          registry,
        }).manifest
      : currentManifest
    const vm = selectStorefrontViewModel({
      manifest: resolved,
      definition: opts.definition || currentDefinition,
      returningState: opts.returningState || lastReturningInfo,
      activeFilter: opts.activeFilter || activeFilter,
      activeCaseId: activeCase?.id || null,
      busyActions,
      layer: currentLayer,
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
      heroSection.append(buildDropzoneElement(vm.hero.dropzone))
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
            activeFilter = cat.key
            callbacks.onSelectFilter?.(cat.key)
            renderInto(containerEl, opts)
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

  function applyManifest(nextManifest, definition = currentDefinition) {
    currentDefinition = definition || currentDefinition
    currentManifest = normalizeStorefrontManifest(nextManifest, currentDefinition)
    active = true
    applyThemeToDocument(currentManifest, true)
    applyShellCopyFromManifest()
    ensureLayer1StarterControls(lastReturningInfo)
    return currentManifest
  }

  function applyDefinition(definition, { presetMatcher = null, manifestOverride = null } = {}) {
    currentDefinition = definition || null
    if (typeof presetMatcher === 'function') {
      const matched = Boolean(presetMatcher(definition))
      active = matched
      if (!matched) {
        applyThemeToDocument(currentManifest, false)
        disconnectObservers()
        return { active: false, manifest: currentManifest }
      }
      if (manifestOverride) {
        currentManifest = normalizeStorefrontManifest(manifestOverride, definition)
      }
      applyThemeToDocument(currentManifest, true)
      applyShellCopyFromManifest()
      ensureLayer1StarterControls(lastReturningInfo)
      return { active: true, manifest: currentManifest }
    }

    const resolved = resolveStorefrontPreset({
      definition,
      manifest: manifestOverride,
      presets,
      registry,
    })
    currentManifest = resolved.manifest
    active = true
    applyThemeToDocument(currentManifest, currentManifest.entryModes.storefrontEnabled)
    if (currentManifest.entryModes.storefrontEnabled) {
      applyShellCopyFromManifest()
      ensureLayer1StarterControls(lastReturningInfo)
    }
    return { active: true, manifest: currentManifest, source: resolved.source }
  }

  function setFilter(nextFilter) {
    activeFilter = asNonEmptyString(nextFilter, 'all')
    renderShowcaseGallery()
    callbacks.onSelectFilter?.(activeFilter)
  }

  // ---- Optional Host-Shell Event Wiring ---------------------------------------------------------------

  if (bindShellEvents && doc) {
    bindClick('a.sf-brand', () => {
      win?.scrollTo?.({ top: 0, behavior: 'smooth' })
    })
    bindClick('#btn-hero-start', () => {
      if (latestResumeProjectId) {
        if (typeof callbacks.onResumeProject === 'function') {
          callbacks.onResumeProject(latestResumeProjectId)
        } else {
          callbacks.onEnterWorkroom?.()
        }
        return
      }
      if (currentManifest.entryModes.primaryHeroMode === 'starter') {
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
      if (!activeCase) return
      const selectedCase = activeCase.raw || activeCase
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

    if (currentManifest.showcaseCards.mode === 'gallery') {
      renderShowcaseGallery()
    }
  }

  function destroy() {
    disconnectObservers()
    hero3d?.destroy?.()
    clearBucket(galleryListeners)
    clearBucket(resumeListeners)
    clearBucket(renderIntoListeners)
    clearBucket(listeners)
  }

  return {
    isActive: () => active,
    isEnabled: () => currentManifest.entryModes.storefrontEnabled,
    getManifest: () => currentManifest,
    getDefinition: () => currentDefinition,
    getReturningState: () => lastReturningInfo,
    getViewModel: () =>
      selectStorefrontViewModel({
        manifest: currentManifest,
        definition: currentDefinition,
        returningState: lastReturningInfo,
        activeFilter,
        activeCaseId: activeCase?.id || null,
        busyActions,
        layer: currentLayer,
      }),
    applyManifest,
    applyDefinition,
    setFilter,
    setActionBusy: (actionId, busy) => {
      if (actionId === 'starter') syncStarterButtonsBusy(busy)
      else busyActions[actionId] = Boolean(busy)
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
