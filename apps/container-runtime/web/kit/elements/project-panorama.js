// Atomic Panorama Composer: Zero-Compute Visual Project Overview Dashboard (`web/kit/elements/project-panorama.js`).
// Thin composer assembling 5 independent atomic elements (kpi-strip, stacked-bar, bar-list,
// action-cards, workflow-steps). Pure project data and DOM elements.

import { formatBytes } from '../../modules/state.js'
import { createActionCards } from './action-cards.js'
import { createBarList } from './bar-list.js'
import { createKpiStrip } from './kpi-strip.js'
import { createStackedBar } from './stacked-bar.js'
import { createWorkflowSteps } from './workflow-steps.js'

const ARCHIVE_EXTS = new Set(['.zip', '.tar', '.gz', '.tgz', '.rar', '.7z', '.bz2'])
const WORD_EXTS = new Set(['.docx', '.doc', '.wps', '.rtf'])
const EXCEL_EXTS = new Set(['.xlsx', '.xls', '.csv'])
const PDF_EXTS = new Set(['.pdf'])
const TEXT_EXTS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.xml'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff'])

const FORMAT_META = {
  word: { key: 'word', label: 'Word 文档', order: 0 },
  excel: { key: 'excel', label: 'Excel 表格', order: 1 },
  pdf: { key: 'pdf', label: 'PDF 文档', order: 2 },
  text: { key: 'text', label: '文本/结构化', order: 3 },
  image: { key: 'image', label: '图片图纸', order: 4 },
  archive: { key: 'archive', label: '压缩归档', order: 5 },
  other: { key: 'other', label: '其他文件', order: 6 },
}

function getExt(filename) {
  const name = String(filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

function isHiddenSystemFile(file) {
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

function classifyFormat(filename) {
  const ext = getExt(filename)
  if (WORD_EXTS.has(ext)) return 'word'
  if (EXCEL_EXTS.has(ext)) return 'excel'
  if (PDF_EXTS.has(ext)) return 'pdf'
  if (TEXT_EXTS.has(ext)) return 'text'
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (ARCHIVE_EXTS.has(ext)) return 'archive'
  return 'other'
}

function getBadgeForFilename(filename) {
  const ext = getExt(filename)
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

function splitCleanRelativeSegments(file) {
  const raw = String(file?.path || file?.filename || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
  const cleaned = raw.replace(/^(?:inputs|deliverables|working)\//i, '')
  return cleaned.split('/').filter(Boolean)
}

function createDocumentGlyphSvg(doc) {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('ui-icon')
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute(
    'd',
    'M5.5 3.5h6.6l3.4 3.4v9.6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1zM12 3.5V7h3.5',
  )
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.6')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

const overviewCache = new WeakMap()

export function formatFolderDisplayName(name) {
  return String(name || '').replaceAll(' / ', ' › ')
}

// The file array can change in place, including a rename or resize in the middle.
function overviewSignature(files) {
  return files.map((f) => f && [
    f.id, f.filename, f.path, f.area, f.mimeType, f.bytes ?? f.sizeBytes, f.updatedAt, f.version,
  ].join('\0')).join('\n')
}

/**
 * Pure zero-compute analytics selector powering the Project Overview Dashboard (`项目资料全景仪表板`).
 * Works instantly on 356+ files with zero backend/AI round-trips and zero vertical hardcoding.
 */
export function buildProjectOverviewModel(files = [], { isPreviewable = null } = {}) {
  if (!Array.isArray(files)) files = []
  const signature = overviewSignature(files)
  const cached = overviewCache.get(files)
  if (cached && cached.signature === signature && cached.isPreviewable === isPreviewable &&
      cached.entries.every((file, i) => file === files[i]) && cached.entries.length === files.length) {
    return cached.model
  }
  const visible = files.filter(
    (f) => f && !String(f?.mimeType || '').toLowerCase().startsWith('audio/') && !isHiddenSystemFile(f),
  )
  const inputsOnly = visible.filter((f) => !f.area || f.area === 'inputs')
  const sourceFiles = inputsOnly.length > 0 ? inputsOnly : visible

  const totalFiles = sourceFiles.length
  let totalBytes = 0
  let archiveCount = 0
  let archiveBytes = 0

  const formatMap = new Map()
  const segmented = []

  for (const file of sourceFiles) {
    const bytes = Math.max(0, Number(file.bytes ?? file.sizeBytes ?? 0) || 0)
    totalBytes += bytes

    const fmtKey = classifyFormat(file.filename)
    if (fmtKey === 'archive') {
      archiveCount += 1
      archiveBytes += bytes
    }
    const prevFmt = formatMap.get(fmtKey) || { ...FORMAT_META[fmtKey], count: 0, bytes: 0 }
    prevFmt.count += 1
    prevFmt.bytes += bytes
    formatMap.set(fmtKey, prevFmt)

    segmented.push({ file, bytes, fmtKey, segments: splitCleanRelativeSegments(file) })
  }

  const formatBreakdown = Array.from(formatMap.values())
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : b.bytes - a.bytes))
    .map((item) => ({
      ...item,
      pctByCount: totalFiles > 0 ? Math.max(1, Math.round((item.count / totalFiles) * 100)) : 0,
      pctByBytes: totalBytes > 0 ? Math.round((item.bytes / totalBytes) * 100) : 0,
    }))

  // Smart single-root unwrapping: if >85% of files share one top-level wrapper folder, drill 1 level deeper
  const topCounts = new Map()
  for (const entry of segmented) {
    if (entry.segments.length >= 2) {
      const top = entry.segments[0]
      topCounts.set(top, (topCounts.get(top) || 0) + 1)
    }
  }
  let sharedRoot = null
  if (topCounts.size === 1 && totalFiles > 0) {
    const [[onlyTop, cnt]] = Array.from(topCounts.entries())
    if (cnt / totalFiles >= 0.85 && segmented.some((e) => e.segments.length >= 3)) {
      sharedRoot = onlyTop
    }
  }

  const folderMap = new Map()
  for (const entry of segmented) {
    const segs = sharedRoot && entry.segments[0] === sharedRoot
      ? entry.segments.slice(1)
      : entry.segments
    let folderName = '根目录文件'
    if (segs.length >= 3) {
      folderName = `${segs[0]} / ${segs[1]}`
    } else if (segs.length === 2) {
      folderName = segs[0]
    }
    const prev = folderMap.get(folderName) || { name: folderName, count: 0, bytes: 0 }
    prev.count += 1
    prev.bytes += entry.bytes
    folderMap.set(folderName, prev)
  }

  const allFolders = Array.from(folderMap.values()).sort((a, b) =>
    b.count !== a.count ? b.count - a.count : b.bytes - a.bytes,
  )
  const MAX_FOLDERS = 7
  const topFolders = allFolders.slice(0, MAX_FOLDERS)
  if (allFolders.length > MAX_FOLDERS) {
    const rest = allFolders.slice(MAX_FOLDERS)
    topFolders.push({
      name: `其他 ${rest.length} 个目录`,
      count: rest.reduce((s, f) => s + f.count, 0),
      bytes: rest.reduce((s, f) => s + f.bytes, 0),
      isRollup: true,
    })
  }
  const maxFolderCount = Math.max(1, ...topFolders.map((f) => f.count))
  const folderBreakdown = topFolders.map((f) => ({
    ...f,
    sharePct: totalFiles > 0 ? Math.round((f.count / totalFiles) * 100) : 0,
    barPct: Math.max(4, Math.round((f.count / maxFolderCount) * 100)),
  }))

  const notableFiles = [...segmented]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map((entry) => ({
      file: entry.file,
      id: entry.file.id,
      filename: entry.file.filename || '未命名文件',
      bytes: entry.bytes,
      badge: getBadgeForFilename(entry.file.filename),
      isArchive: entry.fmtKey === 'archive',
      isPreviewable: typeof isPreviewable === 'function' ? Boolean(isPreviewable(entry.file)) : false,
      folderLabel:
        entry.segments.length >= 2 ? entry.segments.slice(0, -1).join(' / ') : '根目录',
    }))

  const model = {
    totalFiles,
    totalBytes,
    avgBytes: totalFiles > 0 ? Math.round(totalBytes / totalFiles) : 0,
    archiveCount,
    archiveBytes,
    folderCount: allFolders.length,
    sharedRoot,
    formatBreakdown,
    folderBreakdown,
    notableFiles,
  }
  overviewCache.set(files, { signature, isPreviewable, entries: files.slice(), model })
  return model
}

/**
 * Thin layout composer for the Canvas empty/pre-deliverable surface.
 * Assembles the 5 independent atomic elements (kpi-strip, stacked-bar, bar-list, action-cards, workflow-steps).
 */
export function createProjectPanorama({
  project = null,
  files = [],
  isPreviewable = null,
  onOpenSpace = null,
  onOpenFile = null,
  onQuickPrompt = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null
  const overview = buildProjectOverviewModel(files, { isPreviewable })

  // Zero-file brand-new project -> sleek onboarding dropzone + 4-step workflow diagram
  if (overview.totalFiles === 0) {
    const wrap = doc.createElement('div')
    wrap.id = 'canvas-empty-state'
    wrap.className = 'canvas-empty-editorial is-zero-files'

    const glyph = doc.createElement('div')
    glyph.className = 'canvas-empty-glyph'
    glyph.setAttribute('aria-hidden', 'true')
    glyph.appendChild(createDocumentGlyphSvg(doc))

    const eyebrow = doc.createElement('span')
    eyebrow.className = 'canvas-empty-eyebrow'
    eyebrow.textContent = project?.archivedAt ? '已归档工程' : '成果画布 · 准备就绪'

    const title = doc.createElement('h3')
    title.className = 'canvas-empty-title'
    title.textContent = '主文档与成果待生成'

    const desc = doc.createElement('p')
    desc.className = 'canvas-empty-desc'
    desc.textContent = '拖入杂乱的项目原件，或在左侧直接对话，交付成果将自动汇集于此。'

    const flow = createWorkflowSteps({
      doc,
      className: 'canvas-workflow-diagram',
      ariaLabel: '项目交付工作流',
      steps: [
        { no: '01', label: '拖入杂乱资料' },
        { no: '02', label: '30 秒智能摸排' },
        { no: '03', label: '模块化主文档' },
        { no: '04', label: '一键导出 Word' },
      ],
    })

    const openSpaceBtn = doc.createElement('button')
    openSpaceBtn.type = 'button'
    openSpaceBtn.id = 'btn-canvas-empty-open-space'
    openSpaceBtn.className = 'canvas-empty-cta'
    openSpaceBtn.textContent = '打开项目空间上传材料'
    openSpaceBtn.addEventListener('click', () => onOpenSpace?.('project'))

    wrap.append(glyph, eyebrow, title, desc)
    if (flow) wrap.appendChild(flow)
    wrap.appendChild(openSpaceBtn)
    return wrap
  }

  // Populated inputs/ project -> Zero-Compute Visual Project Overview Dashboard (`项目资料全景仪表板`)
  const dashboard = doc.createElement('div')
  dashboard.id = 'canvas-empty-state'
  dashboard.className = 'canvas-overview-dashboard'

  // 1. Header Row
  const headRow = doc.createElement('header')
  headRow.className = 'overview-head'

  const headCopy = doc.createElement('div')
  headCopy.className = 'overview-head-copy'
  const eyebrow = doc.createElement('span')
  eyebrow.className = 'canvas-empty-eyebrow'
  eyebrow.textContent = project?.archivedAt ? '已归档工程 · 项目资料全景' : '项目资料全景仪表板'

  const title = doc.createElement('h3')
  title.className = 'canvas-empty-title'
  title.textContent = '主文档与成果待生成'

  const sub = doc.createElement('p')
  sub.className = 'overview-head-sub'
  sub.textContent = `已收录 ${overview.totalFiles} 份项目原件（${formatBytes(overview.totalBytes)}），成稿生成后将自动替换展示于此。`
  headCopy.append(eyebrow, title, sub)

  const openSpaceBtn = doc.createElement('button')
  openSpaceBtn.type = 'button'
  openSpaceBtn.id = 'btn-canvas-empty-open-space'
  openSpaceBtn.className = 'canvas-empty-cta'
  openSpaceBtn.textContent = `打开项目空间查看 ${overview.totalFiles} 份原件`
  openSpaceBtn.addEventListener('click', () => onOpenSpace?.('project'))

  headRow.append(headCopy, openSpaceBtn)
  dashboard.appendChild(headRow)

  // 2. KPI Strip + Stacked Format Composition Bar
  const kpiPanel = doc.createElement('section')
  kpiPanel.className = 'overview-panel'
  kpiPanel.setAttribute('aria-label', '资料规模与格式分布')

  const kpiStrip = createKpiStrip({
    doc,
    columns: 3,
    ariaLabel: '项目资料核心指标',
    items: [
      {
        label: '原始资料总数',
        value: `${overview.totalFiles} 份`,
        sub: `${overview.folderCount} 个目录分组`,
      },
      {
        label: '资料总体积',
        value: formatBytes(overview.totalBytes),
        sub: `均值 ${formatBytes(overview.avgBytes)} / 份`,
      },
      {
        label: '文件格式分布',
        value: `${overview.formatBreakdown.length} 类格式`,
        sub:
          overview.archiveCount > 0
            ? `含 ${overview.archiveCount} 份归档包（自动跳过）`
            : '全部支持直接解析',
      },
    ],
  })
  if (kpiStrip) kpiPanel.appendChild(kpiStrip)

  const stackedBar = createStackedBar({
    doc,
    barId: 'overview-format-bar',
    total: overview.totalFiles,
    ariaLabel: overview.formatBreakdown.map((b) => `${b.label} ${b.count}份`).join('，'),
    segments: overview.formatBreakdown.map((b) => ({
      key: b.key,
      label: b.label,
      value: b.count,
      pct: b.pctByCount,
      meta: `${b.count}`,
      title: `${b.label}：${b.count} 份 · ${formatBytes(b.bytes)} (${b.pctByCount}%)`,
    })),
  })
  if (stackedBar) kpiPanel.appendChild(stackedBar)
  dashboard.appendChild(kpiPanel)

  // 3. Two-Column Visualization Grid: Folder Bar List + Notable/Largest Files
  const twoCol = doc.createElement('div')
  twoCol.className = 'overview-two-col'

  const folderPanel = createBarList({
    doc,
    className: 'overview-panel',
    listId: 'overview-folder-bars',
    title: overview.sharedRoot ? `目录结构（${overview.sharedRoot}）` : '目录结构分布',
    meta: `${overview.folderCount} 个目录`,
    ariaLabel: '目录结构分布',
    items: overview.folderBreakdown.map((f) => ({
      label: formatFolderDisplayName(f.name),
      title: f.name,
      value: f.count,
      barPct: f.barPct,
      statText: `${f.count} 份 · ${formatBytes(f.bytes)}`,
      muted: Boolean(f.isRollup),
    })),
  })

  const notablePanel = doc.createElement('section')
  notablePanel.className = 'overview-panel'
  notablePanel.setAttribute('aria-label', '核心大文件与归档提示')

  const notableHead = doc.createElement('div')
  notableHead.className = 'kit-panel-head'
  const notableTitle = doc.createElement('h4')
  notableTitle.className = 'kit-panel-title'
  notableTitle.textContent = '核心大文件与归档提示'
  const notableMeta = doc.createElement('span')
  notableMeta.className = 'kit-panel-meta'
  notableMeta.textContent = '按体积前 5 项'
  notableHead.append(notableTitle, notableMeta)
  notablePanel.appendChild(notableHead)

  const notableList = doc.createElement('div')
  notableList.id = 'overview-notable-files'
  notableList.className = 'overview-notable-list'
  for (const item of overview.notableFiles) {
    const canClickPreview = item.isPreviewable && !item.isArchive
    const rowEl = doc.createElement(canClickPreview ? 'button' : 'div')
    if (canClickPreview) rowEl.type = 'button'
    rowEl.className = `overview-file-row${canClickPreview ? ' is-clickable' : ''}${item.isArchive ? ' is-archive' : ''}`
    rowEl.dataset.fileId = item.id || ''
    rowEl.title = item.isArchive
      ? `${item.filename}（压缩归档将在摸排阶段自动跳过，避免干扰正文解析）`
      : canClickPreview
        ? `点击预览：${item.filename}`
        : item.filename

    const badge = doc.createElement('span')
    badge.className = `space-file-type-tag tone-${item.badge.tone}`
    badge.textContent = item.badge.tag

    const info = doc.createElement('span')
    info.className = 'overview-file-info'
    const fname = doc.createElement('span')
    fname.className = 'overview-file-name'
    fname.textContent = item.filename
    const fsub = doc.createElement('span')
    fsub.className = 'overview-file-meta'
    fsub.textContent = `${formatBytes(item.bytes)} · ${formatFolderDisplayName(item.folderLabel)}`
    fsub.title = item.folderLabel
    info.append(fname, fsub)

    rowEl.append(badge, info)

    if (item.isArchive) {
      const skipPill = doc.createElement('span')
      skipPill.className = 'overview-archive-pill'
      skipPill.textContent = '自动跳过归档'
      rowEl.appendChild(skipPill)
    } else if (canClickPreview) {
      const openHint = doc.createElement('span')
      openHint.className = 'overview-preview-hint'
      openHint.textContent = '预览 →'
      rowEl.appendChild(openHint)
      rowEl.addEventListener('click', () => {
        onOpenFile?.(item.file)
      })
    }

    notableList.appendChild(rowEl)
  }
  notablePanel.appendChild(notableList)

  if (folderPanel) twoCol.appendChild(folderPanel)
  twoCol.appendChild(notablePanel)
  dashboard.appendChild(twoCol)

  // 4. One-Click Action Cards
  const actionCards = createActionCards({
    doc,
    title: '一键启动团队推进',
    gridId: 'overview-action-cards',
    ariaLabel: '一键启动团队推进',
    items: [
      {
        id: 'btn-overview-action-triage',
        tag: '快速摸排',
        heading: '30 秒摸排资料与重复冗余',
        description: `盘点 ${overview.totalFiles} 份原件的核心主题、重复版本与推进路线`,
        ctaLabel: '立即发送指令 →',
        prompt: '先 30 秒摸排这批材料的结构、核心文档与重复冗余，并给出清晰推进方案',
      },
      {
        id: 'btn-overview-action-gap',
        tag: '规范核查',
        heading: '对照规范查缺口与跨文档漂移',
        description: '提取关键条款、审查要求并列出潜在缺口与口径冲突',
        ctaLabel: '立即发送指令 →',
        prompt: '帮我梳理这批材料里的核心规范、关键审查要求与缺失缺口',
      },
      {
        id: 'btn-overview-action-outline',
        tag: '主文档规划',
        heading: '生成模块化主文档框架',
        description: '搭好可分工协作的总稿骨架，支持后续逐章迭代与一键导出 Word',
        ctaLabel: '立即发送指令 →',
        prompt: '基于当前项目材料，先帮我规划并生成模块化主文档目录框架',
      },
    ],
    onAction: (item) => {
      if (item.prompt) onQuickPrompt?.(item.prompt)
    },
  })
  if (actionCards) dashboard.appendChild(actionCards)

  return dashboard
}
