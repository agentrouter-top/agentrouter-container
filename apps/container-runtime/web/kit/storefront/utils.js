// Pure utility helpers & default label constants for the Storefront Engine.

export const RATIO_CLASSES = ['ratio-4-5', 'ratio-16-11', 'ratio-3-4', 'ratio-4-3', 'ratio-5-4']

export const DEFAULT_CTA_ACTIONS = Object.freeze({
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

export const DEFAULT_SHOWCASE_LABELS = Object.freeze({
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

export function asPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function asNonEmptyString(value, fallback = '') {
  const s = String(value ?? '').trim()
  return s || fallback
}

export function asStringArray(value) {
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

export function formatPriceCredits(credits, currency = 'CNY', creditsPerYuan = 100, suffix = '') {
  const amount = Number(credits || 0) / Number(creditsPerYuan || 100)
  if (!Number.isFinite(amount)) return ''
  const symbol = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : '¥'
  const numStr = Number.isInteger(amount) ? String(amount) : amount.toFixed(2)
  return `${symbol}${numStr}${suffix}`
}

export function formatTemplate(template, vars) {
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : '',
  )
}

export function formatCompactCount(n) {
  const num = Number(n || 0)
  if (!Number.isFinite(num) || num <= 0) return '0'
  return num >= 10_000 ? `${Math.round(num / 10_000)} 万` : num.toLocaleString('zh-CN')
}

export function createEl(doc, tag, className, text) {
  const element = doc.createElement(tag)
  if (className) element.className = className
  if (text !== undefined && text !== null) element.textContent = String(text)
  return element
}

export function setNodeText(root, selector, value) {
  if (!root || !value) return null
  const element = root.querySelector(selector)
  if (element) element.textContent = String(value)
  return element
}

export function filterFilesByExtensions(fileList, acceptExtensions) {
  const all = Array.from(fileList || []).filter(Boolean)
  if (!Array.isArray(acceptExtensions) || acceptExtensions.length === 0) {
    return { all, valid: all }
  }
  const allowed = new Set(acceptExtensions.map((ext) => String(ext || '').toLowerCase()))
  const valid = all.filter((file) => allowed.has(getFileExtension(file?.name)))
  return { all, valid }
}

export function applyTextReplacements(text, rules) {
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
