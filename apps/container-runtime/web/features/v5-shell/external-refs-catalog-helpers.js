// Pure catalog, search-filter, WeChat quick-strip & source-info card helpers for External Mounts (`v5-shell`).
// Pure DOM builders only: zero unsafe HTML sinks, zero blur filters, zero native blocking dialogs.

import { formatBytes } from '../../modules/state.js'
import { createTreeActionSvg, h, svgEl } from './dom-utils.js'

export function formatExternalRefSourceLabel(ref) {
  if (!ref) return '外部引用'
  if (ref.sourceKind === 'personal_space') return '个人空间'
  return ref.sourceProjectTitle || '其他工程'
}

export function makeMountKey({ sourceKind, sourceProjectId, targetType, sourceFileId, sourceFolderPath }) {
  return `${sourceKind}|${sourceProjectId || ''}|${targetType}|${targetType === 'folder' ? sourceFolderPath || '' : sourceFileId || ''}`
}

export function filterExternalRefCatalogItems(items, query) {
  const list = Array.isArray(items) ? items : []
  const q = String(query || '').trim().toLowerCase()
  if (!q) return list
  return list.filter((item) =>
    `${item.displayName || ''} ${item.meta || ''} ${item.sourceFolderPath || ''} ${item.sourcePath || ''} ${item.sourceProjectTitle || ''}`
      .toLowerCase()
      .includes(q),
  )
}

export function buildCatalogLists(catalog) {
  const personalItems = []
  for (const fld of catalog?.personalSpace?.folders || []) {
    personalItems.push({
      sourceKind: 'personal_space', sourceProjectId: null, targetType: 'folder', sourceFolderPath: fld.path,
      displayName: String(fld.path || '').split('/').pop() || fld.path,
      meta: `个人空间 / ${fld.path} · ${fld.fileCount || 0} 份`,
    })
  }
  for (const f of catalog?.personalSpace?.files || []) {
    personalItems.push({
      sourceKind: 'personal_space', sourceProjectId: null, targetType: 'file', sourceFileId: f.id, sourcePath: f.path,
      displayName: f.filename || f.path,
      meta: `个人空间 / ${f.path || f.filename}${f.bytes ? ` · ${formatBytes(f.bytes)}` : ''}`,
    })
  }
  const projectItems = []
  for (const proj of catalog?.projects || []) {
    for (const fld of proj.folders || []) {
      projectItems.push({
        sourceKind: 'project', sourceProjectId: proj.projectId, sourceProjectTitle: proj.title || '',
        targetType: 'folder', sourceFolderPath: fld.path,
        displayName: String(fld.path || '').split('/').pop() || fld.path,
        meta: `${proj.title || '其他工程'} / ${fld.path} · ${fld.fileCount || 0} 份`,
      })
    }
    for (const f of proj.files || []) {
      projectItems.push({
        sourceKind: 'project', sourceProjectId: proj.projectId, sourceProjectTitle: proj.title || '',
        targetType: 'file', sourceFileId: f.id, sourcePath: f.path,
        displayName: f.filename || f.path,
        meta: `${proj.title || '其他工程'} / ${f.path || f.filename}${f.bytes ? ` · ${formatBytes(f.bytes)}` : ''}`,
      })
    }
  }
  return { personalItems, projectItems }
}

function createWechatMiniSvg(className, d) {
  return svgEl('svg', {
    class: className, viewBox: '0 0 22 22', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [
    svgEl('path', { d: 'M8.8 4.2c-3.5 0-6.3 2.4-6.3 5.4 0 1.6.8 3.1 2.1 4.1l-.5 2 2.1-1.1c.8.2 1.7.4 2.6.4.4 0 .7 0 1.1-.1' }, [], d),
    svgEl('path', { d: 'M13.6 8.5c-3 0-5.4 2-5.4 4.5s2.4 4.5 5.4 4.5c.7 0 1.4-.1 2-.3l1.8.9-.4-1.7c1.2-.8 2-2 2-3.4 0-2.5-2.4-4.5-5.4-4.5z' }, [], d),
    svgEl('circle', { cx: '11.9', cy: '12.6', r: '0.75', fill: 'currentColor', stroke: 'none' }, [], d),
    svgEl('circle', { cx: '15.3', cy: '12.6', r: '0.75', fill: 'currentColor', stroke: 'none' }, [], d),
  ], d)
}

export function selectActiveWechatBinding(list) {
  if (!Array.isArray(list)) return null
  const rank = { active: 0, reauth_required: 1, paused: 2, error: 3, pending_bind: 4 }
  const items = list.filter((ep) => ep && ep.kind === 'wechat_ilink' && ep.status && ep.status !== 'revoked')
  items.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9))
  return items[0] || null
}

export function buildWechatQuickStrip(d, { wechatBinding, onOpenWechat }) {
  const st = wechatBinding?.status || ''
  const isConnected = st === 'active', isPaused = st === 'paused', isReauth = st === 'reauth_required'
  const btnChildren = isConnected
    ? [h('span', { class: 'v5-mount-wx-dot', 'aria-hidden': 'true' }, [], d), h('span', { text: '已连接 · 管理' }, [], d)]
    : isPaused
      ? [h('span', { class: 'v5-mount-wx-dot is-paused', 'aria-hidden': 'true' }, [], d), h('span', { text: '已暂停 · 管理' }, [], d)]
      : isReauth
        ? [h('span', { class: 'v5-mount-wx-dot is-reauth', 'aria-hidden': 'true' }, [], d), h('span', { text: '需重连' }, [], d)]
        : [h('span', { text: '连接微信' }, [], d)]
  return h('div', { class: 'v5-mount-wx-strip', dataset: { testid: 'ext-ref-wechat-strip' } }, [
    h('div', { class: 'v5-mount-wx-left' }, [
      createWechatMiniSvg(`v5-mount-wx-ico${isConnected ? ' is-connected' : ''}`, d),
      h('div', { class: 'v5-mount-wx-copy' }, [
        h('strong', { text: '微信收件' }, [], d),
        h('span', { text: ' · 从微信发来的资料可直接归入本项目或个人收件箱' }, [], d),
      ], d),
    ], d),
    h('button', {
      id: 'v5-ext-ref-wechat-btn', type: 'button',
      class: `v5-mount-wx-btn${isConnected ? ' is-connected' : isReauth ? ' is-reauth' : ''}`,
      dataset: { testid: 'ext-ref-wechat-btn', wechatStatus: st || 'unbound' },
      on: { click: onOpenWechat },
    }, btnChildren, d),
  ], d)
}

export function buildSourceInfoScrim(d, { ref, onClose, onRemoveStale }) {
  const srcLabel = formatExternalRefSourceLabel(ref)
  const isStale = Boolean(ref.stale)
  const footBtns = []
  if (isStale) {
    footBtns.push(h('button', {
      type: 'button', class: 'v5-btn-secondary', dataset: { testid: 'source-info-remove-stale-btn' },
      text: '移除失效引用', on: { click: onRemoveStale },
    }, [], d))
  }
  footBtns.push(h('button', { type: 'button', class: 'v5-btn-secondary', text: '知道了', on: { click: onClose } }, [], d))
  return h('div', { class: 'v5-modal-scrim', dataset: { testid: 'source-info-modal' }, on: { click: onClose } }, [
    h('div', {
      class: 'v5-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': '只读引用源位置详情',
      style: { width: '440px' }, on: { click: (e) => e.stopPropagation?.() },
    }, [
      h('div', { class: 'v5-modal-head' }, [
        h('div', { class: 'v5-modal-title' }, [createTreeActionSvg('lock', 15, d), h('span', { text: '只读引用源位置详情' }, [], d)], d),
        h('button', { type: 'button', class: 'v5-modal-close-btn', 'aria-label': '关闭弹窗', on: { click: onClose } }, [createTreeActionSvg('x', 14, d)], d),
      ], d),
      h('div', { class: 'v5-modal-body' }, [
        h('div', { class: `v5-collision-box${isStale ? '' : ' is-indigo'}` }, [
          h('div', { class: 'v5-collision-path', text: ref.displayName || '外部引用' }, [], d),
          h('div', {
            class: `v5-collision-diff${isStale ? '' : ' is-indigo'}`,
            text: `源路径：${srcLabel} / ${ref.sourcePath || ref.sourceFolderPath || ref.displayName || ''}`,
          }, [], d),
        ], d),
        h('div', {
          text: isStale
            ? '该引用的源文件或目录已被移除，当前引用已失效。点击下方「移除失效引用」即可清理，不影响其他资料。'
            : `该资产以只读方式挂载在当前工程中，零副本复制。如需编辑，请前往「${srcLabel}」修改源文件，所有引用工程将自动同步。`,
        }, [], d),
      ], d),
      h('div', { class: 'v5-modal-foot' }, footBtns, d),
    ], d),
  ], d)
}
