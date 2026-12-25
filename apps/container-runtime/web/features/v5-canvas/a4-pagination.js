// Deterministic A4 Pagination, Responsive Scale Math & Margin-Note Mapping for XuZhang V5.
// Keeps `a4-paper-viewer.js` focused on interactive DOM rendering & zoom lifecycle.

import {
  A4_HEIGHT_PX,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  computeA4FitScale,
  state,
} from '../../modules/state.js'
import { extractSectionCode, normalizeTextForMatch } from './dom-utils.js'
import { parseMarkdownBlocks } from './readme-briefing.js'

export const A4_COMPACT_BREAKPOINT_PX = 1340
export const A4_COMPACT_MARGIN_RESERVE_PX = 176 // 140px margin col + 12px gap + 24px desk pad
export const A4_COMPACT_DESK_PAD_PX = 24
export const A4_PAGE_GAP_PX = 22

const PAGE_CONTENT_BUDGET_PX = 840

/**
 * Compute responsive Rigid A4 fit scale honoring:
 * - Standard desktop (> 1340px): canonical `computeA4FitScale(deskWidthPx, showMarginSideBySide)`
 * - Compact laptop (<= 1340px, e.g. 1280×800):
 *   - Rail open & notes folded -> `floor((deskW - 24) / 794 * 100) / 100` (~69%)
 *   - Rail collapsed & notes visible -> `floor((deskW - 176) / 794 * 100) / 100` (~74%)
 */
export function computeResponsiveA4Layout({
  deskWidthPx,
  windowWidthPx = typeof window !== 'undefined' ? window.innerWidth : 1440,
  railCollapsed = Boolean(state.railCollapsed),
  hasMarginNotes = false,
  forceNotesOpenInCompact = false,
} = {}) {
  const winW = Number(windowWidthPx) || 1440
  const isCompact = winW <= A4_COMPACT_BREAKPOINT_PX
  const shouldFoldMargins = Boolean(hasMarginNotes && isCompact && !railCollapsed && !forceNotesOpenInCompact)
  const showMarginSideBySide = Boolean(hasMarginNotes && !shouldFoldMargins)
  const showNotesToggle = Boolean(hasMarginNotes && isCompact && !railCollapsed)

  let fitScale
  if (isCompact) {
    const reserved = showMarginSideBySide ? A4_COMPACT_MARGIN_RESERVE_PX : A4_COMPACT_DESK_PAD_PX
    const avail = Math.max(340, (Number(deskWidthPx) || 572) - reserved)
    const raw = Math.floor((avail / A4_WIDTH_PX) * 100) / 100
    fitScale = Math.min(1.0, Math.max(A4_MIN_SCALE, raw))
  } else {
    fitScale = computeA4FitScale(Number(deskWidthPx) || 680, showMarginSideBySide)
  }

  return {
    isCompact,
    shouldFoldMargins,
    showMarginSideBySide,
    showNotesToggle,
    fitScale,
    outerWidthPx: Math.round(A4_WIDTH_PX * fitScale),
    outerHeightPx: Math.round(A4_HEIGHT_PX * fitScale),
  }
}

function estimateBlockHeightPx(block) {
  if (!block) return 32
  switch (block.type) {
    case 'heading':
      if (block.level === 1) return 72
      if (block.level === 2) return 56
      return 42
    case 'paragraph': {
      const lines = Math.max(1, Math.ceil(String(block.text || '').length / 36))
      return lines * 32 + 18
    }
    case 'table':
      return 48 + (block.rows?.length || 0) * 44 + 28
    case 'blockquote': {
      const lines = Math.max(1, Math.ceil(String(block.text || '').length / 34))
      return lines * 28 + 34
    }
    case 'list':
      return (block.items?.length || 1) * 34 + 18
    case 'code':
      return (block.lines?.length || 1) * 22 + 54
    case 'hr':
      return 28
    default:
      return 44
  }
}

export function paginateMarkdownToA4Pages(markdown, { docTitle = '', filename = '' } = {}) {
  const raw = String(markdown || '').replace(/\r\n?/g, '\n')
  const explicitChunks = raw.split(/(?:<!--\s*pagebreak\s*-->|^[ \t]*---pagebreak---[ \t]*$)/gim)

  const pages = []
  let activeChapter = ''

  for (const chunk of explicitChunks) {
    const blocks = parseMarkdownBlocks(chunk)
    if (blocks.length === 0) continue

    let currentBlocks = []
    let usedPx = 0
    let pageSectionCode = ''
    let pageSectionTitle = ''

    const flushPage = () => {
      if (currentBlocks.length === 0) return
      pages.push({
        pageNumber: pages.length + 1,
        chapterHeader: activeChapter || docTitle || filename || '正文文档',
        sectionCode: pageSectionCode,
        sectionTitle: pageSectionTitle,
        blocks: currentBlocks,
      })
      currentBlocks = []
      usedPx = 0
      pageSectionCode = ''
      pageSectionTitle = ''
    }

    for (const block of blocks) {
      if (block.type === 'heading') {
        if (block.level === 1) activeChapter = block.text
        const code = extractSectionCode(block.text)
        if (code && (!pageSectionCode || (!pageSectionCode.startsWith('§') && code.startsWith('§')))) {
          pageSectionCode = code
        }
        if (!pageSectionTitle) pageSectionTitle = block.text
      }

      const h = estimateBlockHeightPx(block)
      if (currentBlocks.length > 0 && usedPx + h > PAGE_CONTENT_BUDGET_PX) {
        flushPage()
        if (block.type === 'heading') {
          const code = extractSectionCode(block.text)
          if (code) pageSectionCode = code
          pageSectionTitle = block.text
        }
      }
      currentBlocks.push(block)
      usedPx += h
    }

    flushPage()
  }

  if (pages.length === 0) {
    pages.push({
      pageNumber: 1,
      chapterHeader: docTitle || filename || '正文文档',
      sectionCode: '',
      sectionTitle: '',
      blocks: [{ type: 'paragraph', text: '文档暂无正文内容。' }],
    })
  }

  const totalPages = pages.length
  return pages.map((p) => ({ ...p, totalPages }))
}

function resolveMarginTone(note) {
  const explicit = String(note?.tone || '').toLowerCase()
  if (explicit === 'amber' || explicit === 'warn' || explicit === 'danger') return 'amber'
  if (explicit === 'sla' || explicit === 'glacier' || explicit === 'success') return 'sla'
  const intent = String(note?.intent || note?.presetId || '').toLowerCase()
  if (intent === 'verify' || intent === 'flag_risk' || intent === 'warn') return 'amber'
  if (intent === 'approve') return 'sla'
  return 'indigo'
}

export function normalizeMarginNotes(annotations = [], pages = []) {
  const visible = (Array.isArray(annotations) ? annotations : []).filter(
    (a) => a && a.status !== 'dismissed',
  )
  const notesByPage = new Map()

  for (const ann of visible) {
    const loc = ann.anchor?.locator || {}
    let pageNum = Number(loc.page)
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > Math.max(1, pages.length)) {
      pageNum = 0
      const exactNeedle = normalizeTextForMatch(loc.exact)
      const secNeedle = normalizeTextForMatch(loc.sectionTitle)
      for (const pg of pages) {
        const pageText = (pg.blocks || [])
          .map((b) =>
            b.text ||
            (b.items ? b.items.join(' ') : '') ||
            (b.rows ? b.rows.flat().join(' ') : ''),
          )
          .join(' ')
          .toLowerCase()
        if ((exactNeedle && pageText.includes(exactNeedle)) || (secNeedle && pageText.includes(secNeedle))) {
          pageNum = pg.pageNumber
          break
        }
      }
      if (!pageNum) pageNum = 1
    }

    const noteObj = {
      id: ann.id || `mn_${pageNum}_${notesByPage.get(pageNum)?.length || 0}`,
      page: pageNum,
      tag:
        ann.tag ||
        (loc.sectionTitle
          ? `${extractSectionCode(loc.sectionTitle) || loc.sectionTitle} ${ann.presetLabel || ''}`.trim()
          : ann.presetLabel || '审校边注'),
      body: ann.comment || loc.exact || ann.presetLabel || '已记录修订备注',
      source: ann.source || (ann.status === 'resolved' ? '✓ 已同步解决' : loc.sectionTitle || `第 ${pageNum} 页`),
      tone: resolveMarginTone(ann),
      sectionTitle: loc.sectionTitle || '',
      exact: loc.exact || '',
      raw: ann,
    }

    if (!notesByPage.has(pageNum)) notesByPage.set(pageNum, [])
    notesByPage.get(pageNum).push(noteObj)
  }

  return { notesByPage, totalNotes: visible.length }
}

export function formatA4PageIndicator(pageNum, totalPages, sectionCode = '') {
  const base = `第 ${pageNum} / ${totalPages} 页`
  return sectionCode ? `${base} · ${sectionCode}` : base
}
