// XuZhang V5 C1 Single-Path In-Page Region Screenshot & Vector Markup Controller.
// Pure safe DOM (createElement / createElementNS / textContent ONLY) + HTML5 Canvas.
// Zero blur filters: 4 crisp solid-alpha scrim panes keep selected pixels 100% sharp.
// Unified single destination: "放入对话" -> crisp PNG File + previewUrl for C3 28px chip.

import { createEl, getDocument } from './dom-svg.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const MIN_SELECTION_PX = 16
const SCRIM_COLOR = 'rgba(24, 23, 37, 0.28)'
const HIGHLIGHT_STROKE = 'rgba(246, 205, 97, 0.46)'
const FALLBACK_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='
const GUIDE_IDLE = '按住鼠标左键拖拽框选区域 · 放入对话后可让 Agent 分析或代为提交反馈 · Esc 退出'
const GUIDE_ANNOT = '在选区内拖拽可画矩形框 / 箭头 / 高亮，完成后点击「放入对话」'
const TOOLBAR_HINT = '放入对话后，可直接让 Agent 处理或代提反馈'

export const REGION_CAPTURE_TOOLS = Object.freeze(['rect', 'arrow', 'highlight'])
export const REGION_CAPTURE_COLORS = Object.freeze({ indigo: '#4A429A', crimson: '#D94848' })

export function formatScreenshotFilename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const p = (n) => String(n).padStart(2, '0')
  return `screenshot-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`
}

function svgNode(doc, tag, attrs = {}) {
  const node = doc.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  return node
}

const TOOL_ICON_SHAPES = {
  rect: [['rect', { x: 2.2, y: 3.2, width: 11.6, height: 9.6, rx: 1.6 }]],
  arrow: [['path', { d: 'M3 13 13 3M7.2 3H13v5.8' }]],
  highlight: [['path', { d: 'M3 11.2 9.8 4.4l2.4 2.4-6.8 6.8H3v-2.4z' }], ['path', { d: 'M2.5 14h11', 'stroke-opacity': 0.45 }]],
  undo: [['path', { d: 'M5.5 4.2 2.5 7l3 2.8' }], ['path', { d: 'M2.8 7h6.4a3.8 3.8 0 1 1 0 7.6H7.2' }]],
  reselect: [['path', { d: 'M3.2 6.2V3.8a.8.8 0 0 1 .8-.8h2.4M9.6 3h2.4a.8.8 0 0 1 .8.8v2.4M12.8 9.8v2.4a.8.8 0 0 1-.8.8H9.6M6.4 13H4a.8.8 0 0 1-.8-.8V9.8' }]],
}

function createToolIcon(doc, kind) {
  const svg = svgNode(doc, 'svg', {
    viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })
  for (const [tag, attrs] of TOOL_ICON_SHAPES[kind] || []) svg.appendChild(svgNode(doc, tag, attrs))
  return svg
}

function decodeBase64(b64) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') return new Uint8Array(Buffer.from(b64, 'base64'))
  return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
}

async function canvasToPngOutput(canvas, win, filename) {
  let previewUrl = ''
  try {
    const raw = canvas?.toDataURL?.('image/png')
    if (typeof raw === 'string' && raw.startsWith('data:image/png')) previewUrl = raw
  } catch { /* ignore tainted toDataURL */ }

  let blob = null
  if (typeof canvas?.toBlob === 'function') {
    blob = await new Promise((resolve) => {
      try { canvas.toBlob((res) => resolve(res || null), 'image/png') } catch { resolve(null) }
    })
  }
  if (!previewUrl) previewUrl = `data:image/png;base64,${FALLBACK_PNG_B64}`
  if (!blob) {
    const b64 = previewUrl.includes(',') ? previewUrl.slice(previewUrl.indexOf(',') + 1) : FALLBACK_PNG_B64
    let bytes
    try { bytes = decodeBase64(b64 || FALLBACK_PNG_B64) } catch { bytes = decodeBase64(FALLBACK_PNG_B64) }
    const BlobCtor = win?.Blob || (typeof Blob !== 'undefined' ? Blob : null)
    blob = BlobCtor ? new BlobCtor([bytes], { type: 'image/png' }) : { size: bytes.byteLength, type: 'image/png' }
  }
  const FileCtor = win?.File || (typeof File !== 'undefined' ? File : null)
  const file = FileCtor
    ? new FileCtor([blob], filename, { type: 'image/png', lastModified: Date.now() })
    : Object.assign(blob, { name: filename, type: 'image/png', lastModified: Date.now() })
  return { file, previewUrl }
}

function collectSafeDocumentCss(doc) {
  const chunks = []
  for (const sheet of doc?.styleSheets ? Array.from(doc.styleSheets) : []) {
    try {
      for (const rule of sheet.cssRules ? Array.from(sheet.cssRules) : []) chunks.push(rule.cssText)
    } catch { /* skip cross-origin stylesheets */ }
  }
  return chunks.join('\n')
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') { ctx.roundRect(x, y, w, h, rad); return }
  ctx.moveTo(x + rad, y); ctx.lineTo(x + w - rad, y); ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h - rad); ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  ctx.lineTo(x + rad, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - rad)
  ctx.lineTo(x, y + rad); ctx.quadraticCurveTo(x, y, x + rad, y); ctx.closePath()
}

function compositeVisibleCanvases(ctx, doc, rect) {
  let count = 0
  if (typeof doc?.querySelectorAll !== 'function') return count
  for (const src of Array.from(doc.querySelectorAll('canvas'))) {
    if (src.closest?.('.v5-rc-overlay') || !src.width || !src.height) continue
    const cr = src.getBoundingClientRect?.()
    if (!cr || cr.width <= 0 || cr.height <= 0) continue
    const ix1 = Math.max(rect.x, cr.left), iy1 = Math.max(rect.y, cr.top)
    const iw = Math.min(rect.x + rect.width, cr.right) - ix1
    const ih = Math.min(rect.y + rect.height, cr.bottom) - iy1
    if (iw <= 0 || ih <= 0) continue
    const rx = src.width / cr.width, ry = src.height / cr.height
    try {
      ctx.drawImage(src, (ix1 - cr.left) * rx, (iy1 - cr.top) * ry, iw * rx, ih * ry, ix1 - rect.x, iy1 - rect.y, iw, ih)
      count += 1
    } catch { /* skip tainted canvas */ }
  }
  return count
}

async function captureDomViaForeignObject(doc, win, rect, dpr) {
  const XMLSer = win?.XMLSerializer || (typeof XMLSerializer !== 'undefined' ? XMLSerializer : null)
  const ImgCtor = win?.Image || (typeof Image !== 'undefined' ? Image : null)
  if (!XMLSer || !ImgCtor || !doc?.body?.cloneNode) return null
  const vw = Math.max(1, win?.innerWidth || doc.documentElement?.clientWidth || rect.x + rect.width)
  const vh = Math.max(1, win?.innerHeight || doc.documentElement?.clientHeight || rect.y + rect.height)
  try {
    const rw = Math.round(rect.width), rh = Math.round(rect.height)
    const svg = svgNode(doc, 'svg', { xmlns: SVG_NS, width: rw, height: rh, viewBox: `0 0 ${rw} ${rh}` })
    const fo = svgNode(doc, 'foreignObject', { x: 0, y: 0, width: rw, height: rh })
    const wrap = doc.createElementNS(XHTML_NS, 'div')
    wrap.setAttribute('style', `position:relative;width:${rw}px;height:${rh}px;overflow:hidden;background:#FFFFFF;`)
    const css = collectSafeDocumentCss(doc)
    if (css) {
      const styleEl = doc.createElementNS(XHTML_NS, 'style')
      styleEl.textContent = css
      wrap.appendChild(styleEl)
    }
    const clone = doc.body.cloneNode(true)
    for (const n of Array.from(clone.querySelectorAll?.('.v5-rc-overlay, script') || [])) n.parentNode?.removeChild(n)
    const shift = doc.createElementNS(XHTML_NS, 'div')
    shift.setAttribute('style', `position:absolute;left:${-(rect.x + (Number(win?.scrollX) || 0))}px;top:${-(rect.y + (Number(win?.scrollY) || 0))}px;width:${vw}px;height:${vh}px;`)
    shift.appendChild(clone); wrap.appendChild(shift); fo.appendChild(wrap); svg.appendChild(fo)
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSer().serializeToString(svg))}`
    const img = await new Promise((resolve) => {
      const el = new ImgCtor()
      const t = setTimeout(() => resolve(null), 900)
      el.onload = () => { clearTimeout(t); resolve(el) }
      el.onerror = () => { clearTimeout(t); resolve(null) }
      el.src = url
    })
    if (!img) return null
    const probe = doc.createElement('canvas')
    probe.width = Math.max(1, Math.round(rw * dpr)); probe.height = Math.max(1, Math.round(rh * dpr))
    const pCtx = probe.getContext?.('2d')
    if (!pCtx) return null
    pCtx.scale?.(dpr, dpr); pCtx.drawImage(img, 0, 0, rw, rh)
    probe.toDataURL('image/png')
    return probe
  } catch { return null }
}

function paintFallbackDomText(ctx, doc, win, rect) {
  if (!doc?.body || typeof doc.querySelectorAll !== 'function') return
  let drawn = 0
  for (const el of Array.from(doc.querySelectorAll('h1,h2,h3,h4,p,li,th,td,span,a,button,label,pre,code'))) {
    if (drawn >= 120 || el.closest?.('.v5-rc-overlay') || el.children?.length > 0) continue
    const text = String(el.textContent || '').replace(/\s+/g, ' ').trim()
    const er = text ? el.getBoundingClientRect?.() : null
    if (!er || er.width <= 0 || er.height <= 0) continue
    if (er.right < rect.x || er.left > rect.x + rect.width || er.bottom < rect.y || er.top > rect.y + rect.height) continue
    const cs = win?.getComputedStyle?.(el)
    const size = Math.max(10, Math.min(24, parseFloat(cs?.fontSize || '13') || 13))
    ctx.fillStyle = cs?.color || '#181725'
    ctx.font = `${cs?.fontWeight || '400'} ${size}px "MiSans","Inter","Microsoft YaHei UI",sans-serif`
    ctx.textBaseline = 'top'
    ctx.fillText(text.slice(0, 140), er.left - rect.x, er.top - rect.y, Math.max(24, er.width))
    drawn += 1
  }
}

async function captureViaDisplayMedia(win, doc, rect, dpr) {
  const md = win?.navigator?.mediaDevices
  if (typeof md?.getDisplayMedia !== 'function') return null
  let stream = null
  try {
    stream = await md.getDisplayMedia({ video: { preferCurrentTab: true }, audio: false, preferCurrentTab: true })
    const video = doc.createElement('video')
    video.muted = true; video.srcObject = stream
    await video.play?.()
    if (!(video.videoWidth > 0 && video.videoHeight > 0)) return null
    const vw = Math.max(1, win?.innerWidth || rect.x + rect.width)
    const vh = Math.max(1, win?.innerHeight || rect.y + rect.height)
    const out = doc.createElement('canvas')
    out.width = Math.max(1, Math.round(rect.width * dpr)); out.height = Math.max(1, Math.round(rect.height * dpr))
    out.getContext?.('2d')?.drawImage(
      video, (rect.x / vw) * video.videoWidth, (rect.y / vh) * video.videoHeight,
      (rect.width / vw) * video.videoWidth, (rect.height / vh) * video.videoHeight, 0, 0, out.width, out.height,
    )
    return out
  } catch { return null }
  finally { for (const track of stream?.getTracks?.() || []) track.stop?.() }
}

function paintAnnotationsOnCanvas(ctx, annotations) {
  for (const a of annotations) {
    ctx.save?.()
    if (a.tool === 'rect') {
      ctx.strokeStyle = a.color; ctx.lineWidth = 2.4
      drawRoundedRect(ctx, Math.min(a.x1, a.x2), Math.min(a.y1, a.y2), Math.abs(a.x2 - a.x1), Math.abs(a.y2 - a.y1), 4)
      ctx.stroke()
    } else if (a.tool === 'highlight') {
      const pts = a.points?.length >= 2 ? a.points : [{ x: a.x1, y: a.y1 }, { x: a.x2, y: a.y2 }]
      ctx.globalCompositeOperation = 'multiply'
      ctx.strokeStyle = a.color || HIGHLIGHT_STROKE
      ctx.lineWidth = 18; ctx.lineCap = 'round'; ctx.lineJoin = 'round'
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y)
      for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y)
      ctx.stroke()
    } else if (a.tool === 'arrow') {
      const ang = Math.atan2(a.y2 - a.y1, a.x2 - a.x1), head = 11
      ctx.strokeStyle = a.color; ctx.fillStyle = a.color; ctx.lineWidth = 2.4; ctx.lineCap = 'round'
      ctx.beginPath(); ctx.moveTo(a.x1, a.y1)
      ctx.lineTo(a.x2 - Math.cos(ang) * (head * 0.65), a.y2 - Math.sin(ang) * (head * 0.65)); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(a.x2, a.y2)
      ctx.lineTo(a.x2 - head * Math.cos(ang - Math.PI / 6), a.y2 - head * Math.sin(ang - Math.PI / 6))
      ctx.lineTo(a.x2 - head * Math.cos(ang + Math.PI / 6), a.y2 - head * Math.sin(ang + Math.PI / 6))
      ctx.closePath(); ctx.fill()
    }
    ctx.restore?.()
  }
}

async function renderRegionSnapshot({ doc, win, rect, annotations, captureViewportCanvas, allowDisplayMedia }) {
  const dpr = Math.min(2, Math.max(1, Number(win?.devicePixelRatio) || 1))
  const outW = Math.max(1, Math.round(rect.width)), outH = Math.max(1, Math.round(rect.height))
  const vw = Math.max(1, win?.innerWidth || doc.documentElement?.clientWidth || rect.x + outW)
  const vh = Math.max(1, win?.innerHeight || doc.documentElement?.clientHeight || rect.y + outH)
  const outCanvas = doc.createElement('canvas')
  outCanvas.width = Math.round(outW * dpr); outCanvas.height = Math.round(outH * dpr)
  const ctx = outCanvas.getContext?.('2d')

  if (ctx) {
    ctx.scale?.(dpr, dpr); ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, outW, outH)
    let captured = false
    const box = { x: rect.x, y: rect.y, width: outW, height: outH }
    const tryDraw = (src, fullViewport) => {
      if (!src || !(src.width > 0 && src.height > 0)) return false
      try {
        if (fullViewport) {
          ctx.drawImage(src, rect.x * (src.width / vw), rect.y * (src.height / vh), outW * (src.width / vw), outH * (src.height / vh), 0, 0, outW, outH)
        } else {
          ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, outW, outH)
        }
        return true
      } catch { return false }
    }
    if (typeof captureViewportCanvas === 'function') {
      try {
        const src = await captureViewportCanvas(box, { viewport: { width: vw, height: vh }, dpr })
        const isFull = Boolean(src && src.width >= vw - 2 && src.height >= vh - 2 && (outW < vw - 2 || outH < vh - 2))
        captured = tryDraw(src, isFull)
      } catch { captured = false }
    }
    if (!captured) {
      captured = tryDraw(await captureDomViaForeignObject(doc, win, box, dpr), false)
      if (!captured && allowDisplayMedia) captured = tryDraw(await captureViaDisplayMedia(win, doc, box, dpr), false)
      if (!captured) paintFallbackDomText(ctx, doc, win, box)
      compositeVisibleCanvases(ctx, doc, box)
    }
    paintAnnotationsOnCanvas(ctx, annotations)
  }
  const { file, previewUrl } = await canvasToPngOutput(outCanvas, win, formatScreenshotFilename())
  return { file, previewUrl, width: outW, height: outH }
}

export function createRegionCaptureController({
  doc, win, onCapturedFile = null, onCancel = null, captureViewportCanvas = null, allowDisplayMedia = false,
} = {}) {
  const d = getDocument(doc)
  const w = win || d?.defaultView || (typeof window !== 'undefined' ? window : null)
  const s = {
    open: false, destroyed: false, phase: 'idle', rect: null, startX: 0, startY: 0,
    tool: 'rect', color: REGION_CAPTURE_COLORS.indigo, annotations: [], draft: null, finalizing: false,
  }
  let ui = null

  const viewportSize = () => ({
    vw: Math.max(320, Number(w?.innerWidth) || Number(d?.documentElement?.clientWidth) || 1280),
    vh: Math.max(240, Number(w?.innerHeight) || Number(d?.documentElement?.clientHeight) || 800),
  })

  function updateScrims() {
    if (!ui) return
    const { vw, vh } = viewportSize(), r = s.rect
    const panes = !r
      ? [['top', 0, 0, vw, vh], ['bottom', 0, 0, 0, 0], ['left', 0, 0, 0, 0], ['right', 0, 0, 0, 0]]
      : [
          ['top', 0, 0, vw, Math.max(0, r.y)],
          ['bottom', 0, r.y + r.height, vw, Math.max(0, vh - r.y - r.height)],
          ['left', 0, r.y, Math.max(0, r.x), r.height],
          ['right', r.x + r.width, r.y, Math.max(0, vw - r.x - r.width), r.height],
        ]
    for (const [side, left, top, width, height] of panes) {
      const el = ui.scrims[side]
      if (width <= 0 || height <= 0) { el.style.display = 'none'; continue }
      el.style.display = 'block'; el.style.background = SCRIM_COLOR
      el.style.left = `${Math.round(left)}px`; el.style.top = `${Math.round(top)}px`
      el.style.width = `${Math.round(width)}px`; el.style.height = `${Math.round(height)}px`
    }
  }

  function syncToolbar() {
    if (!ui) return
    ui.undoBtn.disabled = s.annotations.length === 0
    for (const btn of ui.toolBtns) {
      const on = btn.dataset.tool === s.tool
      btn.classList.toggle('is-active', on); btn.setAttribute('aria-pressed', String(on))
    }
    for (const sw of ui.swatchBtns) {
      const on = sw.dataset.color === s.color
      sw.classList.toggle('is-active', on); sw.setAttribute('aria-pressed', String(on))
    }
  }

  function renderAnnotationsSvg() {
    if (!ui || !d) return
    ui.svg.replaceChildren()
    const defs = svgNode(d, 'defs')
    for (const [id, fill] of [['v5-rc-ah-indigo', REGION_CAPTURE_COLORS.indigo], ['v5-rc-ah-crimson', REGION_CAPTURE_COLORS.crimson]]) {
      const mk = svgNode(d, 'marker', { id, markerWidth: 8, markerHeight: 8, refX: 6.5, refY: 3.5, orient: 'auto' })
      mk.appendChild(svgNode(d, 'polygon', { points: '0 0, 7 3.5, 0 7', fill })); defs.appendChild(mk)
    }
    ui.svg.appendChild(defs)
    for (const a of s.draft ? [...s.annotations, s.draft] : s.annotations) {
      if (a.tool === 'rect') {
        ui.svg.appendChild(svgNode(d, 'rect', {
          'data-annot-tool': 'rect', x: Math.min(a.x1, a.x2), y: Math.min(a.y1, a.y2),
          width: Math.abs(a.x2 - a.x1), height: Math.abs(a.y2 - a.y1), rx: 4, fill: 'none', stroke: a.color, 'stroke-width': 2.2,
        }))
      } else if (a.tool === 'highlight') {
        const pts = a.points?.length >= 2 ? a.points : [{ x: a.x1, y: a.y1 }, { x: a.x2, y: a.y2 }]
        const pl = svgNode(d, 'polyline', {
          'data-annot-tool': 'highlight', points: pts.map((p) => `${p.x},${p.y}`).join(' '),
          fill: 'none', stroke: a.color || HIGHLIGHT_STROKE, 'stroke-width': 18, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        })
        if (pl.style) pl.style.mixBlendMode = 'multiply'
        ui.svg.appendChild(pl)
      } else if (a.tool === 'arrow') {
        const mk = a.color === REGION_CAPTURE_COLORS.crimson ? 'url(#v5-rc-ah-crimson)' : 'url(#v5-rc-ah-indigo)'
        ui.svg.appendChild(svgNode(d, 'line', {
          'data-annot-tool': 'arrow', x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2,
          stroke: a.color, 'stroke-width': 2.2, 'stroke-linecap': 'round', 'marker-end': mk,
        }))
      }
    }
  }

  function layout() {
    if (!ui) return
    const { vw, vh } = viewportSize(), r = s.rect
    if (!r) {
      ui.box.classList.add('hidden'); ui.toolbarWrap.classList.add('hidden'); ui.guideDim.classList.add('hidden')
      updateScrims(); return
    }
    ui.box.classList.remove('hidden')
    ui.box.style.left = `${Math.round(r.x)}px`; ui.box.style.top = `${Math.round(r.y)}px`
    ui.box.style.width = `${Math.round(r.width)}px`; ui.box.style.height = `${Math.round(r.height)}px`
    const dim = `${Math.round(r.width)} × ${Math.round(r.height)} px`
    ui.dimBadge.textContent = dim; ui.dimBadge.classList.toggle('is-inside', r.y < 32)
    ui.guideDim.textContent = dim; ui.guideDim.classList.remove('hidden')
    updateScrims()

    if (s.phase === 'annotating' || s.phase === 'drawing') {
      ui.toolbarWrap.classList.remove('hidden')
      const tbW = ui.toolbarWrap.offsetWidth || 476, tbH = ui.toolbarWrap.offsetHeight || 68
      let left = r.x + r.width - tbW
      if (left < 12) left = Math.max(12, r.x)
      if (left + tbW > vw - 12) left = Math.max(12, vw - tbW - 12)
      let top = r.y + r.height + 10, place = 'below'
      if (top + tbH > vh - 10) {
        if (r.y - tbH - 10 >= 54) { top = r.y - tbH - 10; place = 'above' }
        else { top = Math.max(54, vh - tbH - 14); place = 'inside' }
      }
      ui.toolbarWrap.dataset.placement = place
      ui.toolbarWrap.style.left = `${Math.round(left)}px`; ui.toolbarWrap.style.top = `${Math.round(top)}px`
    } else { ui.toolbarWrap.classList.add('hidden') }
    renderAnnotationsSvg()
  }

  function resetToIdle() {
    s.phase = 'idle'; s.rect = null; s.annotations = []; s.draft = null
    if (ui) ui.guideText.textContent = GUIDE_IDLE
    syncToolbar(); layout()
  }

  function onMouseDown(e) {
    if (!s.open || s.finalizing || (e.button !== undefined && e.button !== 0)) return
    const tEl = e.target?.closest ? e.target : e.target?.parentNode
    if (tEl?.closest?.('.v5-rc-toolbar-wrap') || tEl?.closest?.('.v5-rc-guide-pill')) return
    const { vw, vh } = viewportSize()
    const px = Math.max(0, Math.min(vw, Number(e.clientX) || 0)), py = Math.max(0, Math.min(vh, Number(e.clientY) || 0))
    const r = s.rect
    if (s.phase === 'annotating' && r && px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height) {
      s.phase = 'drawing'
      const lx = px - r.x, ly = py - r.y
      s.draft = {
        tool: s.tool, color: s.tool === 'highlight' ? HIGHLIGHT_STROKE : s.color,
        x1: lx, y1: ly, x2: lx, y2: ly, points: s.tool === 'highlight' ? [{ x: lx, y: ly }] : undefined,
      }
      return
    }
    s.phase = 'selecting'; s.startX = px; s.startY = py; s.annotations = []; s.draft = null
    s.rect = { x: px, y: py, width: 1, height: 1 }
    syncToolbar(); layout()
  }

  function onMouseMove(e) {
    if (!s.open || s.finalizing) return
    const { vw, vh } = viewportSize()
    const px = Math.max(0, Math.min(vw, Number(e.clientX) || 0)), py = Math.max(0, Math.min(vh, Number(e.clientY) || 0))
    if (s.phase === 'selecting') {
      s.rect = { x: Math.min(s.startX, px), y: Math.min(s.startY, py), width: Math.max(1, Math.abs(px - s.startX)), height: Math.max(1, Math.abs(py - s.startY)) }
      layout()
    } else if (s.phase === 'drawing' && s.draft && s.rect) {
      const lx = Math.max(0, Math.min(s.rect.width, px - s.rect.x)), ly = Math.max(0, Math.min(s.rect.height, py - s.rect.y))
      s.draft.x2 = lx; s.draft.y2 = ly
      if (s.draft.tool === 'highlight' && Array.isArray(s.draft.points)) {
        const last = s.draft.points[s.draft.points.length - 1]
        if (!last || Math.hypot(lx - last.x, ly - last.y) >= 2) s.draft.points.push({ x: lx, y: ly })
      }
      renderAnnotationsSvg()
    }
  }

  function onMouseUp() {
    if (!s.open || s.finalizing) return
    if (s.phase === 'selecting') {
      if (s.rect && s.rect.width >= MIN_SELECTION_PX && s.rect.height >= MIN_SELECTION_PX) {
        s.phase = 'annotating'; if (ui) ui.guideText.textContent = GUIDE_ANNOT; layout()
      } else { resetToIdle() }
    } else if (s.phase === 'drawing') {
      if (s.draft && Math.hypot(s.draft.x2 - s.draft.x1, s.draft.y2 - s.draft.y1) >= 4) { s.annotations.push(s.draft); syncToolbar() }
      s.draft = null; s.phase = 'annotating'; renderAnnotationsSvg()
    }
  }

  function onKeyDown(e) {
    if (!s.open) return
    if (e.key === 'Escape') { e.preventDefault?.(); e.stopPropagation?.(); cancelCapture() }
    else if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'z' && s.annotations.length > 0 && !s.finalizing) {
      e.preventDefault?.(); s.annotations.pop(); syncToolbar(); renderAnnotationsSvg()
    }
  }

  function onResize() {
    if (!s.open) return
    if (s.rect) {
      const { vw, vh } = viewportSize()
      s.rect = {
        x: Math.max(0, Math.min(s.rect.x, vw - MIN_SELECTION_PX)), y: Math.max(0, Math.min(s.rect.y, vh - MIN_SELECTION_PX)),
        width: Math.min(s.rect.width, vw), height: Math.min(s.rect.height, vh),
      }
    }
    layout()
  }

  async function finalizeCapture() {
    if (!s.open || !s.rect || s.finalizing) return
    s.finalizing = true
    if (ui) ui.confirmBtn.disabled = true
    const snapRect = { ...s.rect }, snapAnnots = s.annotations.map((a) => ({ ...a, points: a.points?.map((p) => ({ ...p })) }))
    try {
      if (allowDisplayMedia && ui?.overlay?.style) ui.overlay.style.visibility = 'hidden'
      const res = await renderRegionSnapshot({ doc: d, win: w, rect: snapRect, annotations: snapAnnots, captureViewportCanvas, allowDisplayMedia })
      close()
      onCapturedFile?.(res.file, { previewUrl: res.previewUrl, width: res.width, height: res.height })
    } catch { close(); onCancel?.() }
    finally { s.finalizing = false }
  }

  function makeBtn(cls, label, title, onClick, iconKind = null) {
    const btn = createEl(d, 'button', cls)
    btn.type = 'button'; if (title) btn.title = title
    if (iconKind) btn.append(createToolIcon(d, iconKind), createEl(d, 'span', '', label))
    else btn.textContent = label
    btn.addEventListener('click', onClick)
    return btn
  }

  function buildUi() {
    const overlay = createEl(d, 'div', 'v5-rc-overlay')
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-label', '网页内区域截图与矢量标注')
    const scrims = {}
    for (const side of ['top', 'bottom', 'left', 'right']) {
      const pane = createEl(d, 'div', 'v5-rc-scrim'); pane.dataset.scrim = side; scrims[side] = pane; overlay.appendChild(pane)
    }
    const guide = createEl(d, 'div', 'v5-rc-guide-pill')
    const dot = createEl(d, 'span', 'v5-rc-guide-dot'); dot.setAttribute('aria-hidden', 'true')
    const guideText = createEl(d, 'span', 'v5-rc-guide-text', GUIDE_IDLE)
    const guideDim = createEl(d, 'span', 'v5-rc-guide-dim hidden')
    const exitBtn = makeBtn('v5-rc-guide-btn', '退出', '退出截图 (Esc)', cancelCapture); exitBtn.dataset.action = 'cancel-top'
    guide.append(dot, guideText, guideDim, exitBtn)

    const box = createEl(d, 'div', 'v5-rc-box hidden')
    for (const pos of ['tl', 'tr', 'bl', 'br']) {
      const h = createEl(d, 'span', `v5-rc-handle ${pos}`); h.setAttribute('aria-hidden', 'true'); box.appendChild(h)
    }
    const dimBadge = createEl(d, 'span', 'v5-rc-dim-badge')
    const svg = svgNode(d, 'svg', { class: 'v5-rc-annot-svg', 'aria-hidden': 'true' })
    box.append(dimBadge, svg)

    const toolbarWrap = createEl(d, 'div', 'v5-rc-toolbar-wrap hidden')
    const toolbar = createEl(d, 'div', 'v5-rc-toolbar')
    toolbar.setAttribute('role', 'toolbar'); toolbar.setAttribute('aria-label', '截图矢量标注工具栏')
    const toolBtns = [['rect', '矩形框', '拖拽画矩形框'], ['arrow', '箭头', '拖拽画指向箭头'], ['highlight', '高亮', '拖拽涂抹高亮']].map(([id, label, title]) => {
      const btn = makeBtn('v5-rc-btn', label, title, () => { s.tool = id; syncToolbar() }, id)
      btn.dataset.tool = id; toolbar.appendChild(btn); return btn
    })
    toolbar.appendChild(createEl(d, 'span', 'v5-rc-sep'))
    const swatchBtns = [[REGION_CAPTURE_COLORS.indigo, '靛蓝墨色'], [REGION_CAPTURE_COLORS.crimson, '朱红批注']].map(([hex, label]) => {
      const sw = createEl(d, 'button', 'v5-rc-swatch')
      sw.type = 'button'; sw.dataset.color = hex; sw.title = label; sw.setAttribute('aria-label', label); sw.style.background = hex
      sw.addEventListener('click', () => { s.color = hex; syncToolbar() }); toolbar.appendChild(sw); return sw
    })
    const undoBtn = makeBtn('v5-rc-btn', '撤销', '撤销上一笔 (Ctrl+Z)', () => {
      if (s.annotations.length === 0) return
      s.annotations.pop(); syncToolbar(); renderAnnotationsSvg()
    }, 'undo')
    undoBtn.dataset.action = 'undo'; undoBtn.disabled = true
    const reselectBtn = makeBtn('v5-rc-btn', '重选', '重新框选区域', resetToIdle, 'reselect'); reselectBtn.dataset.action = 'reselect'
    const confirmBtn = makeBtn('v5-rc-primary', '放入对话', '将标注截图放入对话', () => { void finalizeCapture() }); confirmBtn.dataset.action = 'confirm'
    const cancelBtn = makeBtn('v5-rc-cancel', '取消', '取消 (Esc)', cancelCapture); cancelBtn.dataset.action = 'cancel'

    toolbar.append(undoBtn, reselectBtn, createEl(d, 'span', 'v5-rc-sep'), confirmBtn, cancelBtn)
    toolbarWrap.append(toolbar, createEl(d, 'div', 'v5-rc-toolbar-hint', TOOLBAR_HINT))
    overlay.append(guide, box, toolbarWrap)
    overlay.addEventListener('mousedown', onMouseDown)
    return { overlay, scrims, guideText, guideDim, box, dimBadge, svg, toolbarWrap, undoBtn, confirmBtn, toolBtns, swatchBtns }
  }

  function close() {
    if (!s.open && !ui) return
    s.open = false; s.phase = 'idle'; s.rect = null; s.annotations = []; s.draft = null; s.finalizing = false
    w?.removeEventListener?.('mousemove', onMouseMove); w?.removeEventListener?.('mouseup', onMouseUp)
    w?.removeEventListener?.('resize', onResize); d?.removeEventListener?.('keydown', onKeyDown, true)
    ui?.overlay?.parentNode?.removeChild(ui.overlay); ui = null
  }

  function cancelCapture() { if (!s.open) return; close(); onCancel?.() }

  function open() {
    if (s.destroyed || !d?.body) return false
    if (s.open) { resetToIdle(); return true }
    s.open = true; s.tool = 'rect'; s.color = REGION_CAPTURE_COLORS.indigo
    ui = buildUi(); d.body.appendChild(ui.overlay); resetToIdle()
    w?.addEventListener?.('mousemove', onMouseMove); w?.addEventListener?.('mouseup', onMouseUp)
    w?.addEventListener?.('resize', onResize); d?.addEventListener?.('keydown', onKeyDown, true)
    return true
  }

  return { open, close, isOpen: () => s.open, destroy() { close(); s.destroyed = true } }
}
