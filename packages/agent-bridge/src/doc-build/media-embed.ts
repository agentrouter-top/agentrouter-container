// Zero-Dep Image Dimension Reader & OOXML `<w:drawing><wp:inline>` Builder for SVG / PNG / JPEG.
// Supports native Office 2019+/WPS/LibreOffice SVG embedding (`asvg:svgBlip`) paired with a
// valid minimal 1x1 PNG fallback so every viewer opens cleanly without repair prompts.
import type { PageLayoutConfig } from './types.ts'

// Valid 1x1 transparent RGBA PNG (67 bytes) used as fallback blip for native SVG embeds.
export const MINIMAL_1X1_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

export const EMU_PER_TWIP = 635
export const EMU_PER_PX = 9525 // 96 DPI: 914400 / 96

export type SupportedImageFormat = 'svg' | 'png' | 'jpeg'

export function detectImageFormat(filePath: string): SupportedImageFormat | null {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.svg')) return 'svg'
  if (lower.endsWith('.png')) return 'png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpeg'
  return null
}

function parsePositiveNumber(raw: string | undefined): number | null {
  if (!raw) return null
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)/.exec(raw)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 ? n : null
}

function readSvgDimensions(buf: Buffer): { widthPx: number; heightPx: number } {
  const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8')
  const svgTag = /<svg\b([^>]*)>/i.exec(head)?.[1] ?? ''

  const viewBoxMatch = /\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i.exec(
    svgTag,
  )
  const wMatch = /\bwidth\s*=\s*["']([^"']+)["']/i.exec(svgTag)
  const hMatch = /\bheight\s*=\s*["']([^"']+)["']/i.exec(svgTag)

  const wAttr = parsePositiveNumber(wMatch?.[1])
  const hAttr = parsePositiveNumber(hMatch?.[1])
  if (wAttr && hAttr) {
    return { widthPx: Math.round(wAttr), heightPx: Math.round(hAttr) }
  }
  if (viewBoxMatch) {
    const vbW = parsePositiveNumber(viewBoxMatch[1])
    const vbH = parsePositiveNumber(viewBoxMatch[2])
    if (vbW && vbH) {
      return { widthPx: Math.round(vbW), heightPx: Math.round(vbH) }
    }
  }
  return { widthPx: 960, heightPx: 540 }
}

function readPngDimensions(buf: Buffer): { widthPx: number; heightPx: number } {
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const widthPx = buf.readUInt32BE(16)
    const heightPx = buf.readUInt32BE(20)
    if (widthPx > 0 && heightPx > 0) return { widthPx, heightPx }
  }
  return { widthPx: 800, heightPx: 500 }
}

function readJpegDimensions(buf: Buffer): { widthPx: number; heightPx: number } {
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buf[offset + 1]!
      if (marker === 0xd9 || marker === 0xda) break
      const segLen = buf.readUInt16BE(offset + 2)
      if (segLen < 2) break
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const heightPx = buf.readUInt16BE(offset + 5)
        const widthPx = buf.readUInt16BE(offset + 7)
        if (widthPx > 0 && heightPx > 0) return { widthPx, heightPx }
      }
      offset += 2 + segLen
    }
  }
  return { widthPx: 800, heightPx: 500 }
}

export function readImageDimensions(
  buf: Buffer,
  format: SupportedImageFormat,
): { widthPx: number; heightPx: number } {
  if (format === 'svg') return readSvgDimensions(buf)
  if (format === 'png') return readPngDimensions(buf)
  return readJpegDimensions(buf)
}

export function fitImageEmuToPage(
  widthPx: number,
  heightPx: number,
  layout: PageLayoutConfig,
): { widthEmu: number; heightEmu: number } {
  const contentWidthTwips = Math.max(3600, layout.widthTwips - layout.leftTwips - layout.rightTwips)
  const contentHeightTwips = Math.max(
    4800,
    layout.heightTwips - layout.topTwips - layout.bottomTwips,
  )
  const maxWidthEmu = Math.floor(contentWidthTwips * EMU_PER_TWIP * 0.94)
  const maxHeightEmu = Math.floor(contentHeightTwips * EMU_PER_TWIP * 0.62)

  let widthEmu = Math.max(1, Math.round(widthPx * EMU_PER_PX))
  let heightEmu = Math.max(1, Math.round(heightPx * EMU_PER_PX))

  const scale = Math.min(1, maxWidthEmu / widthEmu, maxHeightEmu / heightEmu)
  widthEmu = Math.max(91440, Math.round(widthEmu * scale))
  heightEmu = Math.max(91440, Math.round(heightEmu * scale))

  return { widthEmu, heightEmu }
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
}

export function buildInlineImageDrawingXml(opts: {
  docPrId: number
  name: string
  description: string
  format: SupportedImageFormat
  relId: string
  svgFallbackRelId?: string
  widthEmu: number
  heightEmu: number
}): string {
  const safeName = escapeXmlAttr(opts.name)
  const safeDesc = escapeXmlAttr(opts.description || opts.name)
  const blipXml =
    opts.format === 'svg' && opts.svgFallbackRelId
      ? `<a:blip r:embed="${escapeXmlAttr(opts.svgFallbackRelId)}">` +
        `<a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">` +
        `<asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="${escapeXmlAttr(opts.relId)}"/>` +
        `</a:ext></a:extLst></a:blip>`
      : `<a:blip r:embed="${escapeXmlAttr(opts.relId)}"/>`

  return (
    `<w:p>` +
    `<w:pPr><w:keepNext/><w:keepLines/><w:widowControl/><w:spacing w:before="140" w:after="60"/><w:jc w:val="center"/></w:pPr>` +
    `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${opts.widthEmu}" cy="${opts.heightEmu}"/>` +
    `<wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${opts.docPrId}" name="${safeName}" descr="${safeDesc}"/>` +
    `<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic>` +
    `<pic:nvPicPr>` +
    `<pic:cNvPr id="${opts.docPrId}" name="${safeName}" descr="${safeDesc}"/>` +
    `<pic:cNvPicPr><a:picLocks noChangeAspect="1"/></pic:cNvPicPr>` +
    `</pic:nvPicPr>` +
    `<pic:blipFill>${blipXml}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr>` +
    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${opts.widthEmu}" cy="${opts.heightEmu}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    `</pic:spPr>` +
    `</pic:pic>` +
    `</a:graphicData></a:graphic>` +
    `</wp:inline>` +
    `</w:drawing></w:r>` +
    `</w:p>`
  )
}
