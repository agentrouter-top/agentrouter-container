// Safe SVG icon builders, shared helpers & brand/skin resolvers (`v6-shell/icons.js`).

import { resolveRecipeBranding } from '../../modules/oidc-link-helper.js'
import { h, svgEl } from '../v5-shell/dom-utils.js'
import { isHiddenProjectFile } from '../v5-shell/tree-taxonomy.js'

const PATHS = {
  sidebar: 'M4 4h16v16H4ZM9 4v16',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6 6 18',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  back: 'm15 5-7 7 7 7',
  up: 'M12 19V5m-6 6 6-6 6 6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  chat: 'M21 12a8.5 8.5 0 0 1-12.5 7.5L4 21l1.5-4.5A8.5 8.5 0 1 1 21 12Z',
  grid: 'M4 4h6v6H4Zm10 0h6v6h-6ZM4 14h6v6H4Zm10 0h6v6h-6Z',
  files: 'M5 3h9l5 5v13H5Zm8 0v6h6M8 13h7m-7 4h5',
  folder: 'M3 5h7l2 3h9v11H3Zm0 5h18',
  layers: 'm12 3 9 5-9 5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
  more: 'M5 12h.1m6.9 0h.1m6.9 0h.1',
  pin: 'm14 3 7 7-3 1-5 5v4l-9-9h4l5-5ZM9 15l-6 6',
  history: 'M3 4v6h6m-6 0a9 9 0 1 1 2 8m7-11v5l3 2',
  shield: 'M12 2c3 2 6 3 8 3v6c0 5-3 9-8 11-5-2-8-6-8-11V5c2 0 5-1 8-3Zm-3 9 2 2 5-5',
  check: 'm4 12 5 5L20 6',
  sliders: 'M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-5m0-4V3M2 14h4m4-6h4m4 8h4',
  maximize: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  bell: 'M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9m-4.27 13a2 2 0 0 1-3.46 0',
}

export function createV6Icon(name, size = 18, cls = '', d = null) {
  return svgEl('svg', {
    class: `v6-ico v6-ico-${name}${cls ? ` ${cls}` : ''}`,
    width: String(size), height: String(size), viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'more' ? '3.2' : '1.8',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [svgEl('path', { d: PATHS[name] || PATHS.files }, [], d)], d)
}

export const createV6BrandMarkSvg = (cls = 'v6-brand-mark', d = null) =>
  svgEl('svg', { class: cls, viewBox: '0 0 32 28', fill: 'currentColor', 'aria-hidden': 'true' },
    [svgEl('path', { d: 'M0 27 13 1h7.5l-13 26Zm17.6-15 3.8-7.6L32 27h-8ZM11 27l5-10 5 10Z' }, [], d)], d)

export const createV6AssistantBadge = (d = null) =>
  h('span', { class: 'v6-assistant-badge', 'aria-hidden': 'true' }, [createV6BrandMarkSvg('v6-brand-mark', d)], d)

export const v6Btn = (attrs, children, d = null) => h('button', { type: 'button', ...attrs }, children, d)

export const listVisibleV6Files = (files = []) =>
  (Array.isArray(files) ? files : []).filter((f) => f?.id && !f.deletedAt && !f.purgedAt && !isHiddenProjectFile(f))

const EXTS = [[/\.pdf$/, 'PDF'], [/\.(?:xlsx|xls|csv)$/, 'XLS'], [/\.html?$/, 'HTML'], [/\.md$/, 'MD'], [/\.(?:png|jpe?g|webp|svg|gif)$/, 'IMG'], [/\.json$/, 'JSON'], [/\.pptx?$/, 'PPT']]

export function createV6MiniDocBadge(filename = '', small = false, d = null) {
  const low = String(filename || '').trim().toLowerCase()
  const tag = EXTS.find(([re]) => re.test(low))?.[1] || 'DOC'
  return h('span', { class: `v6-mini-doc${small ? ' is-sm' : ''}`, 'aria-hidden': 'true' }, [
    createV6Icon('files', small ? 18 : 24, '', d),
    h('span', { class: 'v6-mini-doc-tag', text: tag }, [], d),
  ], d)
}

export function resolveV6BrandTitle(def) {
  if (!def || typeof def !== 'object') return 'AgentRouter'
  const raw = String(def.displayName || def.name || '').trim()
  if (raw && !['序章', '智能协作交付空间', '服务交付工作室'].includes(raw)) return raw
  const b = resolveRecipeBranding(def)?.shortBrand
  return b && b !== '序章' ? b : 'AgentRouter'
}

export const isMiniprogramDevopsRecipe = (def) =>
  Boolean(def && (String(def.id || '').trim() === 'miniprogram-devops-v1' || String(def.metadata?.recipeFamily || '').trim() === 'miniprogram_devops'))

export function isV6SkinDocument(doc) {
  const r = doc?.documentElement
  if (!r) return false
  return String(r.getAttribute?.('data-skin') || r.dataset?.skin || '').trim() === 'v6-white'
}
