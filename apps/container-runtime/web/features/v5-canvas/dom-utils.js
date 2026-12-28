// Safe DOM, SVG, Path, Time, PDF Geometry/TextLayer & File-Classification Helpers for XuZhang V5 Canvas.
// Strictly constructs DOM via createElement / createElementNS / textContent — ZERO HTML-string sinks.

import { A4_HEIGHT_PX, A4_WIDTH_PX } from '../../modules/state.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
export const PDF_LANDSCAPE_MAX_WIDTH_PX = 960
export const PDF_VIRTUAL_WINDOW_RADIUS = 6

const A4_DOC_EXTS = new Set(['.docx', '.doc', '.docm', '.rtf', '.odt', '.wps'])
const HTML_DRAFT_EXTS = new Set(['.html', '.htm'])
const OFFICE_PDF_CONVERTIBLE_EXTS = new Set([
  '.doc', '.docm', '.wps', '.rtf', '.odt',
  '.ppt', '.pptx', '.pptm', '.odp', '.dps',
  '.xls', '.et', '.ods',
])
const OFFICE_PDF_CONVERTIBLE_MIMES = new Set([
  'application/msword',
  'application/vnd.ms-word.document.macroenabled.12',
  'application/rtf',
  'text/rtf',
  'application/vnd.oasis.opendocument.text',
  'application/kswps',
  'application/vnd.ms-works',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12',
  'application/vnd.oasis.opendocument.presentation',
  'application/ksdps',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/kset',
])
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PDF_EXTS = new Set(['.pdf'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.heic'])
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff'])
const SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.csv', '.tsv', '.ods', '.et'])
const MARKDOWN_EXTS = new Set(['.md', '.markdown'])
const CODE_EXTS = new Set([
  '.txt', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.sql',
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '.py', '.go',
  '.rs', '.css', '.sh', '.log', '.ini', '.toml', '.env',
])

export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue
      if (key === 'className' || key === 'class') {
        node.className = String(val)
      } else if (key === 'text') {
        node.textContent = String(val)
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) {
            node.dataset[dk] = String(dv)
          }
        }
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv !== undefined && sv !== null) {
            node.style[sk] = String(sv)
          }
        }
      } else if (key === 'on' && typeof val === 'object') {
        for (const [evName, handler] of Object.entries(val)) {
          if (typeof handler === 'function') {
            node.addEventListener(evName, handler)
          }
        }
      } else if (key === 'disabled' || key === 'checked' || key === 'selected' || key === 'hidden') {
        node[key] = Boolean(val)
      } else if (key === 'type' || key === 'id' || key === 'title' || key === 'href' || key === 'target' || key === 'rel' || key === 'alt' || key === 'src') {
        node[key] = String(val)
        if (key === 'id' || key === 'href' || key === 'rel' || key === 'target' || key === 'title') {
          node.setAttribute(key, String(val))
        }
      } else {
        node.setAttribute(key, val === true ? '' : String(val))
      }
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

export function svgEl(viewBox, shapes = [], attrs = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('fill', attrs.fill || 'none')
  svg.setAttribute('stroke', attrs.stroke || 'currentColor')
  svg.setAttribute('stroke-width', String(attrs.strokeWidth || 1.5))
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  if (attrs.className) svg.classList.add(...String(attrs.className).split(/\s+/).filter(Boolean))
  if (attrs.width) svg.setAttribute('width', String(attrs.width))
  if (attrs.height) svg.setAttribute('height', String(attrs.height))

  for (const item of shapes) {
    if (!item || !item.tag) continue
    const shape = document.createElementNS(SVG_NS, item.tag)
    for (const [k, v] of Object.entries(item)) {
      if (k === 'tag' || v === undefined || v === null) continue
      shape.setAttribute(k, String(v))
    }
    svg.appendChild(shape)
  }
  return svg
}

export function getExt(filename) {
  const name = String(filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function getBasename(rawPath) {
  const clean = String(rawPath || '').replace(/\\/g, '/').trim()
  if (!clean) return ''
  const parts = clean.split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : clean
}

export function normalizeRelPath(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .trim()
}

export function isSafeRelativeRepoPath(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s || s.length > 300) return false
  if (s.includes('\0') || s.includes('\\')) return false
  if (/^[a-zA-Z]:/.test(s)) return false
  if (/^(?:javascript|vbscript|data|file):/i.test(s)) return false
  if (/^\/(?:Users|home|tmp|var|etc|opt|private|root)\//i.test(s)) return false
  const parts = s.replace(/^\/+/, '').split('/')
  if (parts.some((p) => p === '..' || p === '.')) return false
  return true
}

export function isSafeExternalUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!s) return false
  try {
    const parsed = new URL(s)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function detectPreviewKind(file) {
  if (!file) return 'binary'
  const explicit = String(file.previewKind || '').trim().toLowerCase()
  const ext = getExt(file.filename || file.path)
  const mime = String(file.mimeType || '').split(';')[0].trim().toLowerCase()

  // Strict security block: never preview SVG inline as an image
  if (ext === '.svg' || mime === 'image/svg+xml') return 'binary'
  if (mime.startsWith('audio/')) return 'binary'

  // HTML interactive design drafts MUST classify as `html_draft` even when server file
  // metadata classifies generic text/* files as `code` or `binary`.
  if (explicit === 'html_draft' || HTML_DRAFT_EXTS.has(ext) || mime === 'text/html') {
    return 'html_draft'
  }

  if (
    explicit === 'a4_doc' ||
    explicit === 'pdf' ||
    explicit === 'image' ||
    explicit === 'spreadsheet' ||
    explicit === 'markdown' ||
    explicit === 'code' ||
    explicit === 'binary'
  ) {
    return explicit
  }

  if (A4_DOC_EXTS.has(ext) || mime.includes('wordprocessingml')) return 'a4_doc'
  if (PDF_EXTS.has(ext) || mime === 'application/pdf') return 'pdf'
  if (IMAGE_EXTS.has(ext) || IMAGE_MIMES.has(mime)) return 'image'
  if (
    SPREADSHEET_EXTS.has(ext) ||
    mime === 'text/csv' ||
    mime.includes('spreadsheetml') ||
    mime === 'application/vnd.ms-excel'
  ) {
    return 'spreadsheet'
  }
  if (MARKDOWN_EXTS.has(ext) || mime === 'text/markdown' || mime === 'text/x-markdown') {
    return 'markdown'
  }
  if (CODE_EXTS.has(ext) || mime === 'application/json' || mime.startsWith('text/')) {
    return 'code'
  }
  return 'binary'
}

export function formatFileSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function formatRelativeTimeZh(isoString) {
  if (!isoString) return '刚刚'
  const ts = Date.parse(String(isoString))
  if (!Number.isFinite(ts)) return String(isoString)
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 45) return '刚刚'
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

export function flashFocusPulse(targetEl, durationMs = 1500) {
  if (!targetEl || !targetEl.classList) return null
  targetEl.classList.remove('is-v5-focus-pulse')
  if (typeof targetEl.offsetWidth === 'number') {
    void targetEl.offsetWidth
  }
  targetEl.classList.add('is-v5-focus-pulse')
  return setTimeout(() => {
    targetEl.classList?.remove('is-v5-focus-pulse')
  }, durationMs)
}

export function findBestMatchingFile(files = [], { fileId = null, path = null, basename = null } = {}) {
  const list = Array.isArray(files) ? files.filter(Boolean) : []
  if (list.length === 0) return null

  if (fileId) {
    const exactId = list.find((f) => f.id === fileId || f.fileId === fileId)
    if (exactId) return exactId
  }

  const normPath = normalizeRelPath(path).toLowerCase()
  const normBase = String(basename || getBasename(path) || '').trim().toLowerCase()

  if (normPath) {
    const exactPath = list.find((f) => normalizeRelPath(f.path || f.filename).toLowerCase() === normPath)
    if (exactPath) return exactPath

    const suffixPath = list.find((f) => {
      const fp = normalizeRelPath(f.path || f.filename).toLowerCase()
      return fp.endsWith(`/${normPath}`) || normPath.endsWith(`/${fp}`)
    })
    if (suffixPath) return suffixPath
  }

  if (normBase) {
    const exactBase = list.find((f) => String(f.filename || getBasename(f.path)).trim().toLowerCase() === normBase)
    if (exactBase) return exactBase

    const stripExt = (s) => s.replace(/\.[^.]+$/, '')
    const stemNeedle = stripExt(normBase)
    if (stemNeedle.length >= 2) {
      const stemHit = list.find((f) => {
        const fname = String(f.filename || getBasename(f.path)).trim().toLowerCase()
        return stripExt(fname) === stemNeedle || fname.includes(stemNeedle)
      })
      if (stemHit) return stemHit
    }
  }

  return null
}

export function normalizeTextForMatch(text) {
  return String(text || '')
    .replace(/^[§#]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function extractSectionCode(text) {
  const s = String(text || '').trim()
  const secMatch = s.match(/(?:§\s*)?(\d+(?:\.\d+)+)/)
  if (secMatch) return `§${secMatch[1]}`
  const chapMatch = s.match(/(第\s*[0-9一二三四五六七八九十百]+\s*[章节篇])/)
  if (chapMatch) return chapMatch[1].replace(/\s+/g, '')
  return ''
}

export async function copyTextToClipboard(text) {
  const str = String(text ?? '')
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str)
      return true
    }
  } catch {
    // fallback below
  }
  try {
    if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
      const ta = document.createElement('textarea')
      ta.value = str
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      ta.style.pointerEvents = 'none'
      document.body.appendChild(ta)
      ta.select?.()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      if (ok) return true
    }
  } catch {
    // ignore fallback failure
  }
  return false
}

const NON_TEXT_BINARY_EXT_RE =
  /\.(?:xlsx|xls|xlsm|ods|et|zip|rar|7z|tar|gz|pdf|doc|wps|rtf|odt|ppt|pptx|odp|dps|png|jpe?g|webp|gif|bmp|tif|tiff|heic|mp3|wav|m4a|aac|ogg|mp4|webm|exe|bin|dmg)$/i

function getLowerFileExt(file) {
  const name = String(file?.filename || getBasename(file?.path || '')).trim().toLowerCase()
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx) : ''
}

export function isOoxmlDocx(file) {
  return getLowerFileExt(file) === '.docx'
}

export function isGotenbergDocxEligible(file) {
  if (!file || typeof file !== 'object') return false
  if (isOoxmlDocx(file)) return true
  const ext = getLowerFileExt(file)
  if (ext && ext !== '.docx') return false
  const mime = String(file.mimeType || '').split(';')[0]?.trim().toLowerCase() || ''
  return mime === DOCX_MIME
}

export function hasPdfMagicBytes(buffer) {
  if (!buffer) return false
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : ArrayBuffer.isView(buffer)
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer)
        : null
  if (!bytes || bytes.byteLength < 4) return false
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
}

export function isOfficePdfConvertible(file) {
  if (!file || typeof file !== 'object') return false
  if (isOoxmlDocx(file)) return false
  const ext = getLowerFileExt(file)
  if (ext === '.xlsx' || ext === '.csv' || ext === '.tsv') return false
  if (OFFICE_PDF_CONVERTIBLE_EXTS.has(ext)) return true
  const mime = String(file.mimeType || '').split(';')[0]?.trim().toLowerCase() || ''
  return Boolean(mime && OFFICE_PDF_CONVERTIBLE_MIMES.has(mime))
}

export function isNonTextBinaryFile(file) {
  if (!file || typeof file !== 'object') return false
  if (isOoxmlDocx(file)) return false
  const ext = getLowerFileExt(file)
  if (NON_TEXT_BINARY_EXT_RE.test(ext)) return true
  const kind = detectPreviewKind(file)
  return kind === 'html_draft' || kind === 'spreadsheet' || kind === 'pdf' || kind === 'image' || kind === 'binary'
}

function primaryDocFormatRank(file) {
  if (!file || typeof file !== 'object') return -1
  const name = String(file.filename || getBasename(file.path || '')).trim()
  if (!name || /^readme\.md$/i.test(name)) return -1
  if (String(file.mimeType || '').toLowerCase().startsWith('audio/')) return -1
  if (isNonTextBinaryFile(file)) return -1
  const ext = getLowerFileExt(file)
  if (ext === '.docx') return 0
  if (ext === '.md' || ext === '.markdown') return 1
  if (ext === '.txt') return 2
  return -1
}

export function selectPrimaryRigidA4Doc(files, primaryDocFileId = null) {
  const list = Array.isArray(files) ? files : []
  const areaRank = { deliverables: 0, working: 1, inputs: 2 }

  if (primaryDocFileId) {
    const hit = list.find((f) => f && f.id === primaryDocFileId)
    if (hit && primaryDocFormatRank(hit) >= 0) return hit
  }

  const eligible = list.filter((f) => primaryDocFormatRank(f) >= 0)
  if (eligible.length === 0) return null

  eligible.sort((a, b) => {
    const areaA = Object.prototype.hasOwnProperty.call(areaRank, a.area) ? areaRank[a.area] : 3
    const areaB = Object.prototype.hasOwnProperty.call(areaRank, b.area) ? areaRank[b.area] : 3
    if (areaA !== areaB) return areaA - areaB
    const fmtDiff = primaryDocFormatRank(a) - primaryDocFormatRank(b)
    if (fmtDiff !== 0) return fmtDiff
    const tsB = String(b.updatedAt || b.createdAt || '')
    const tsA = String(a.updatedAt || a.createdAt || '')
    if (tsB !== tsA) return tsB.localeCompare(tsA)
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
  })
  return eligible[0] || null
}

export function buildEmptyA4Card(onBackToBrief) {
  return el(
    'div',
    { className: 'v5-editorial-desk' },
    el(
      'div',
      { className: 'v5-md-sheet v5-canvas-empty' },
      el('h3', { className: 'v5-canvas-empty-title', text: '尚未生成主文档成稿' }),
      el('p', {
        className: 'v5-canvas-empty-sub',
        text: '当前工程仓库尚无 Word（.docx）或 Markdown 主文档成稿。可向右侧主对话交代目标启动起草，或先在左侧目录查看已有参考附件。',
      }),
      el('button', {
        type: 'button',
        className: 'v5-hairline-btn',
        text: '返回项目简报',
        on: { click: () => onBackToBrief?.() },
      }),
    ),
  )
}

export function buildBinaryFallbackCard(targetFile, downloadUrl) {
  return el(
    'div',
    { className: 'v5-reader-desk' },
    el(
      'div',
      { className: 'v5-fallback-porcelain' },
      el('h3', { className: 'v5-fallback-title', text: targetFile?.filename || '未知文件' }),
      el('p', {
        className: 'v5-fallback-sub',
        text: `${formatFileSize(targetFile?.bytes)} · 该格式暂不支持在线预览，请下载原件查看。`,
      }),
      el('a', {
        className: 'v5-hairline-btn',
        href: downloadUrl || '#',
        target: '_blank',
        rel: 'noopener noreferrer',
        download: '',
        text: '下载原文件',
      }),
    ),
  )
}

let sharedPdfMeasureCtx = null
let pdfMeasureCtxChecked = false
function getPdfTextMeasureCtx() {
  if (pdfMeasureCtxChecked) return sharedPdfMeasureCtx
  pdfMeasureCtxChecked = true
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const ctx = document.createElement('canvas')?.getContext?.('2d')
      if (ctx && typeof ctx.measureText === 'function') sharedPdfMeasureCtx = ctx
    }
  } catch {
    sharedPdfMeasureCtx = null
  }
  return sharedPdfMeasureCtx
}

export function computeLogicalPageDimensions(baseVp) {
  const rawW = Math.max(1, Number(baseVp?.width) || 595)
  const rawH = Math.max(1, Number(baseVp?.height) || 842)
  const isLandscape = rawW > rawH * 1.05
  const logicalWidth = isLandscape
    ? Math.min(PDF_LANDSCAPE_MAX_WIDTH_PX, Math.max(A4_WIDTH_PX, Math.round(rawW)))
    : A4_WIDTH_PX
  const logicalScale = logicalWidth / rawW
  const logicalHeight = Math.max(200, Math.round(rawH * logicalScale))
  return { logicalWidth, logicalHeight, logicalScale, isLandscape }
}

function multiplyPdfTransform(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function hydrateOfficialTextLayerSpans(layer, textDivs, vpScale) {
  for (const span of textDivs || []) {
    if (!span || !span.classList) continue
    span.classList.add('v5-pdf-text-span')
    const st = span.style
    if (!st) continue
    const fh = parseFloat(typeof st.getPropertyValue === 'function' ? st.getPropertyValue('--font-height') : '')
    if (Number.isFinite(fh) && fh > 0) {
      st.fontSize = `${(fh * vpScale).toFixed(2)}px`
      st.lineHeight = '1'
    }
    const sx = typeof st.getPropertyValue === 'function' ? st.getPropertyValue('--scale-x').trim() : ''
    const rot = typeof st.getPropertyValue === 'function' ? st.getPropertyValue('--rotate').trim() : ''
    if (sx || rot) {
      const parts = []
      if (rot) parts.push(`rotate(${rot})`)
      if (sx) parts.push(`scaleX(${sx})`)
      st.transform = parts.join(' ')
      st.transformOrigin = '0% 0%'
    }
  }
  return layer
}

export async function buildSelectablePdfTextLayer(page, logicalVp, pdfjsLib, measureCtxOverride = null) {
  if (!page || typeof page.getTextContent !== 'function') return null
  try {
    const textContent = await page.getTextContent()
    const layerW = Math.round(logicalVp.width || A4_WIDTH_PX)
    const layerH = Math.round(logicalVp.height || A4_HEIGHT_PX)
    const vpScale = Number(logicalVp.scale) || 1
    const layer = el('div', {
      className: 'v5-pdf-text-layer',
      style: { width: `${layerW}px`, height: `${layerH}px` },
    })

    // Primary path: Official Mozilla PDF.js TextLayer (pixel-accurate font metrics & scaleX)
    if (typeof pdfjsLib?.TextLayer === 'function' && logicalVp?.rawDims && textContent?.styles) {
      try {
        const tl = new pdfjsLib.TextLayer({ textContentSource: textContent, container: layer, viewport: logicalVp })
        await tl.render()
        layer.style.width = `${layerW}px`
        layer.style.height = `${layerH}px`
        return hydrateOfficialTextLayerSpans(layer, tl.textDivs, vpScale)
      } catch {
        layer.replaceChildren()
      }
    }

    // Fallback path (unit tests / mock PDF.js): accurate scaleX width alignment via measureText
    const items = Array.isArray(textContent?.items) ? textContent.items : []
    const stylesMap = textContent?.styles && typeof textContent.styles === 'object' ? textContent.styles : {}
    const vpTransform = Array.isArray(logicalVp.transform) && logicalVp.transform.length === 6
      ? logicalVp.transform
      : [vpScale, 0, 0, -vpScale, 0, layerH]
    const combine = typeof pdfjsLib?.Util?.transform === 'function' ? pdfjsLib.Util.transform : multiplyPdfTransform
    const measureCtx = measureCtxOverride || getPdfTextMeasureCtx()

    for (const item of items) {
      const str = typeof item?.str === 'string' ? item.str : ''
      if (!str) continue
      const itemTx = Array.isArray(item.transform) && item.transform.length === 6 ? item.transform : [12, 0, 0, 12, 0, 0]
      const tx = combine(vpTransform, itemTx)
      const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12)
      const angle = Math.atan2(tx[1], tx[0])
      const styleMeta = item.fontName ? stylesMap[item.fontName] : null
      const fontFamily = styleMeta?.fontFamily || 'sans-serif'
      const ascentRatio = Number.isFinite(styleMeta?.ascent) && styleMeta.ascent > 0
        ? Math.min(1, Math.max(0.65, styleMeta.ascent))
        : 0.88
      const spanStyle = {
        left: `${(Number.isFinite(tx[4]) ? tx[4] : 0).toFixed(2)}px`,
        top: `${(Number.isFinite(tx[5]) ? tx[5] - fontHeight * ascentRatio : 0).toFixed(2)}px`,
        fontSize: `${fontHeight.toFixed(2)}px`,
        fontFamily,
        lineHeight: '1',
      }
      const transforms = []
      if (Math.abs(angle) > 0.005) transforms.push(`rotate(${angle.toFixed(4)}rad)`)
      const targetW = Number(item.width) > 0 ? Number(item.width) * vpScale : 0
      if (targetW > 0 && measureCtx && typeof measureCtx.measureText === 'function') {
        measureCtx.font = `${fontHeight.toFixed(2)}px ${fontFamily}`
        const natW = Number(measureCtx.measureText(str)?.width) || 0
        if (natW > 0) {
          const sx = Math.min(4, Math.max(0.25, targetW / natW))
          if (Math.abs(sx - 1) > 0.01) transforms.push(`scaleX(${sx.toFixed(4)})`)
        }
      }
      if (transforms.length > 0) {
        spanStyle.transform = transforms.join(' ')
        spanStyle.transformOrigin = '0% 0%'
      }
      layer.appendChild(el('span', { className: 'v5-pdf-text-span', text: str, style: spanStyle }))
      if (item.hasEOL) layer.appendChild(document.createTextNode('\n'))
    }
    return layer
  } catch {
    return null
  }
}
