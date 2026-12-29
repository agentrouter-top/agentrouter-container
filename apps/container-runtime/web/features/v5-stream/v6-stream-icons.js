// Pure-DOM V6 Monochrome SVG Icons & Charcoal Brand Emblem (`v5-stream`).
// Strictly createElementNS ONLY (ZERO HTML string sinks).

import { createEl } from './dom-svg.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

export function makeV6IconSvg(
  doc,
  pathD,
  { size = 16, viewBox = '0 0 24 24', strokeWidth = 1.8, cls = 'v6-ico' } = {},
) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', cls)
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', String(strokeWidth))
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = doc.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', pathD)
  svg.appendChild(path)
  return svg
}

/** Crisp charcoal geometric `A` emblem matching `astra-v2-01-main-chat.png`. */
export function createAssistantBadge(doc) {
  const badge = createEl(doc, 'span', 'v6-assistant-badge')
  badge.setAttribute('aria-hidden', 'true')
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'v6-brand-mark')
  svg.setAttribute('viewBox', '0 0 32 28')
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  const path = doc.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', 'M0 27 13 1h7.5l-13 26Zm17.6-15 3.8-7.6L32 27h-8ZM11 27l5-10 5 10Z')
  svg.appendChild(path)
  badge.appendChild(svg)
  return badge
}

export function createReplyArrowSvg(doc, size = 14) {
  return makeV6IconSvg(doc, 'M9 5 3 11l6 6m-6-6h10q7 0 7 7v1', { size })
}

export function createCopySvg(doc, size = 14) {
  return makeV6IconSvg(
    doc,
    'M9 8h10q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2ZM3 15V5q0-2 2-2h10',
    { size },
  )
}

export function createFileGlyphSvg(doc, size = 22) {
  return makeV6IconSvg(
    doc,
    'M5 3h9l5 5v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm8 0v6h6M8 13h7m-7 4h5',
    { size, strokeWidth: 1.55 },
  )
}

export function createChevronRightSvg(doc, size = 13) {
  return makeV6IconSvg(doc, 'm9 6 6 6-6 6', { size })
}

export function createChevronDownSvg(doc, size = 14) {
  return makeV6IconSvg(doc, 'm6 9 6 6 6-6', { size })
}

export function createShieldCheckSvg(doc, size = 14) {
  return makeV6IconSvg(
    doc,
    'M12 2c3 2 6 3 8 3v6c0 5-3 9-8 11-5-2-8-6-8-11V5c2 0 5-1 8-3Zm-3.5 9.5 2.5 2.6 4.7-5',
    { size },
  )
}

export function createClockIconSvg(doc, size = 15) {
  return makeV6IconSvg(doc, 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9Zm-9-5v5l3 2', {
    size,
    cls: 'v6-clock-ico',
  })
}

export function createWaveformSignalEl(doc) {
  const wrap = createEl(doc, 'span', 'v6-signal')
  wrap.setAttribute('aria-hidden', 'true')
  for (let i = 0; i < 4; i += 1) {
    wrap.appendChild(createEl(doc, 'i'))
  }
  return wrap
}
