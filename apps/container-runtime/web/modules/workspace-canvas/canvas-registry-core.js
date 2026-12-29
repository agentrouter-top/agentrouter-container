// Shared constants, global viewer registry, file scope/type predicates,
// version filename parsing helpers, and tiny SVG icon factory.

export const DEFAULT_ANNOTATION_PRESETS = [
  { id: 'revise', label: '需修订', intent: 'revise', tone: 'accent', requiresComment: false },
  { id: 'verify', label: '待核实', intent: 'verify', tone: 'warn', requiresComment: false },
  { id: 'flag_risk', label: '风险标记', intent: 'flag_risk', tone: 'danger', requiresComment: false },
  { id: 'approve', label: '已确认', intent: 'approve', tone: 'success', requiresComment: false },
]

export const WIDTH_STORAGE_KEY = 'ar_workspace_chat_pct'
export const DEFAULT_CHAT_PCT = 43
export const MIN_CHAT_PCT = 30
export const MAX_CHAT_PCT = 62

export const VIRTUAL_OPS_FILE_ID = '__ops_live_canvas__'
export const VIRTUAL_MASTER_DOC_ID = '__master_doc_canvas__'

const PREVIEWABLE_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.docx',
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.csv',
  '.xlsx',
  '.xls',
  '.json',
])

const IMAGE_MIME_SET = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const registeredViewers = []

export function registerCanvasViewer(viewerDef) {
  if (!viewerDef || !viewerDef.id || typeof viewerDef.match !== 'function' || typeof viewerDef.mount !== 'function') {
    throw new Error('Invalid canvas viewer definition')
  }
  const idx = registeredViewers.findIndex((v) => v.id === viewerDef.id)
  if (idx >= 0) registeredViewers[idx] = viewerDef
  else registeredViewers.push(viewerDef)
  registeredViewers.sort((a, b) => (b.priority || 0) - (a.priority || 0))
}

export function unregisterCanvasViewer(viewerId) {
  const idx = registeredViewers.findIndex((v) => v.id === viewerId)
  if (idx < 0) return false
  registeredViewers.splice(idx, 1)
  return true
}

export function listRegisteredCanvasViewers() {
  return [...registeredViewers]
}

export function getFileExtension(filename) {
  const name = String(filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function resolveFileSpaceScope(file) {
  const raw = file?.spaceScope || file?.scope || 'project'
  if (raw === 'shared_studio' || raw === 'shared_customer') return raw
  return 'project'
}

export function isSharedSpaceScope(scope) {
  return scope === 'shared_studio' || scope === 'shared_customer'
}

export function isInternalAgentFile(file) {
  if (!file) return true
  const filename = String(file.filename || '').trim()
  const relPath = String(file.path || '').replace(/\\/g, '/').trim()
  if (filename.startsWith('.ar-') || relPath.startsWith('.ar-') || relPath.includes('/.ar-')) {
    return true
  }
  if (relPath.startsWith('working/specialists/') || relPath.startsWith('specialists/')) {
    return true
  }
  return false
}

export function isCanvasPreviewableFile(file) {
  if (!file) return false
  const mime = String(file.mimeType || '').toLowerCase()
  const ext = getFileExtension(file.filename)
  if (ext === '.svg' || mime === 'image/svg+xml') return false
  if (mime.startsWith('audio/')) return false
  if (PREVIEWABLE_EXTS.has(ext)) return true
  if (
    mime.startsWith('text/') ||
    mime === 'application/pdf' ||
    mime === 'application/json' ||
    mime.includes('wordprocessingml') ||
    IMAGE_MIME_SET.has(mime)
  ) {
    return true
  }
  return registeredViewers.some((v) => {
    try {
      return Boolean(v.match(file))
    } catch {
      return false
    }
  })
}

export function normalizeCanvasFile(raw, defaultScope = 'project') {
  if (!raw) return null
  const scope = resolveFileSpaceScope({ ...raw, spaceScope: raw.spaceScope || raw.scope || defaultScope })
  return {
    ...raw,
    id: raw.id || raw.fileId,
    bytes: Number(raw.bytes ?? raw.sizeBytes ?? 0),
    sizeBytes: Number(raw.sizeBytes ?? raw.bytes ?? 0),
    spaceScope: scope,
    scope,
    area: isSharedSpaceScope(scope) ? scope : (raw.area || 'deliverables'),
  }
}

export function extractVersionFromFilename(filename) {
  const base = String(filename || '').replace(/\.[^.]+$/, '')
  const m = base.match(/(?:^|[_\-\s])(v\d+(?:\.\d+)*)$/i)
  return m ? m[1].toLowerCase() : null
}

export function stripVersionFromBasename(filename) {
  const base = String(filename || '').replace(/\.[^.]+$/, '')
  const stripped = base.replace(/[_\-\s]*v\d+(?:\.\d+)*$/i, '').trim()
  return stripped || base
}

export function parseVersionSortKey(ver) {
  const m = String(ver || '').match(/(\d+(?:\.\d+)*)/)
  if (!m) return null
  return m[1].split('.').map((n) => Number(n) || 0)
}

export function compareVersionEntries(a, b) {
  if (Boolean(a.isWorkingDraft) !== Boolean(b.isWorkingDraft)) {
    return a.isWorkingDraft ? 1 : -1
  }
  const va = parseVersionSortKey(a.versionLabel)
  const vb = parseVersionSortKey(b.versionLabel)
  if (va && vb) {
    const len = Math.max(va.length, vb.length)
    for (let i = 0; i < len; i += 1) {
      const diff = (va[i] || 0) - (vb[i] || 0)
      if (diff !== 0) return diff
    }
  }
  if (a.bundleSeq !== b.bundleSeq) return a.bundleSeq - b.bundleSeq
  return String(a.file.createdAt || '').localeCompare(String(b.file.createdAt || ''))
}

export function getFileKindBadge(filename) {
  const ext = getFileExtension(filename)
  switch (ext) {
    case '.md':
    case '.markdown':
      return { tag: 'MD', tone: 'indigo' }
    case '.docx':
    case '.doc':
      return { tag: 'DOC', tone: 'glacier' }
    case '.pdf':
      return { tag: 'PDF', tone: 'rose' }
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.webp':
    case '.gif':
      return { tag: 'IMG', tone: 'pass' }
    case '.csv':
    case '.xlsx':
    case '.xls':
      return { tag: 'TBL', tone: 'pass' }
    case '.json':
      return { tag: 'JSON', tone: 'amber' }
    case '.txt':
      return { tag: 'TXT', tone: 'neutral' }
    default:
      return { tag: ext ? ext.replace('.', '').toUpperCase().slice(0, 4) : 'FILE', tone: 'neutral' }
  }
}

export function countVisibleProjectFiles(files = []) {
  return (Array.isArray(files) ? files : []).filter(
    (f) => f && !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isInternalAgentFile(f),
  ).length
}

export function createIconSvg(pathD) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('ui-icon')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.6')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}
