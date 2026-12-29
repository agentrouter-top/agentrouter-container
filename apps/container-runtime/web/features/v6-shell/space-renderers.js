// Pluggable Space Renderer Registry & Built-In Renderers (`v6-shell/space-renderers.js`).

import { deriveStageDisplayLabel, formatBytes, state } from '../../modules/state.js'
import { formatRelativeTimeZh, h } from '../v5-shell/dom-utils.js'
import { isPinnedReadmeFile } from '../v5-shell/tree-taxonomy.js'
import { createV6Icon, createV6MiniDocBadge, isMiniprogramDevopsRecipe, listVisibleV6Files, v6Btn } from './icons.js'

const renderers = new Map()

export function registerSpaceRenderer(kind, fn) {
  const k = String(kind || '').trim()
  if (!k || typeof fn !== 'function') return false
  renderers.set(k, fn)
  return true
}

export const unregisterSpaceRenderer = (k) => renderers.delete(String(k || '').trim())
export const listSpaceRenderers = () => [...renderers.keys()]
export const getSpaceRenderer = (k) => renderers.get(String(k || '').trim()) || renderers.get('document') || null

export function resolveSpaceRendererKind(def = state.definition) {
  if (isMiniprogramDevopsRecipe(def)) return 'miniprogram_devops'
  const k = String(def?.metadata?.spaceRendererKind || '').trim()
  return k && renderers.has(k) ? k : 'document'
}

export function buildRealSummaryMetrics(proj, files, latestState, runningCount) {
  const exp = proj?.intakeData?.spaceMetrics
  if (Array.isArray(exp) && exp.length) {
    return exp.slice(0, 3).map((m) => ({
      label: String(m?.label || ''), value: String(m?.value ?? '-'),
      unit: String(m?.unit || ''), note: String(m?.note || ''),
    }))
  }
  const vis = listVisibleV6Files(files)
  const lc = latestState.latestFiles.length
  const sc = vis.filter((f) => !latestState.latestFileIds.has(f.id) && !latestState.supersededFileIds.has(f.id) && !isPinnedReadmeFile(f)).length
  const ver = (state.activeReadme?.projectId === proj?.id && state.activeReadme?.version) || proj?.latestVersion || ''
  return [
    { label: '当前主稿', value: String(lc), unit: '份', note: lc ? (ver ? `版本 ${ver}` : '已同步') : '尚未生成' },
    { label: '来源资料', value: String(sc), unit: '份', note: vis.length ? `共 ${vis.length} 份文件` : '可拖入上传' },
    { label: '推进状态', value: (proj ? deriveStageDisplayLabel(state.definition, proj, vis) : '待开始') || '进行中', unit: '', note: runningCount ? `${runningCount} 项运行中` : '底部可直接改稿' },
  ]
}

export function renderMetricsStrip(d, metrics) {
  if (!Array.isArray(metrics) || !metrics.length) return null
  return h('div', { id: 'v6-space-metrics', class: 'v6-metrics' }, metrics.map((m) =>
    h('div', { class: 'v6-metric-cell' }, [
      h('span', { class: 'v6-metric-label', text: m.label }, [], d),
      h('div', { class: 'v6-metric-value' }, [h('span', { text: m.value }, [], d), m.unit ? h('span', { class: 'v6-metric-unit', text: m.unit }, [], d) : null], d),
      m.note ? h('span', { class: 'v6-metric-note', text: m.note }, [], d) : null,
    ], d),
  ), d)
}

export function renderDocumentFilesSection(d, { files, latestState, archivedExpanded, onToggleArchived, onOpenFile, onUploadFiles }) {
  const vis = listVisibleV6Files(files).filter((f) => !isPinnedReadmeFile(f))
  const primary = latestState.latestFiles[0] || null
  const rows = [...latestState.latestFiles.slice(1), ...vis.filter((f) => !latestState.latestFileIds.has(f.id) && !latestState.supersededFileIds.has(f.id))].slice(0, 24)
  const arch = vis.filter((f) => latestState.supersededFileIds.has(f.id))
  const nodes = [h('div', { class: 'v6-space-section-head' }, [
    h('h2', { class: 'v6-space-section-title', text: '主稿与来源' }, [], d),
    onUploadFiles ? v6Btn({ id: 'v6-space-upload-btn', class: 'v6-space-upload-link', text: '+ 上传资料', on: { click: onUploadFiles } }, [], d) : null,
  ], d)]

  if (!primary && !rows.length && !arch.length) {
    nodes.push(h('div', { class: 'v6-space-empty' }, [h('p', { text: '暂无文档，可在底部交代起草或上传资料。' }, [], d)], d))
    return nodes
  }

  const fmtMeta = (f, tag) => [tag, f.bytes ? formatBytes(f.bytes) : '', formatRelativeTimeZh(f.updatedAt || f.createdAt)].filter(Boolean).join(' · ')
  if (primary) {
    nodes.push(v6Btn({ id: 'v6-space-primary-draft', class: 'v6-draft-card', dataset: { fileId: primary.id }, on: { click: () => onOpenFile?.(primary, 'compare') } }, [
      createV6MiniDocBadge(primary.filename, false, d),
      h('span', { class: 'v6-draft-info' }, [
        h('strong', { class: 'v6-draft-name', text: primary.filename || primary.path || '主稿' }, [], d),
        h('span', { class: 'v6-draft-meta', text: fmtMeta(primary, primary.version ? `版本 ${primary.version}` : '当前主稿') }, [], d),
      ], d),
      h('span', { class: 'v6-open-compare-pill' }, [h('span', { text: '查看变更' }, [], d), createV6Icon('arrow', 14, '', d)], d),
    ], d))
  }

  for (const f of rows) {
    const off = latestState.latestFileIds.has(f.id)
    nodes.push(v6Btn({ class: 'v6-file-row', dataset: { fileId: f.id }, on: { click: () => onOpenFile?.(f, 'read') } }, [
      createV6MiniDocBadge(f.filename, true, d),
      h('span', { class: 'v6-file-info' }, [
        h('strong', { class: 'v6-file-name', text: f.filename || f.path || f.id }, [], d),
        h('span', { class: 'v6-file-sub', text: fmtMeta(f, off ? '最新成稿' : f.area === 'inputs' ? '来源资料' : '工作文件') }, [], d),
      ], d),
      off ? createV6Icon('shield', 18, 'v6-file-shield', d) : null,
      createV6Icon('right', 16, 'v6-file-chevron', d),
    ], d))
  }

  if (arch.length) {
    nodes.push(v6Btn({
      id: 'v6-space-archive-toggle', class: `v6-archive-toggle${archivedExpanded ? ' is-expanded' : ''}`,
      'aria-expanded': String(Boolean(archivedExpanded)), on: { click: onToggleArchived },
    }, [
      createV6Icon('history', 16, '', d),
      h('span', { text: `${arch.length} 份历史归档 / 共 ${vis.length} 份` }, [], d),
      createV6Icon('down', 15, 'v6-archive-chevron', d),
    ], d))
    if (archivedExpanded) {
      nodes.push(h('div', { id: 'v6-space-archive-list', class: 'v6-archive-list' }, arch.map((f) =>
        v6Btn({ class: 'v6-archive-item', dataset: { archivedFileId: f.id }, on: { click: () => onOpenFile?.(f, 'history') } }, [
          createV6Icon('files', 15, '', d),
          h('span', { class: 'v6-nav-label', text: f.filename || f.path || f.id }, [], d),
          h('span', { class: 'v6-archive-item-time', text: formatRelativeTimeZh(f.updatedAt || f.createdAt) || '归档' }, [], d),
        ], d),
      ), d))
    }
  }
  return nodes
}

registerSpaceRenderer('document', (a) => {
  const m = renderMetricsStrip(a.doc, buildRealSummaryMetrics(a.project, a.files, a.latestState, a.runningCount))
  return [...(m ? [m] : []), ...renderDocumentFilesSection(a.doc, a)]
})

registerSpaceRenderer('miniprogram_devops', (a) => [
  ...(a.devopsHostEl ? [a.devopsHostEl] : []),
  ...renderDocumentFilesSection(a.doc, a),
])
