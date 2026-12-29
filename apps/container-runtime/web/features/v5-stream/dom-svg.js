// Pure safe DOM & SVG construction utilities for XuZhang V5 FE-4 (`v5-stream`).
// Strictly createElement / createElementNS / textContent ONLY (ZERO HTML string sinks).

const SVG_NS = 'http://www.w3.org/2000/svg'

export function getDocument(doc) {
  return doc || (typeof document !== 'undefined' ? document : null)
}

export function createEl(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== null && text !== undefined) node.textContent = String(text)
  return node
}

function createSvg(doc, viewBox, attrs = {}, children = []) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  for (const [k, v] of Object.entries(attrs)) {
    svg.setAttribute(k, String(v))
  }
  for (const child of children) {
    const el = doc.createElementNS(SVG_NS, child.tag)
    for (const [k, v] of Object.entries(child.attrs)) {
      el.setAttribute(k, String(v))
    }
    svg.appendChild(el)
  }
  return svg
}

/** Paper-plane icon for Q3 priority send (`立即`). */
export function createPaperPlaneSvg(doc) {
  return createSvg(
    doc,
    '0 0 16 16',
    { 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    [
      { tag: 'path', attrs: { d: 'M14.2 2.2L7.1 9.3' } },
      { tag: 'path', attrs: { d: 'M14.2 2.2L9.8 14l-2.7-4.7L2.4 6.6l11.8-4.4z' } },
    ],
  )
}

/** Pencil `✎` icon for Q3 edit-in-C3 (ZERO `↑` edit icon!). */
export function createPencilSvg(doc) {
  return createSvg(
    doc,
    '0 0 16 16',
    { 'stroke-width': '1.45', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    [{ tag: 'path', attrs: { d: 'M11.3 2.5l2.2 2.2-7.8 7.8-2.9.7.7-2.9 7.8-7.8z' } }],
  )
}

/** Crisp `×` icon for Q3 cancel/remove. */
export function createCloseSvg(doc) {
  return createSvg(
    doc,
    '0 0 16 16',
    { 'stroke-width': '1.55', 'stroke-linecap': 'round' },
    [{ tag: 'path', attrs: { d: 'M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6' } }],
  )
}

/** Clean circular `+` attach icon for V6 floating pill composer (zero literal '+' text node). */
export function createPlusSvg(doc) {
  return createSvg(
    doc,
    '0 0 24 24',
    { 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    [{ tag: 'path', attrs: { d: 'M12 5v14M5 12h14' } }],
  )
}

/** Whisper right-side ghost paperclip for C3 (kept for compatibility). */
export function createPaperclipSvg(doc) {
  return createSvg(
    doc,
    '0 0 20 20',
    { 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    [
      {
        tag: 'path',
        attrs: {
          d: 'M15.4 9.2l-6.4 6.4a3.6 3.6 0 0 1-5.1-5.1l7.1-7.1a2.4 2.4 0 0 1 3.4 3.4l-6.8 6.8a1.2 1.2 0 1 1-1.7-1.7l6.1-6.1',
        },
      },
    ],
  )
}

/** Upward arrow `↑` inside C3 `#1A1728` orb. */
export function createSendArrowSvg(doc) {
  return createSvg(
    doc,
    '0 0 16 16',
    { 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    [{ tag: 'path', attrs: { d: 'M8 12.6V3.4M3.9 7.5L8 3.4l4.1 4.1' } }],
  )
}

/** Subtle 12x12 image vs document icon for S2-D `↳` attachment sub-line. */
export function createAttachmentIconSvg(doc, filename = '', mimeType = '') {
  const isImage =
    String(mimeType || '').startsWith('image/') ||
    /\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic)$/i.test(String(filename || ''))
  if (isImage) {
    return createSvg(
      doc,
      '0 0 16 16',
      {
        class: 'v5-s2d-att-icon',
        'stroke-width': '1.4',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      },
      [
        { tag: 'rect', attrs: { x: '2', y: '2.8', width: '12', height: '10.4', rx: '2' } },
        { tag: 'circle', attrs: { cx: '5.7', cy: '6.2', r: '1' } },
        { tag: 'path', attrs: { d: 'M2.5 11.4l3.1-3.1 2.3 2.2 2.4-2.5 3.2 3.4' } },
      ],
    )
  }
  return createSvg(
    doc,
    '0 0 16 16',
    {
      class: 'v5-s2d-att-icon',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    },
    [
      { tag: 'path', attrs: { d: 'M4 2.2h5.2l2.8 2.8v8.8H4z' } },
      { tag: 'path', attrs: { d: 'M9.2 2.2V5H12' } },
      { tag: 'path', attrs: { d: 'M6.2 8.5h3.6M6.2 11h2.4' } },
    ],
  )
}
